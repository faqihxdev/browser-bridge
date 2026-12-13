import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 128 * 1024 * 1024;
const INTERNAL_ID_BASE = 2_000_000_000;

interface CdpMessage {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

function encodeWsHeader(opcode: number, length: number): Buffer {
  if (length < 126) {
    const header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = length;
    return header;
  }
  if (length < 65536) {
    const header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return header;
  }
  const header = Buffer.allocUnsafe(10);
  header[0] = 0x80 | (opcode & 0x0f);
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return header;
}

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeWsHeader(opcode, payload.length), payload]);
}

export class WsFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private fragmentOpcode: number | null = null;
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;

  push(chunk: Buffer): { opcode: number; payload: Buffer }[] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const messages: { opcode: number; payload: Buffer }[] = [];
    let offset = 0;
    while (this.buffer.length - offset >= 2) {
      const first = this.buffer[offset]!;
      const second = this.buffer[offset + 1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let headerBytes = 2;
      if (length === 126) {
        if (this.buffer.length - offset < 4) break;
        length = this.buffer.readUInt16BE(offset + 2);
        headerBytes = 4;
      } else if (length === 127) {
        if (this.buffer.length - offset < 10) break;
        const big = this.buffer.readBigUInt64BE(offset + 2);
        if (big > BigInt(MAX_FRAME_BYTES)) throw new Error('WebSocket frame exceeds size limit.');
        length = Number(big);
        headerBytes = 10;
      }
      if (length > MAX_FRAME_BYTES) throw new Error('WebSocket frame exceeds size limit.');
      const maskBytes = masked ? 4 : 0;
      const frameBytes = headerBytes + maskBytes + length;
      if (this.buffer.length - offset < frameBytes) break;

      const payloadStart = offset + headerBytes + maskBytes;
      const payload = Buffer.allocUnsafe(length);
      this.buffer.copy(payload, 0, payloadStart, payloadStart + length);
      if (masked) {
        const m0 = this.buffer[offset + headerBytes]!;
        const m1 = this.buffer[offset + headerBytes + 1]!;
        const m2 = this.buffer[offset + headerBytes + 2]!;
        const m3 = this.buffer[offset + headerBytes + 3]!;
        for (let i = 0; i < length; i++) {
          const m = i & 3;
          payload[i] = payload[i]! ^ (m === 0 ? m0 : m === 1 ? m1 : m === 2 ? m2 : m3);
        }
      }
      offset += frameBytes;

      if (opcode >= 0x8) {
        messages.push({ opcode, payload });
        continue;
      }
      if (opcode !== 0) {
        if (fin) {
          messages.push({ opcode, payload });
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
          this.fragmentBytes = payload.length;
        }
      } else if (this.fragmentOpcode !== null) {
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_FRAME_BYTES)
          throw new Error('Fragmented WebSocket message exceeds size limit.');
        this.fragments.push(payload);
        if (fin) {
          messages.push({ opcode: this.fragmentOpcode, payload: Buffer.concat(this.fragments) });
          this.fragmentOpcode = null;
          this.fragments = [];
          this.fragmentBytes = 0;
        }
      }
    }
    if (offset > 0) this.buffer = this.buffer.subarray(offset);
    return messages;
  }
}

export function rewriteClientCdpMessage(raw: string): string {
  if (!raw.includes('Target.setAutoAttach')) return raw;
  let message: CdpMessage;
  try {
    message = JSON.parse(raw) as CdpMessage;
  } catch {
    return raw;
  }
  // Keep root-session auto-attach limited to service workers so pages attach only on demand.
  if (
    !message.sessionId &&
    message.method === 'Target.setAutoAttach' &&
    message.params?.autoAttach === true
  ) {
    return JSON.stringify({
      ...message,
      params: {
        ...message.params,
        filter: [{ type: 'service_worker', exclude: false }],
      },
    });
  }
  return raw;
}

