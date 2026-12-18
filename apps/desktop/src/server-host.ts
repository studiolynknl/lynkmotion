/**
 * The main process's side of the studio server, which runs in its own process (an Electron utility
 * process, see server-process.ts) so analysis, export and file work never hold up the window.
 * No Electron import: main passes `utilityProcess.fork`, tests pass a stand-in.
 */
import { execFile } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ProviderId } from '@lynkmotion/cli/assistant/keys';
import type { AgentConfig } from './agent.ts';
import type { ToolMessage } from './tool-pids.ts';

/** Messages from main to the server process. */
export type ToServer =
  /**
   * The in-app assistant's keys, decrypted by main, and the provider she chose (Settings › AI-assistent).
   * Sent after start and after every change. Kept in the server process's memory only, never logged.
   */
  | { type: 'keys'; keys: Partial<Record<ProviderId, string>>; provider?: ProviderId }
  /** Close the project and exit. */
  | { type: 'stop' }
  /**
   * Import files she dropped on the studio, by their paths (no upload). Main sends only paths the
   * studio window's preload got from Electron for real dropped files; the server answers with `imported`.
   */
  | { type: 'import'; id: number; paths: string[] };

/** Messages from the server process to main. */
export type FromServer =
  | { type: 'ready'; url: string; name: string }
  | { type: 'error'; message: string }
  /** The import `id` is in the project (its analysis follows), or failed with `error`. */
  | { type: 'imported'; id: number; error?: string }
  /** A process the server started (a tool), or with `gone` one that ended: see tool-pids.ts. */
  | ToolMessage;

/** The most files one drop may import. */
export const MAX_IMPORT_FILES = 200;

/** The paths of an import as the page sent them: 1 to MAX_IMPORT_FILES absolute paths, or null. */
export function importPaths(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_IMPORT_FILES) return null;
  return raw.every((p) => typeof p === 'string' && p.length > 0 && p.length < 4096 && isAbsolute(p)) ? raw as string[] : null;
}

/** What the server process reads from LYNK_SERVER_CONFIG. Paths and the agent config only: no secrets in the environment. */
export interface ServerConfig {
  dir: string;
  agentConfig: AgentConfig;
  currentProjectFile: string;
  /** Create the project first (File › New project). */
  create?: { name: string };
  /** Where the assistant's providers are (tests: a fake API); the providers' own when absent. Main never sets it. */
  endpoints?: Partial<Record<ProviderId, string>>;
}

export const CONFIG_ENV = 'LYNK_SERVER_CONFIG';

/** The part of Electron's UtilityProcess (and of Node's ChildProcess) used here. */
export interface ServerChild {
  readonly pid?: number | undefined;
  readonly stdout?: NodeJS.ReadableStream | null;
  readonly stderr?: NodeJS.ReadableStream | null;
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: any) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  kill(): boolean;
}

export type Fork = (entry: string, args: string[], options: { env: Record<string, string>; stdio: 'pipe'; serviceName: string }) => ServerChild;

export interface ServerProcess {
  url: string;
  /** The project's name, for the window title. */
  name: string;
  /** The project folder, as main passed it (resolved). */
  dir: string;
  pid: number | undefined;
  /** Ask the server to close the project and exit; kill it when it has not exited after the stop cap. */
  stop(): Promise<void>;
  send(msg: ToServer): void;
  /** Import files by path in the server process; resolves once they are in the project. */
  importFiles(paths: string[]): Promise<void>;
  on(ev: 'message', fn: (m: FromServer) => void): void;
  /** The process ended: after stop(), or on its own (a crash). */
  on(ev: 'exit', fn: (code: number | null) => void): void;
}

export interface StartOptions {
  fork: Fork;
  /** The server process's entry: dist/server-process.mjs next to main.mjs. */
  entry: string;
  /** The whole environment of the server process, including the tool variables (LYNK_FFMPEG and the others). */
  env: Record<string, string>;
  agentConfig: AgentConfig;
  currentProjectFile: string;
  create?: { name: string };
  /** See ServerConfig.endpoints. */
  endpoints?: Partial<Record<ProviderId, string>>;
  /** Receives the server process's output, line by line. */
  log?: (line: string) => void;
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
  /**
   * Kill a process and the tools it started (main passes killProcessTree): the server's tree when it does
   * not stop in time, and each tool it reported when it exits without being asked (a crash). Without it
   * only the server process is killed.
   */
  killTree?: (pid: number) => Promise<void>;
}

const execFileAsync = promisify(execFile);

/**
 * Kill a process and every process it started, so no FFmpeg, whisper or Chromium is left behind (on
 * Windows a leftover ffmpeg.exe can block the next update). Windows: `taskkill /T /F`. Elsewhere the
 * server shares the app's process group, so its descendants are found by parent pid with `ps` and
 * killed with it.
 */
