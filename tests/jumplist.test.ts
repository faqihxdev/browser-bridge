import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {
  jumpListTasks,
  maintainJumpList,
  maintainShortcut,
  repairShortcut,
  taskArguments,
} from '../src/jumplist.js';

const exec = promisify(execFile);

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Taskbar repair did not finish.');
    await delay(10);
  }
}

test('taskbar launches regain debugging flags after browser rewrites without a feedback loop', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'browser-bridge-jumplist-'));
  const settings = {
    appId: 'BrowserBridge.Test',
    cacheFile: join(root, 'tasks'),
    executable: 'C:\\Browser\\brave.exe',
    arguments: '--user-data-dir="C:\\Browser Profile" --remote-debugging-port=19225',
  };
  let commits = 0;
  const errors: Error[] = [];
  const repair = await maintainJumpList(settings, {
    delayMs: 10,
    report: (error) => errors.push(error),
    publish: async () => {
      await writeFile(
        settings.cacheFile,
        Buffer.from(taskArguments(settings).join('\0'), 'utf16le'),
      );
      commits++;
    },
  });
  t.after(async () => {
    await repair.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(commits, 1);
  await delay(80);
  assert.equal(commits, 1, 'The shell commit must not republish itself.');
  await writeFile(
    settings.cacheFile,
    Buffer.from('--user-data-dir="C:\\Browser Profile"', 'utf16le'),
  );
  await until(() => commits === 2);
  const content = (await readFile(settings.cacheFile)).toString('utf16le');
  assert.ok(content.includes('--remote-debugging-port=19225 --new-window'));
  assert.ok(content.includes('--remote-debugging-port=19225 --incognito --new-window'));
  await delay(80);
  assert.equal(commits, 2);
  assert.deepEqual(errors, []);
  await repair.close();
  await writeFile(settings.cacheFile, 'closed');
  await delay(80);
  assert.equal(commits, 2, 'Shutdown must release the watcher.');
});

test('Edge JumpList tasks use InPrivate flag, title, and Edge icons', () => {
  const settings = {
    appId: 'MSEdge.Test.Default',
    cacheFile: 'C:\\Temp\\edge.customDestinations-ms',
    executable: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    arguments: '--remote-debugging-port=19224',
  };
  assert.deepEqual(jumpListTasks(settings, 'edge'), {
    titles: ['New window', 'New InPrivate window'],
    arguments: [
      '--remote-debugging-port=19224 --new-window',
      '--remote-debugging-port=19224 --inprivate --new-window',
    ],
    icons: [14, 7],
  });
  assert.deepEqual(jumpListTasks(settings).arguments, [
    '--remote-debugging-port=19224 --new-window',
    '--remote-debugging-port=19224 --inprivate --new-window',
  ]);
});

test('failed shell updates report errors and recover on a later browser write', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'browser-bridge-jumplist-error-'));
  const settings = {
    appId: 'BrowserBridge.Test',
    cacheFile: join(root, 'tasks'),
    executable: 'C:\\Browser\\brave.exe',
    arguments: '--remote-debugging-port=19225',
  };
  let attempts = 0;
  const errors: Error[] = [];
  const repair = await maintainJumpList(settings, {
    delayMs: 10,
    report: (error) => errors.push(error),
    publish: async () => {
      if (++attempts === 1) throw new Error('Shell busy');
      await writeFile(
        settings.cacheFile,
        Buffer.from(taskArguments(settings).join('\0'), 'utf16le'),
      );
    },
  });
  t.after(async () => {
    await repair.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(errors[0]?.message, 'Shell busy');
  await delay(80);
  assert.equal(attempts, 1, 'Failure alone must not start a retry loop.');
  await writeFile(settings.cacheFile, 'browser update');
  await until(() => attempts === 2);
  await delay(80);
  assert.equal(attempts, 2);
});