async function resolveBrowserWsUrl(endpoint: string, timeoutMs: number): Promise<string> {
  if (/^wss?:\/\//i.test(endpoint)) return endpoint;
  if (!/^https?:\/\//i.test(endpoint))
    throw new Error(`Unsupported browser CDP endpoint: ${endpoint}`);
  const url = new URL('/json/version', endpoint.endsWith('/') ? endpoint : `${endpoint}/`);
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok)
    throw new Error(`Failed to read browser CDP version endpoint (${response.status}).`);
  const body = (await response.json()) as { webSocketDebuggerUrl?: string };
  if (!body.webSocketDebuggerUrl)
    throw new Error('Browser CDP version endpoint did not include webSocketDebuggerUrl.');
  return body.webSocketDebuggerUrl;
}

export class CdpRelay {
  private server: Server;
  private upstream: WebSocket;
  private client?: Duplex;
  private closed = false;
  private internalSeq = 0;
  private pendingInternal = new Map<
    number,
    { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  private pendingAttaches = new Map<string, Promise<void>>();
  private sessionToTarget = new Map<string, string>();
  private detachedSessions = new Set<string>();
  private attachedTargets = new Set<string>();
  private queuedUpstream: string[] = [];

  private constructor(
    public readonly endpoint: string,
    server: Server,
    upstream: WebSocket,
  ) {
    this.server = server;
    this.upstream = upstream;
  }

  static async start(endpoint: string, timeoutMs = 30_000): Promise<CdpRelay> {
    const wsUrl = await resolveBrowserWsUrl(endpoint, timeoutMs);
    const upstream = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out connecting to browser CDP endpoint (${timeoutMs} ms).`));
      }, timeoutMs);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve(ws);
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error(`Failed to connect to browser CDP endpoint: ${wsUrl}`));
        },
        { once: true },
      );
    });

    const token = randomUUID();
    const path = `/devtools/browser/${token}`;
    const server = createServer((_request, response) => {
      response.statusCode = 404;
      response.end();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      upstream.close();
      throw error;
    }

    const address = server.address();
    if (!address || typeof address === 'string') {
      upstream.close();
      server.close();
      throw new Error('Failed to bind local CDP relay.');
    }
    const relay = new CdpRelay(`ws://127.0.0.1:${address.port}${path}`, server, upstream);
    relay.wire(path);
    return relay;
  }

  private wire(expectedPath: string): void {
    this.server.on('upgrade', (request, socket, head) => {
      if (this.closed || this.client || request.url !== expectedPath) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const key = request.headers['sec-websocket-key'];
      if (typeof key !== 'string' || !key) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function')
        socket.setNoDelay(true);
      this.client = socket;
      this.server.close();

      const decoder = new WsFrameDecoder();
      const handleChunk = (chunk: Buffer) => {
        if (!chunk.length || this.closed) return;
        let frames: { opcode: number; payload: Buffer }[];
        try {
          frames = decoder.push(chunk);
        } catch {
          this.close();
          return;
        }
        for (const frame of frames) {
          if (frame.opcode === 0x8) {
            this.sendClientFrame(0x8, Buffer.alloc(0));
            this.close();
            return;
          }
          if (frame.opcode === 0x9) {
            this.sendClientFrame(0xa, frame.payload);
            continue;
          }
          if (frame.opcode === 0x1) {
            const rewritten = rewriteClientCdpMessage(frame.payload.toString('utf8'));
            if (this.upstream.readyState === WebSocket.OPEN) this.upstream.send(rewritten);
          }
        }
      };

      socket.on('data', handleChunk);
      socket.on('close', () => this.close());
      socket.on('error', () => this.close());
      if (head.length) handleChunk(head);

      if (this.queuedUpstream.length) {
        for (const message of this.queuedUpstream) this.sendClientText(message);
        this.queuedUpstream = [];
      }
    });

    this.upstream.addEventListener('message', (event) => {
      if (this.closed) return;
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      if (this.handleUpstreamMessage(raw)) return;
      if (this.client) this.sendClientText(raw);
      else this.queuedUpstream.push(raw);
    });
    this.upstream.addEventListener('close', () => this.close());
    this.upstream.addEventListener('error', () => this.close());
  }

  private handleUpstreamMessage(raw: string): boolean {
    const checkInternal = this.pendingInternal.size > 0 && raw.includes('"id"');
    const checkTargetEvent =
      raw.includes('Target.attachedToTarget') || raw.includes('Target.detachedFromTarget');
    if (!checkInternal && !checkTargetEvent) return false;

    let message: CdpMessage;
    try {
      message = JSON.parse(raw) as CdpMessage;
    } catch {
      return false;
    }

    if (typeof message.id === 'number' && this.pendingInternal.has(message.id)) {
      const pending = this.pendingInternal.get(message.id)!;
      this.pendingInternal.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || 'CDP request failed.'));
      else pending.resolve(message.result ?? {});
      return true;
    }

    if (!message.sessionId && message.method === 'Target.attachedToTarget') {
      const params = message.params as
        { sessionId?: string; targetInfo?: { targetId?: string; type?: string } } | undefined;
      if (params?.sessionId && params.targetInfo?.targetId && params.targetInfo.type === 'page') {
        this.sessionToTarget.set(params.sessionId, params.targetInfo.targetId);
        this.attachedTargets.add(params.targetInfo.targetId);
      }
    } else if (!message.sessionId && message.method === 'Target.detachedFromTarget') {
      const params = message.params as { sessionId?: string; targetId?: string } | undefined;
      const sessionId = params?.sessionId;
      const targetId =
        (sessionId ? this.sessionToTarget.get(sessionId) : undefined) ?? params?.targetId;
      if (sessionId) {
        this.sessionToTarget.delete(sessionId);
        this.detachedSessions.add(sessionId);
        if (this.detachedSessions.size > 256)
          this.detachedSessions.delete(this.detachedSessions.values().next().value!);
      }
      if (targetId && ![...this.sessionToTarget.values()].includes(targetId))
        this.attachedTargets.delete(targetId);
    }

    return false;
  }

  isAttached(targetId: string): boolean {
    return this.attachedTargets.has(targetId);
  }

  attachTarget(targetId: string, timeoutMs = 30_000): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Browser CDP relay is closed.'));
    if (this.attachedTargets.has(targetId)) return Promise.resolve();
    const existing = this.pendingAttaches.get(targetId);
    if (existing) return existing;

    const promise = (async () => {
      if (this.upstream.readyState !== WebSocket.OPEN)
        throw new Error('Browser CDP connection is closed.');
      const id = INTERNAL_ID_BASE + ++this.internalSeq;
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingInternal.delete(id);
          reject(new Error(`Timed out attaching target ${targetId}.`));
        }, timeoutMs);
        this.pendingInternal.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        this.upstream.send(
          JSON.stringify({
            id,
            method: 'Target.attachToTarget',
            params: { targetId, flatten: true },
          }),
        );
      });
      const sessionId = typeof result.sessionId === 'string' ? result.sessionId : undefined;
      if (!this.closed && sessionId && !this.detachedSessions.delete(sessionId)) {
        this.sessionToTarget.set(sessionId, targetId);
        this.attachedTargets.add(targetId);
      }
    })();

    this.pendingAttaches.set(targetId, promise);
    return promise.finally(() => {
      this.pendingAttaches.delete(targetId);
    });
  }

  private sendClientText(text: string): void {
    this.sendClientFrame(0x1, Buffer.from(text, 'utf8'));
  }

  private sendClientFrame(opcode: number, payload: Buffer): void {
    if (!this.client || this.client.destroyed) return;
    try {
      this.client.write(encodeWsHeader(opcode, payload.length));
      if (payload.length) this.client.write(payload);
    } catch {
      this.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pendingInternal.values())
      pending.reject(new Error('Browser CDP relay closed.'));
    this.pendingInternal.clear();
    this.pendingAttaches.clear();
    this.sessionToTarget.clear();
    this.detachedSessions.clear();
    this.attachedTargets.clear();
    this.queuedUpstream = [];
    if (this.client && !this.client.destroyed) this.client.destroy();
    this.client = undefined;
    try {
      this.server.close();
    } catch {
      // Ignore already-closed server.
    }
    try {
      if (
        this.upstream.readyState === WebSocket.CONNECTING ||
        this.upstream.readyState === WebSocket.OPEN
      )
        this.upstream.close();
    } catch {
      // Ignore upstream close errors.
    }
  }
}