export async function killProcessTree(pid: number, o: { platform?: NodeJS.Platform; exec?: (cmd: string, args: string[]) => Promise<string>; kill?: (pid: number) => void } = {}): Promise<void> {
  const exec = o.exec ?? (async (cmd: string, args: string[]) => (await execFileAsync(cmd, args, { windowsHide: true })).stdout);
  if ((o.platform ?? process.platform) === 'win32') {
    await exec('taskkill', ['/T', '/F', '/PID', String(pid)]);
    return;
  }
  const children = new Map<number, number[]>();
  for (const line of (await exec('ps', ['-A', '-o', 'pid=,ppid='])).split('\n')) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(p) && Number.isInteger(pp)) children.set(pp, [...(children.get(pp) ?? []), p]);
  }
  const tree = [pid];
  for (let i = 0; i < tree.length; i++) tree.push(...(children.get(tree[i]) ?? []));
  const kill = o.kill ?? ((p: number) => process.kill(p, 'SIGKILL'));
  for (const p of tree) {
    try {
      kill(p);
    } catch {
      // already gone
    }
  }
}

export const START_TIMEOUT_MS = 120_000;
export const STOP_TIMEOUT_MS = 5_000;

/** Start the studio server for `dir` in its own process; resolves once it listens. */
export function startServerProcess(dir: string, opts: StartOptions): Promise<ServerProcess> {
  const abs = resolve(dir);
  const config: ServerConfig = {
    dir: abs, agentConfig: opts.agentConfig, currentProjectFile: opts.currentProjectFile,
    ...(opts.create ? { create: opts.create } : {}), ...(opts.endpoints ? { endpoints: opts.endpoints } : {}),
  };
  const child = opts.fork(opts.entry, [], { env: { ...opts.env, [CONFIG_ENV]: JSON.stringify(config) }, stdio: 'pipe', serviceName: 'Lynk Motion studio server' });
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    let rest = '';
    stream.on('data', (chunk: Buffer | string) => {
      const lines = (rest + String(chunk)).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) opts.log?.(line);
    });
  }

  let exited = false;
  let exitCode: number | null = null;
  const exitWaiters: (() => void)[] = [];
  const messageFns: ((m: FromServer) => void)[] = [];
  const exitFns: ((code: number | null) => void)[] = [];
  /** Imports sent to the server process and not answered yet. */
  const imports = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  let importSeq = 0;
  /** The tools the server process reported as running. */
  const tools = new Set<number>();
  let stopping: Promise<void> | null = null;
  child.on('message', (m: FromServer) => {
    if (m?.type === 'tool') {
      if (!Number.isInteger(m.pid) || m.pid <= 0) return;
      if (m.gone) tools.delete(m.pid);
      else tools.add(m.pid);
      return;
    }
    if (m?.type === 'imported') {
      const p = imports.get(m.id);
      imports.delete(m.id);
      if (m.error) p?.reject(new Error(m.error));
      else p?.resolve();
      return;
    }
    for (const fn of messageFns) fn(m);
  });
  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
    // a crash: its tools are nobody's children now, so they go by the pids it reported
    if (!stopping && opts.killTree) for (const pid of tools) void opts.killTree(pid).catch(() => undefined);
    tools.clear();
    for (const p of imports.values()) p.reject(new Error('The studio server stopped before the import was done.'));
    imports.clear();
    for (const w of exitWaiters.splice(0)) w();
    for (const fn of exitFns) fn(code);
  });
  const waitExit = (ms: number) => new Promise<boolean>((done) => {
    if (exited) return done(true);
    const t = setTimeout(() => done(false), ms);
    exitWaiters.push(() => { clearTimeout(t); done(true); });
  });

  const stop = () => {
    stopping ??= (async () => {
      if (exited) return;
      try {
        child.postMessage({ type: 'stop' } satisfies ToServer);
      } catch {
        // the channel is gone: the process is on its way out
      }
      if (await waitExit(opts.stopTimeoutMs ?? STOP_TIMEOUT_MS)) return;
      // the tools it started go too: a tree that is not killed outlives it
      try {
        if (!opts.killTree || child.pid === undefined) throw new Error('no tree kill');
        await opts.killTree(child.pid);
      } catch {
        child.kill();
      }
      await waitExit(STOP_TIMEOUT_MS);
    })();
    return stopping;
  };

  return new Promise<ServerProcess>((resolveStart, rejectStart) => {
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void stop();
      rejectStart(new Error(message));
    };
    const timer = setTimeout(() => fail(`The studio server did not start within ${Math.round((opts.startTimeoutMs ?? START_TIMEOUT_MS) / 1000)} s.`), opts.startTimeoutMs ?? START_TIMEOUT_MS);
    exitFns.push((code) => fail(`The studio server stopped before it was ready (exit code ${code ?? exitCode}).`));
    messageFns.push((m) => {
      if (settled) return;
      if (m?.type === 'error') return fail(m.message);
      if (m?.type !== 'ready') return;
      settled = true;
      clearTimeout(timer);
      resolveStart({
        url: m.url,
        name: m.name,
        dir: abs,
        pid: child.pid,
        stop,
        send: (msg) => {
          if (!exited) child.postMessage(msg);
        },
        importFiles: (paths) => new Promise<void>((resolveImport, rejectImport) => {
          if (exited) return rejectImport(new Error('The studio server stopped before the import was done.'));
          const id = ++importSeq;
          imports.set(id, { resolve: resolveImport, reject: rejectImport });
          child.postMessage({ type: 'import', id, paths } satisfies ToServer);
        }),
        on: (ev: 'message' | 'exit', fn: (arg: never) => void) => {
          if (ev === 'message') messageFns.push(fn as (m: FromServer) => void);
          else exitFns.push(fn as (code: number | null) => void);
        },
      });
    });
  });
}