test('shortcut watcher restores stripped launch flags without creating missing shortcuts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'browser-bridge-shortcut-'));
  const shortcut = join(root, 'Microsoft Edge.lnk');
  const required = '--remote-debugging-port=19224 --remote-debugging-address=127.0.0.1';
  let repairs = 0;
  const errors: Error[] = [];
  const watcher = await maintainShortcut(shortcut, required, {
    delayMs: 10,
    report: (error) => errors.push(error),
    repair: async (path, args) => {
      await writeFile(path, Buffer.from(`${args} --source-shortcut-location=taskbar`, 'utf16le'));
      repairs++;
    },
  });
  t.after(async () => {
    await watcher.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(repairs, 0, 'Missing shortcuts must not be created.');
  await writeFile(shortcut, Buffer.from('--source-shortcut-location=taskbar', 'utf16le'));
  await until(() => repairs === 1);
  await delay(80);
  assert.equal(repairs, 1, 'Repairing a shortcut must not retrigger itself.');
  await writeFile(shortcut, Buffer.from('--source-shortcut-location=taskbar', 'utf16le'));
  await until(() => repairs === 2);
  assert.deepEqual(errors, []);
  await watcher.close();
  await writeFile(shortcut, Buffer.from('--source-shortcut-location=taskbar', 'utf16le'));
  await delay(80);
  assert.equal(repairs, 2, 'Shutdown must release the shortcut watcher.');
});

test('a second write during a failing repair reports the error, retries cleanly, and does not cause an unhandled rejection', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'browser-bridge-concurrent-fail-'));
  const shortcut = join(root, 'Microsoft Edge.lnk');
  const cacheFile = join(root, 'tasks');
  const required = '--remote-debugging-port=19224';
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(async () => {
    process.off('unhandledRejection', onUnhandled);
    await rm(root, { recursive: true, force: true });
  });

  // 1. Shortcut watcher: second write arrives while first repair is in-flight and about to reject.
  let shortcutAttempts = 0;
  let releaseFirstShortcut!: () => void;
  const firstShortcutStarted = new Promise<void>((resolve) => {
    releaseFirstShortcut = resolve;
  });
  let finishFirstShortcut!: () => void;
  const firstShortcutGate = new Promise<void>((resolve) => {
    finishFirstShortcut = resolve;
  });
  const shortcutErrors: Error[] = [];
  const shortcutWatcher = await maintainShortcut(shortcut, required, {
    delayMs: 10,
    report: (error) => shortcutErrors.push(error),
    repair: async (path, args) => {
      if (++shortcutAttempts === 1) {
        releaseFirstShortcut();
        await firstShortcutGate;
        throw new Error('Locked shortcut');
      }
      await writeFile(path, Buffer.from(`${args} --source-shortcut-location=taskbar`, 'utf16le'));
    },
  });
  t.after(async () => {
    await shortcutWatcher.close();
  });

  await writeFile(shortcut, Buffer.from('partial', 'utf16le'));
  await firstShortcutStarted;
  await writeFile(shortcut, Buffer.from('--source-shortcut-location=taskbar', 'utf16le'));
  await delay(40);
  finishFirstShortcut();
  await until(() => shortcutAttempts === 2);
  await delay(50);
  assert.equal(shortcutErrors[0]?.message, 'Locked shortcut');
  assert.ok((await readFile(shortcut)).toString('utf16le').includes(required));

  // 2. JumpList watcher: close() during a failing in-flight publish resolves cleanly.
  let publishAttempts = 0;
  let markPublishStarted!: () => void;
  const publishStarted = new Promise<void>((resolve) => {
    markPublishStarted = resolve;
  });
  let finishPublish!: () => void;
  const publishGate = new Promise<void>((resolve) => {
    finishPublish = resolve;
  });
  const jumpListErrors: Error[] = [];
  const settings = {
    appId: 'BrowserBridge.Test',
    cacheFile,
    executable: 'C:\\Browser\\msedge.exe',
    arguments: required,
  };
  await writeFile(cacheFile, Buffer.from(taskArguments(settings, 'edge').join('\0'), 'utf16le'));
  const jumpListWatcher = await maintainJumpList(settings, {
    browser: 'edge',
    delayMs: 10,
    report: (error) => jumpListErrors.push(error),
    publish: async () => {
      if (++publishAttempts === 1) {
        markPublishStarted();
        await publishGate;
        throw new Error('Shell busy during shutdown');
      }
    },
  });
  await writeFile(cacheFile, Buffer.from('rewritten', 'utf16le'));
  await publishStarted;
  const closing = jumpListWatcher.close();
  finishPublish();
  await assert.doesNotReject(closing);
  assert.equal(jumpListErrors[0]?.message, 'Shell busy during shutdown');
  assert.deepEqual(unhandled, []);
});

