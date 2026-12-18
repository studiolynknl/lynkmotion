/**
 * The studio server process tells main the pid of every process it starts (FFmpeg, whisper, Chromium
 * through Playwright, a probe), and when it ends. If the server process crashes, its tools are not
 * its children in any way main can find afterwards (on macOS and Linux they move to PID 1; Windows has
 * no tree without a live root), so main kills the pids it was told about (see server-host.ts).
 * Every spawn in Node goes through ChildProcess.prototype.spawn, so one hook covers the engine and
 * Playwright alike, without a native module. Returns the uninstall.
 */
import { ChildProcess } from 'node:child_process';

export type ToolMessage = { type: 'tool'; pid: number; gone?: true };

export function reportToolPids(post: (m: ToolMessage) => void): () => void {
  const proto = ChildProcess.prototype as unknown as { spawn: (this: ChildProcess, ...args: unknown[]) => unknown };
  const original = proto.spawn;
  const tell = (m: ToolMessage) => {
    try {
      post(m);
    } catch {
      // the channel to main is gone: the process is on its way out
    }
  };
  proto.spawn = function (this: ChildProcess, ...args: unknown[]) {
    const result = original.apply(this, args);
    const pid = this.pid;
    if (pid !== undefined) {
      tell({ type: 'tool', pid });
      this.once('exit', () => tell({ type: 'tool', pid, gone: true }));
    }
    return result;
  };
  return () => { proto.spawn = original; };
}
