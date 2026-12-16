import { renameSync as fsRenameSync } from 'node:fs';
import { rename as fsRename } from 'node:fs/promises';

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

export interface RetryOptions {
  attempts?: number;
  /** The wait before the first retry; it doubles with each retry, up to maxDelayMs. */
  delayMs?: number;
  maxDelayMs?: number;
}

/**
 * How long to wait after failed attempt `attempt` (1-based): short at first, as a virus scanner or file
 * watcher usually lets go within milliseconds, then doubling, so a lock that lasts is still waited out
 * (about 4 s over the default 20 attempts). A first wait of 50 ms made every edit that met a scan of
 * the file it had written a moment before take 50 ms longer.
 */
export function retryDelayMs(attempt: number, opts: RetryOptions = {}): number {
  const first = opts.delayMs ?? 5;
  return Math.min(first * 2 ** (attempt - 1), opts.maxDelayMs ?? 250);
}

/**
 * rename() that waits out Windows file locks: replacing a file that another process (a file
 * watcher, a virus scanner, the studio reading project.json) has open fails there with
 * EPERM/EBUSY/EACCES for a short moment.
 */
export async function renameRetry(from: string, to: string, opts: RetryOptions & { rename?: (a: string, b: string) => Promise<void> } = {}): Promise<void> {
  const rename = opts.rename ?? fsRename;
  const attempts = opts.attempts ?? 20;
  for (let i = 1; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      if (i >= attempts || !BUSY.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise((r) => setTimeout(r, retryDelayMs(i, opts)));
    }
  }
}

/**
 * renameRetry for code that must stay synchronous (setProgress returns once the file is in place):
 * the same attempts and waits, slept with Atomics.wait instead of a timer.
 */
export function renameRetrySync(from: string, to: string, opts: RetryOptions & { rename?: (a: string, b: string) => void } = {}): void {
  const rename = opts.rename ?? fsRenameSync;
  const attempts = opts.attempts ?? 20;
  for (let i = 1; ; i++) {
    try {
      rename(from, to);
      return;
    } catch (e) {
      if (i >= attempts || !BUSY.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs(i, opts));
    }
  }
}
