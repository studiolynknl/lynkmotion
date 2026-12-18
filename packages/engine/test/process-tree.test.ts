/**
 * Stopping a process with everything it started. On Windows a shim (choco's, scoop's) starts the real
 * FFmpeg and Node only knows the shim: killing the shim alone leaves FFmpeg running, holding the pipes.
 */
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { win32 } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/ffmpeg.ts';
import { killTree } from '../src/process-tree.ts';

/** A child process that records how it was killed, without a process behind it. */
function fakeChild(pid = 4321) {
  const child = Object.assign(new EventEmitter(), {
    pid, exitCode: null, signalCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  return child as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn> };
}

/** A spawn that starts nothing: its taskkill exits at once with `code`. */
function fakeSpawn(code = 0) {
  return vi.fn((..._args: unknown[]) => {
    const p = new EventEmitter();
    setImmediate(() => p.emit('exit', code, null));
    return p;
  }) as unknown as typeof spawn & ReturnType<typeof vi.fn>;
}

describe('killTree', () => {
  it('on Windows kills the whole tree with taskkill, without a shell', async () => {
    const child = fakeChild(4321);
    const spawner = fakeSpawn(0);
    killTree(child, { platform: 'win32', spawn: spawner });
    expect(spawner).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = spawner.mock.calls[0] as [string, string[], { shell?: boolean }];
    // the system's taskkill, not one in the working folder or earlier on PATH
    expect(bin).toBe(win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'));
    expect(bin).toMatch(/^[A-Z]:\\.*\\System32\\taskkill\.exe$/i);
    expect(args).toEqual(['/pid', '4321', '/T', '/F']);
    expect(opts?.shell).toBeFalsy();
  });

  it('on Windows starts no taskkill for a process that has exited, as its pid may belong to another process by now', () => {
    for (const exited of [{ exitCode: 0, signalCode: null }, { exitCode: null, signalCode: 'SIGKILL' }]) {
      const child = Object.assign(fakeChild(), exited);
      const spawner = fakeSpawn(0);
      killTree(child, { platform: 'win32', spawn: spawner });
      expect(spawner).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect([child.stdin!.destroyed, child.stdout!.destroyed, child.stderr!.destroyed]).toEqual([true, true, true]);
    }
  });

  it('on Windows still kills the process itself when taskkill fails or cannot start', async () => {
    const failed = fakeChild();
    killTree(failed, { platform: 'win32', spawn: fakeSpawn(128) });
    await vi.waitFor(() => expect(failed.kill).toHaveBeenCalledWith('SIGKILL'));
    const missing = fakeChild();
    const spawner = vi.fn(() => {
      const p = new EventEmitter();
      setImmediate(() => p.emit('error', Object.assign(new Error('spawn taskkill ENOENT'), { code: 'ENOENT' })));
      return p;
    }) as unknown as typeof spawn;
    killTree(missing, { platform: 'win32', spawn: spawner });
    await vi.waitFor(() => expect(missing.kill).toHaveBeenCalledWith('SIGKILL'));
  });

  it('elsewhere sends SIGKILL to the process and starts nothing', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const child = fakeChild();
      const spawner = fakeSpawn();
      killTree(child, { platform, spawn: spawner });
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(spawner).not.toHaveBeenCalled();
    }
  });

  it('closes the pipes once the process has exited, so a grandchild holding them cannot keep them open', () => {
    const child = fakeChild();
    killTree(child, { platform: 'linux', spawn: fakeSpawn() });
    expect(child.stdout!.destroyed).toBe(false);
    child.emit('exit', null, 'SIGKILL');
    expect([child.stdin!.destroyed, child.stdout!.destroyed, child.stderr!.destroyed]).toEqual([true, true, true]);
  });
});

describe('run, cancelled', () => {
  let grandchild = 0;
  afterEach(() => {
    if (grandchild) {
      try { process.kill(grandchild, 'SIGKILL'); } catch { /* gone already */ }
    }
    grandchild = 0;
  });

  it('rejects with the reason soon, even while a process it started holds stdout open', async () => {
    // the child starts a grandchild that shares its stdout and outlives it, as a shim's FFmpeg does
    // when the tree kill fails; the child prints the grandchild's pid so the test can stop it
    const script = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] });"
      + " console.log('grandchild ' + c.pid); setTimeout(() => {}, 30000);";
    const ac = new AbortController();
    const running = run(process.execPath, ['-e', script], {
      signal: ac.signal,
      onStdout: (d) => {
        const m = /grandchild (\d+)/.exec(d.toString());
        if (m) grandchild = Number(m[1]);
      },
    });
    await vi.waitFor(() => expect(grandchild).toBeGreaterThan(0), { timeout: 10_000 });
    const t0 = Date.now();
    ac.abort(new Error('cancelled by the test'));
    const late = new Promise((resolve) => setTimeout(() => resolve('still waiting after 5 s'), 5_000).unref());
    expect(await Promise.race([running.then(() => 'resolved', (e: Error) => e.message), late])).toBe('cancelled by the test');
    expect(Date.now() - t0).toBeLessThan(2_000);
  }, 20_000);
});