test(
  'Windows shortcut repair preserves AppUserModelID and taskbar source flag on real .lnk files',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'browser-bridge-real-lnk-'));
    const shortcut = join(root, 'Microsoft Edge.lnk');
    const appId = 'MSEdge.BrowserBridgeTest.Default';
    const required =
      '--user-data-dir="C:/Users/example/AppData/Local/BrowserProfiles/Edge-FixedPort" --profile-directory=Default --remote-debugging-port=19224 --remote-debugging-address=127.0.0.1 --restore-last-session --no-first-run --no-default-browser-check';
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });
    const script = `
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
[StructLayout(LayoutKind.Sequential)] public struct TPK { public Guid f; public uint id; }
[StructLayout(LayoutKind.Explicit, Size=24)] public struct TPV { [FieldOffset(0)] public ushort t; [FieldOffset(8)] public IntPtr p; }
[ComImport, Guid("00021401-0000-0000-C000-000000000046")] public class TSL {}
[ComImport, Guid("0000010b-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface TIPF { void G(out Guid g); [PreserveSig] int D(); void Load([MarshalAs(UnmanagedType.LPWStr)] string f, uint m); void Save([MarshalAs(UnmanagedType.LPWStr)] string f, [MarshalAs(UnmanagedType.Bool)] bool r); void SC([MarshalAs(UnmanagedType.LPWStr)] string f); void CF([MarshalAs(UnmanagedType.LPWStr)] out string f); }
[ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface TISL { void GP([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder p, int c, IntPtr d, uint f); void GI(out IntPtr l); void SI(IntPtr l); void GD([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder t, int c); void SD([MarshalAs(UnmanagedType.LPWStr)] string t); void GW([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder p, int c); void SW([MarshalAs(UnmanagedType.LPWStr)] string p); void GA([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder a, int c); void SA([MarshalAs(UnmanagedType.LPWStr)] string a); void GH(out short k); void SH(short k); void GS(out int c); void SS(int c); void GL([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder p, int c, out int i); void SL([MarshalAs(UnmanagedType.LPWStr)] string p, int i); void SR([MarshalAs(UnmanagedType.LPWStr)] string p, uint r); void R(IntPtr w, uint f); void SP([MarshalAs(UnmanagedType.LPWStr)] string p); }
[ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface TIPS { void C(out uint c); void A(uint i, out TPK k); void GV(ref TPK k, out TPV v); void SV(ref TPK k, ref TPV v); void Commit(); }
public static class LnkFixture {
  public static void Create(string path, string appId) {
    var o = new TSL();
    ((TISL)o).SP(@"C:\\Windows\\System32\\notepad.exe");
    ((TISL)o).SA("--source-shortcut-location=taskbar");
    var k = new TPK { f = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), id = 5 };
    var v = new TPV { t = 31, p = Marshal.StringToCoTaskMemUni(appId) };
    try { ((TIPS)o).SV(ref k, ref v); } finally { Marshal.FreeCoTaskMem(v.p); }
    ((TIPS)o).Commit();
    ((TIPF)o).Save(path, true);
    Marshal.ReleaseComObject(o);
  }
  public static string Read(string path) {
    var o = new TSL();
    ((TIPF)o).Load(path, 0);
    var sb = new StringBuilder(4096);
    ((TISL)o).GA(sb, sb.Capacity);
    var k = new TPK { f = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), id = 5 };
    TPV v; ((TIPS)o).GV(ref k, out v);
    string id = v.t == 31 ? Marshal.PtrToStringUni(v.p) : "";
    Marshal.ReleaseComObject(o);
    return id + "|" + sb.ToString();
  }
}
'@
if ($env:FIXTURE_MODE -eq 'create') { [LnkFixture]::Create($env:FIXTURE_PATH, $env:FIXTURE_APPID) }
else { Write-Output ([LnkFixture]::Read($env:FIXTURE_PATH)) }
`;
    await exec(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Sta', '-Command', script],
      {
        env: {
          ...process.env,
          FIXTURE_MODE: 'create',
          FIXTURE_PATH: shortcut,
          FIXTURE_APPID: appId,
        },
        windowsHide: true,
      },
    );
    await repairShortcut(shortcut, required);
    const { stdout } = await exec(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Sta', '-Command', script],
      {
        env: { ...process.env, FIXTURE_MODE: 'read', FIXTURE_PATH: shortcut },
        windowsHide: true,
      },
    );
    assert.equal(stdout.trim(), `${appId}|${required} --source-shortcut-location=taskbar`);
  },
);
