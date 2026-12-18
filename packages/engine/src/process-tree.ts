import { spawn, type ChildProcess } from 'node:child_process';

export interface KillTreeOptions {
  /** Tests pass another platform; the default is this one. */
  platform?: NodeJS.Platform;
  /** Starts taskkill on Windows; tests pass their own. */
  spawn?: typeof spawn;
}

/**
 * Kill `child` and every process it started. On Windows, FFmpeg on the PATH is often a shim (choco's,
 * scoop's) that starts the real ffmpeg.exe, and killing the shim alone leaves FFmpeg running with the
 * pipes: `taskkill /T /F` ends the whole tree, and the process itself is killed as well should taskkill
 * fail. Elsewhere it is SIGKILL to the process, as before.
 *
 * Once the process itself has exited, its pipes are closed too: a process it started that is still
 * alive (a tree kill that failed) would otherwise hold them open, and `'close'` would wait for it.
 */
export function killTree(child: ChildProcess, opts: KillTreeOptions = {}): void {
  const release = () => { for (const s of [child.stdin, child.stdout, child.stderr]) s?.destroy(); };
  if (child.exitCode !== null || child.signalCode !== null) release();
  else child.once('exit', release);
  if ((opts.platform ?? process.platform) === 'win32' && child.pid !== undefined) {
    let fallback = false;
    const killSelf = () => {
      if (fallback) return;
      fallback = true;
      child.kill('SIGKILL');
    };
    try {
      const taskkill = (opts.spawn ?? spawn)('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      // exit code 128: the process is gone already
      taskkill.on('exit', (code) => { if (code !== 0) killSelf(); });
      taskkill.on('error', killSelf);
    } catch {
      killSelf();
    }
    return;
  }
  child.kill('SIGKILL');
}
