import { renameSync as fsRenameSync } from 'node:fs';
import { rename as fsRename } from 'node:fs/promises';

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * rename() that waits out Windows file locks: replacing a file that another process (a file
 * watcher, a virus scanner, the studio reading project.json) has open fails there with
 * EPERM/EBUSY/EACCES for a short moment.
 */
export async function renameRetry(from: string, to: string, opts: { rename?: (a: string, b: string) => Promise<void>; attempts?: number; delayMs?: number } = {}): Promise<void> {
  const rename = opts.rename ?? fsRename;
  const attempts = opts.attempts ?? 20;
  const delay = opts.delayMs ?? 50;
  for (let i = 1; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      if (i >= attempts || !BUSY.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise((r) => setTimeout(r, delay * Math.min(i, 5)));
    }
  }
}

/**
 * renameRetry for code that must stay synchronous (setProgress returns once the file is in place):
 * the same attempts and waits, slept with Atomics.wait instead of a timer.
 */
export function renameRetrySync(from: string, to: string, opts: { rename?: (a: string, b: string) => void; attempts?: number; delayMs?: number } = {}): void {
  const rename = opts.rename ?? fsRenameSync;
  const attempts = opts.attempts ?? 20;
  const delay = opts.delayMs ?? 50;
  for (let i = 1; ; i++) {
    try {
      rename(from, to);
      return;
    } catch (e) {
      if (i >= attempts || !BUSY.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay * Math.min(i, 5));
    }
  }
}
