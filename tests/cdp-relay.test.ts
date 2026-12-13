import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  CdpRelay,
  WsFrameDecoder,
  encodeWsFrame,
  rewriteClientCdpMessage,
} from '../src/cdp-relay.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeMaskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const length = payload.length;
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  let header: Buffer;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 0x80 | length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const masked = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) masked[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([header, mask, masked]);
}

test('WsFrameDecoder handles short, medium, large, split and fragmented frames', () => {
  const decoder = new WsFrameDecoder();
  const short = Buffer.from('hello');
  const medium = Buffer.from('m'.repeat(300));
  const large = Buffer.from('L'.repeat(100_000));
  const wire = Buffer.concat([
    encodeMaskedFrame(0x1, short),
    encodeMaskedFrame(0x1, medium),
    encodeMaskedFrame(0x1, large),
    encodeMaskedFrame(0x1, Buffer.from('part-1-'), false),
    encodeMaskedFrame(0x9, Buffer.from('ping'), true),
    encodeMaskedFrame(0x0, Buffer.from('part-2'), true),
  ]);

  const received: { opcode: number; text: string }[] = [];
  for (let i = 0; i < wire.length; i += 73) {
    for (const frame of decoder.push(wire.subarray(i, i + 73)))
      received.push({ opcode: frame.opcode, text: frame.payload.toString('utf8') });
  }
  assert.deepEqual(
    received.map((item) => [item.opcode, item.text.length]),
    [
      [0x1, short.length],
      [0x1, medium.length],
      [0x1, large.length],
      [0x9, 4],
      [0x1, 'part-1-part-2'.length],
    ],
  );
  assert.equal(received[4]!.text, 'part-1-part-2');

  const roundtrip = new WsFrameDecoder().push(encodeWsFrame(0x1, large));
  assert.equal(roundtrip.length, 1);
  assert.equal(roundtrip[0]!.payload.toString('utf8'), large.toString('utf8'));
});

test('rewriteClientCdpMessage filters root Target.setAutoAttach only', () => {
  const root = JSON.parse(
    rewriteClientCdpMessage(
      JSON.stringify({
        id: 1,
        method: 'Target.setAutoAttach',
        params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      }),
    ),
  );
  assert.deepEqual(root.params.filter, [{ type: 'service_worker', exclude: false }]);

  const childRaw = JSON.stringify({
    id: 2,
    sessionId: 'page-session-1',
    method: 'Target.setAutoAttach',
    params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
  });
  assert.equal(rewriteClientCdpMessage(childRaw), childRaw);

  const otherRaw = JSON.stringify({
    id: 3,
    method: 'Runtime.evaluate',
    params: { expression: '1' },
  });
  assert.equal(rewriteClientCdpMessage(otherRaw), otherRaw);
});

test('CdpRelay rewrites root auto-attach, attaches targets lazily once, and enforces token auth', async (t) => {
  const receivedUpstream: Record<string, unknown>[] = [];
  let upstreamSocket: Duplex | undefined;
  let attachCalls = 0;
  const mockUpstream = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  mockUpstream.on('upgrade', (request, socket) => {
    const key = request.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    upstreamSocket = socket;
    const decoder = new WsFrameDecoder();
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.opcode !== 0x1) continue;
        const msg = JSON.parse(frame.payload.toString('utf8')) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        receivedUpstream.push(msg);
        if (msg.method === 'Target.attachToTarget') {
          attachCalls++;
          const targetId = String(msg.params?.targetId);
          socket.write(
            encodeWsFrame(
              0x1,
              Buffer.from(
                JSON.stringify({
                  method: 'Target.attachedToTarget',
                  params: {
                    sessionId: `sess-${targetId}`,
                    targetInfo: {
                      targetId,
                      type: 'page',
                      title: 'Lazy',
                      url: 'https://example.com',
                    },
                    waitingForDebugger: false,
                  },
                }),
              ),
            ),
          );
          socket.write(
            encodeWsFrame(
              0x1,
              Buffer.from(
                JSON.stringify({ id: msg.id, result: { sessionId: `sess-${targetId}` } }),
              ),
            ),
          );
        } else if (msg.id !== undefined) {
          socket.write(
            encodeWsFrame(0x1, Buffer.from(JSON.stringify({ id: msg.id, result: { ok: true } }))),
          );
        }
      }
    });
  });
  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    upstreamSocket?.destroy();
    mockUpstream.close();
  });
  const port = (mockUpstream.address() as { port: number }).port;
  const relay = await CdpRelay.start(`ws://127.0.0.1:${port}/devtools/browser/mock`);
  t.after(() => relay.close());

  const badUrl = relay.endpoint.replace(/\/[^/]+$/, '/wrong-token');
  await assert.rejects(
    new Promise<void>((resolve, reject) => {
      const bad = new WebSocket(badUrl);
      bad.addEventListener('open', () => {
        bad.close();
        resolve();
      });
      bad.addEventListener('error', () => reject(new Error('rejected')));
    }),
  );

  const clientMessages: Record<string, unknown>[] = [];
  const waiters: { predicate: (msg: Record<string, unknown>) => boolean; resolve: () => void }[] =
    [];
  const waitForClient = (predicate: (msg: Record<string, unknown>) => boolean) => {
    if (clientMessages.some(predicate)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Timed out waiting for client message')),
        2000,
      );
      waiters.push({
        predicate,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  };
  const client = await new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(relay.endpoint);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error('client failed')), { once: true });
    ws.addEventListener('message', (event) => {
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      clientMessages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.predicate(parsed)) {
          waiters.splice(i, 1)[0]!.resolve();
        }
      }
    });
  });
  t.after(() => client.close());

  // Root setAutoAttach is rewritten; response reaches the client.
  client.send(
    JSON.stringify({
      id: 1,
      method: 'Target.setAutoAttach',
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    }),
  );
  await waitForClient((msg) => msg.id === 1);
  assert.deepEqual((receivedUpstream[0] as any)?.params?.filter, [
    { type: 'service_worker', exclude: false },
  ]);

  // Concurrent attachTarget calls deduplicate into one Target.attachToTarget; synthetic response is swallowed.
  await Promise.all([relay.attachTarget('T1'), relay.attachTarget('T1')]);
  await relay.attachTarget('T1');
  await waitForClient(
    (msg) =>
      msg.method === 'Target.attachedToTarget' &&
      (msg.params as any)?.targetInfo?.targetId === 'T1',
  );
  assert.equal(attachCalls, 1);
  assert.equal(relay.isAttached('T1'), true);
  assert.equal(
    clientMessages.some((msg) => typeof msg.id === 'number' && msg.id >= 2_000_000_000),
    false,
    'Synthetic relay responses are never leaked to Playwright',
  );

  // Detach clears attached state so a later attachTarget can re-attach.
  upstreamSocket!.write(
    encodeWsFrame(
      0x1,
      Buffer.from(
        JSON.stringify({
          method: 'Target.detachedFromTarget',
          params: { sessionId: 'sess-T1' },
        }),
      ),
    ),
  );
  await waitForClient(
    (msg) =>
      msg.method === 'Target.detachedFromTarget' && (msg.params as any)?.sessionId === 'sess-T1',
  );
  assert.equal(relay.isAttached('T1'), false);
  await relay.attachTarget('T1');
  assert.equal(attachCalls, 2);
});
