/**
 * Vitest setup file: after each test file, name the FFmpeg, Chromium and Electron processes it started
 * (children, grandchildren…) that are still running. A process left running holds the CPU or blocks
 * on a pipe for the rest of the run; on Windows it outlives the test process. Reports, does not fail.
 */
import { execFileSync } from 'node:child_process';
import { afterAll, expect } from 'vitest';

interface Proc { pid: string; ppid: string; command: string }

function processes(): Proc[] {
  if (process.platform === 'win32') {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, $_.ParentProcessId, ($(if ($_.CommandLine) { $_.CommandLine } else { $_.Name }) -replace '[\\r\\n]', ' ') }"],
    { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 << 20 });
    return out.split(/\r?\n/).filter(Boolean).map((l) => {
      const [pid, ppid, ...rest] = l.split('|');
      return { pid, ppid, command: rest.join('|') };
    });
  }
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 << 20 }).split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m) => !!m).map((m) => ({ pid: m![1], ppid: m![2], command: m![3] }));
}

afterAll(() => {
  let all: Proc[];
  try {
    all = processes();
  } catch {
    return;
  }
  const mine = new Set([String(process.pid)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of all) if (mine.has(p.ppid) && !mine.has(p.pid)) { mine.add(p.pid); grew = true; }
  }
  // a killed process not yet reaped (<defunct>) is gone already
  const left = all.filter((p) => p.pid !== String(process.pid) && mine.has(p.pid) && /ffmpeg|ffprobe|chrome|headless_shell|electron/i.test(p.command) && !/<defunct>/.test(p.command));
  if (left.length) {
    console.warn(`[leftover processes] ${expect.getState().testPath ?? 'this file'} left ${left.length} running:\n`
      + left.map((p) => `  ${p.pid} (parent ${p.ppid}) ${p.command.slice(0, 300)}`).join('\n'));
  }
}, 60_000);
