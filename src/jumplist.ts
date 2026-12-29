import { watch } from 'node:fs';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, basename, win32 } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { BrowserDefinition } from './config.js';

type Settings = NonNullable<BrowserDefinition['windowsJumpList']>;

export interface JumpListTasks {
  titles: [string, string];
  arguments: [string, string];
  icons: [number, number];
}

const isEdge = (settings: Settings, browser?: string) => {
  const kind = browser?.trim().toLowerCase();
  if (kind === 'edge' || kind === 'msedge' || kind === 'microsoft edge') return true;
  return win32.basename(settings.executable).toLowerCase() === 'msedge.exe';
};

export function jumpListTasks(settings: Settings, browser?: string): JumpListTasks {
  const args = settings.arguments.trim();
  if (isEdge(settings, browser)) {
    return {
      titles: ['New window', 'New InPrivate window'],
      arguments: [`${args} --new-window`, `${args} --inprivate --new-window`],
      icons: [14, 7],
    };
  }
  return {
    titles: ['New window', 'New private window'],
    arguments: [`${args} --new-window`, `${args} --incognito --new-window`],
    icons: [0, 2],
  };
}

export function taskArguments(settings: Settings, browser?: string): [string, string] {
  return jumpListTasks(settings, browser).arguments;
}

function runScript(payload: unknown, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Sta',
        '-File',
        fileURLToPath(new URL('../native/jumplist.ps1', import.meta.url)),
      ],
      { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] },
    );
    let errors = '';
    child.stderr.on('data', (chunk: Buffer) => {
      errors = (errors + chunk.toString()).slice(-4000);
    });
    const timeout = setTimeout(() => child.kill(), 20_000);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error(`${label} failed: ${errors.trim() || `exit ${code}`}`));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(payload));
  });
}

function publish(settings: Settings, browser?: string): Promise<void> {
  const spec = jumpListTasks(settings, browser);
  return runScript(
    {
      action: 'jumplist',
      appId: settings.appId,
      executable: settings.executable,
      tasks: spec.arguments,
      titles: spec.titles,
      icons: spec.icons,
    },
    'JumpList update',
  );
}

export function repairShortcut(shortcutPath: string, requiredArguments: string): Promise<void> {
  return runScript(
    { action: 'shortcut', shortcut: shortcutPath, arguments: requiredArguments.trim() },
    'Shortcut update',
  );
}

// Keep `running` non-rejecting so concurrent timer callbacks and `close()` never see an
// unhandled rejection, and a write that arrives mid-failure still triggers one retry.
function watchTarget(
  targetPath: string,
  options: {
    correct: () => Promise<boolean>;
    apply: () => Promise<void>;
    delayMs?: number;
    report?: (error: Error) => void;
  },
): { close(): Promise<void>; ready: Promise<void> } {
  const report = options.report ?? ((error) => console.error(error.message));
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again = false;
  const run = () => {
    if (closed) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          if (!closed && !(await options.correct())) await options.apply();
        } catch (error) {
          report(error as Error);
        }
      } while (again && !closed);
    })().finally(() => {
      running = undefined;
    });
    return running;
  };
  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => void run(), options.delayMs ?? 150);
  };
  const watcher = watch(dirname(targetPath), (_event, file) => {
    if (!file || file.toString().toLowerCase() === basename(targetPath).toLowerCase()) schedule();
  });
  watcher.on('error', report);
  return {
    ready: run(),
    async close() {
      closed = true;
      clearTimeout(timer);
      watcher.close();
      await running;
    },
  };
}

// Watch only the configured app's cache. All writes use the Windows shell API.
// Compare the resulting arguments so our own commit cannot trigger a write loop.
export async function maintainJumpList(
  settings: Settings,
  options: {
    browser?: string;
    publish?: (settings: Settings) => Promise<void>;
    delayMs?: number;
    report?: (error: Error) => void;
  } = {},
): Promise<{ close(): Promise<void> }> {
  const publisher = options.publish ?? ((value: Settings) => publish(value, options.browser));
  const argumentsToFind = taskArguments(settings, options.browser).map((value) =>
    Buffer.from(value, 'utf16le'),
  );
  await mkdir(dirname(settings.cacheFile), { recursive: true });
  const handle = watchTarget(settings.cacheFile, {
    delayMs: options.delayMs,
    report: options.report,
    correct: async () => {
      try {
        const content = await readFile(settings.cacheFile);
        return argumentsToFind.every((value) => content.includes(value));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    },
    apply: () => publisher(settings),
  });
  await handle.ready;
  return { close: handle.close };
}

// Watch a Windows .lnk shortcut and restore required launch arguments if an update strips them.
// Missing shortcuts are skipped rather than created; reappearing ones are repaired on write.
export async function maintainShortcut(
  shortcutPath: string,
  requiredArguments: string,
  options: {
    repair?: (shortcutPath: string, requiredArguments: string) => Promise<void>;
    delayMs?: number;
    report?: (error: Error) => void;
  } = {},
): Promise<{ close(): Promise<void> }> {
  const trimmed = requiredArguments.trim();
  const repairer = options.repair ?? repairShortcut;
  const utf16 = Buffer.from(trimmed, 'utf16le');
  const ascii = Buffer.from(trimmed, 'latin1');
  const handle = watchTarget(shortcutPath, {
    delayMs: options.delayMs,
    report: options.report,
    correct: async () => {
      try {
        const content = await readFile(shortcutPath);
        return content.includes(utf16) || content.includes(ascii);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
        throw error;
      }
    },
    apply: () => repairer(shortcutPath, trimmed),
  });
  await handle.ready;
  return { close: handle.close };
}

export async function maintainJumpLists(
  browsers: BrowserDefinition[] = [],
): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') return async () => undefined;
  const repairs: { close(): Promise<void> }[] = [];
  for (const browser of browsers) {
    const settings = browser.windowsJumpList;
    if (!settings) continue;
    try {
      if (!win32.isAbsolute(settings.cacheFile) || !win32.isAbsolute(settings.executable))
        throw new Error(`${browser.id}: JumpList paths must be absolute.`);
      for (const shortcut of settings.shortcuts ?? []) {
        if (!win32.isAbsolute(shortcut))
          throw new Error(`${browser.id}: Shortcut paths must be absolute.`);
      }
      repairs.push(await maintainJumpList(settings, { browser: browser.browser }));
      for (const shortcut of settings.shortcuts ?? []) {
        try {
          repairs.push(await maintainShortcut(shortcut, settings.arguments));
        } catch (error) {
          console.error(
            `Shortcut setup for ${browser.id} (${shortcut}): ${(error as Error).message}`,
          );
        }
      }
    } catch (error) {
      console.error(`Taskbar setup for ${browser.id}: ${(error as Error).message}`);
    }
  }
  return async () => {
    await Promise.all(repairs.map((repair) => repair.close()));
  };
}
