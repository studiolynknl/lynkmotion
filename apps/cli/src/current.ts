/**
 * The project open in the studio, so `lynk mcp` without a folder (the config the "Claude koppelen"
 * dialog copies) edits what she is looking at. The studio server (`lynk studio`, the desktop app)
 * writes `current-project.json` in the user config folder when it opens a project and clears it on
 * close. A file left by a process that is gone does not count.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';

/**
 * Lynk Motion's folder for per-user files: the desktop app's data folder (Electron's `userData` for
 * "Lynk Motion"), or LYNK_CONFIG_DIR when set.
 */
export function userConfigDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  if (env.LYNK_CONFIG_DIR) return env.LYNK_CONFIG_DIR;
  // the platform's own separators, not the running system's (the desktop app's userDataDir does the same)
  if (platform === 'win32') return win32.join(env.APPDATA ?? win32.join(home, 'AppData', 'Roaming'), 'Lynk Motion');
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'Lynk Motion');
  return posix.join(env.XDG_CONFIG_HOME ?? posix.join(home, '.config'), 'Lynk Motion');
}

export function currentProjectFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(userConfigDir(env), 'current-project.json');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it runs, under another user
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function read(file: string): { dir: string; pid: number } | null {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as { dir?: unknown; pid?: unknown };
    return typeof v.dir === 'string' && typeof v.pid === 'number' ? { dir: v.dir, pid: v.pid } : null;
  } catch {
    return null;
  }
}

/** Note that this process has `dir` open in the studio. Never throws: the studio works without it. */
export function writeCurrentProject(file: string, dir: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ dir: resolve(dir), pid: process.pid, at: new Date().toISOString() }));
    renameSync(tmp, file);
  } catch {
    // a read-only config folder only means `lynk mcp` needs a folder
  }
}

/** Forget it on close, unless another studio has opened a project since. */
export function clearCurrentProject(file: string, dir: string): void {
  const cur = read(file);
  if (!cur || cur.pid !== process.pid || resolve(cur.dir) !== resolve(dir)) return;
  try {
    rmSync(file, { force: true });
  } catch {
    // nothing to do
  }
}

/** The folder of the project open in the studio, or null when none is open. */
export function readCurrentProject(file: string): string | null {
  const cur = read(file);
  if (!cur || !alive(cur.pid) || !existsSync(join(cur.dir, 'project.json'))) return null;
  return resolve(cur.dir);
}
