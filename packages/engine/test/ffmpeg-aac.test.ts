/**
 * AAC encodes that stall: FFmpeg 9.1's AAC encoder can loop forever on one frame. An encode whose output
 * stops moving is stopped and run once more with the fast coder; a fake FFmpeg plays the stall here.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aacStallLimit, FFMPEG, ffmpegAac, type FfmpegRunner, probe } from '../src/index.ts';
import { clickTrack, tempDir } from './fixtures.ts';

/** One -progress report as FFmpeg writes it. */
function report(p: { frame?: number; size?: number; us: number }, progress = 'continue') {
  return `frame=${p.frame ?? 0}\nfps=0.00\nstream_0_0_q=-1.0\nbitrate=N/A\ntotal_size=${p.size ?? 48}\nout_time_us=${p.us}\n`
    + `out_time_ms=${p.us}\nout_time=00:00:00.${String(p.us).padStart(6, '0')}\ndup_frames=0\ndrop_frames=0\nspeed=N/A\nprogress=${progress}\n`;
}

type Step = { frame?: number; size?: number; us: number } | 'end';

/**
 * A fake FFmpeg per attempt: it writes the reports of `steps` (split in two chunks each, as a pipe may
 * deliver them) a few ms apart, then repeats the last one forever, or finishes on 'end'. It stops, and
 * rejects with the signal's reason, when its signal aborts, like `ffmpeg` after killing the process.
 */
function fakeFfmpeg(attempts: Step[][]) {
  const runs: { args: string[]; signal?: AbortSignal }[] = [];
  const runner: FfmpegRunner = (args, opts = {}) => new Promise((resolve, reject) => {
    const steps = attempts[runs.length];
    runs.push({ args, signal: opts.signal });
    let i = 0;
    let timer: NodeJS.Timeout;
    const send = (text: string) => {
      const half = Math.floor(text.length / 2);
      opts.onStdout?.(Buffer.from(text.slice(0, half)));
      opts.onStdout?.(Buffer.from(text.slice(half)));
    };
    const next = () => {
      const step = steps[Math.min(i++, steps.length - 1)];
      if (step === 'end') {
        send(report({ us: 999_999 }, 'end'));
        return resolve(undefined);
      }
      send(report(step));
      timer = setTimeout(next, 2);
    };
    opts.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(opts.signal!.reason);
    }, { once: true });
    next();
  });
  return { runner, runs };
}

const ARGS = ['-y', '-i', 'in.wav', '-vn', '-c:a', 'aac', '-b:a', '192k', 'out.m4a'];
/** Reports whose output moves on, `n` of them. */
const moving = (n: number) => Array.from({ length: n }, (_, k) => ({ us: (k + 1) * 21_333 }));

describe('ffmpegAac', () => {
  const limit = aacStallLimit.reports;
  beforeEach(() => { aacStallLimit.reports = 5; });
  afterEach(() => { aacStallLimit.reports = limit; });

  it('runs the encode once, with progress reports on and the default coder, when its output moves on', async () => {
    const { runner, runs } = fakeFfmpeg([[...moving(20), 'end']]);
    await ffmpegAac(ARGS, {}, runner);
    expect(runs).toHaveLength(1);
    expect(runs[0].args).toEqual(['-progress', 'pipe:1', ...ARGS]);
  });

  it('stops an encode whose output stops moving, and runs it once more with the fast coder', async () => {
    const { runner, runs } = fakeFfmpeg([[...moving(3)], [...moving(10), 'end']]);
    await ffmpegAac(ARGS, {}, runner);
    expect(runs).toHaveLength(2);
    expect(runs[0].signal?.aborted).toBe(true);
    expect(runs[1].args).toEqual(['-progress', 'pipe:1', '-y', '-i', 'in.wav', '-vn', '-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '192k', 'out.m4a']);
  });

  it('fails with a clear error when the fast coder stalls too, naming the causes it cannot tell apart', async () => {
    const { runner, runs } = fakeFfmpeg([[...moving(3)], [...moving(3)]]);
    const error = await ffmpegAac(ARGS, {}, runner).then(() => null, (e: Error) => e);
    expect(runs).toHaveLength(2);
    expect(runs[1].signal?.aborted).toBe(true);
    // all it knows is that the output stood still: the encoder may loop, or the output may not get written
    expect(error?.message).toMatch(/AAC encode made no progress.*twice.*-aac_coder fast/);
    expect(error?.message).toMatch(/encoder.*loop/);
    expect(error?.message).toMatch(/output could not be written/);
  });

  it('refuses a command that does not encode with -c:a aac, so the retry can never miss the fast coder', async () => {
    for (const args of [['-y', '-i', 'in.wav', '-acodec', 'aac', 'out.m4a'], ['-y', '-i', 'in.wav', '-c:a', 'libfdk_aac', 'out.m4a'], ['-y', '-i', 'in.wav', 'out.m4a']]) {
      const { runner, runs } = fakeFfmpeg([[...moving(3)], [...moving(10), 'end']]);
      await expect(ffmpegAac(args, {}, runner)).rejects.toThrow(/-c:a aac/);
      expect(runs).toHaveLength(0);
    }
  });

  it('keeps an encode whose frames or size move on while its time stands still', async () => {
    // a mux waiting on a slow video stream: the time stays, the frames and the file grow
    const slow = Array.from({ length: 20 }, (_, k) => ({ frame: k, size: 48 + k * 1000, us: 21_333 }));
    const { runner, runs } = fakeFfmpeg([[...slow, 'end']]);
    await ffmpegAac(ARGS, {}, runner);
    expect(runs).toHaveLength(1);
  });

  it('stops at once on a cancel, with the caller\'s reason, and does not run it again', async () => {
    const { runner, runs } = fakeFfmpeg([[...moving(1000)]]);
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(new Error('cancelled by the person')), 20);
    await expect(ffmpegAac(ARGS, { signal: cancel.signal }, runner)).rejects.toThrow('cancelled by the person');
    expect(runs).toHaveLength(1);
  });

  it('does not run it again when FFmpeg fails', async () => {
    const runs: string[][] = [];
    const runner: FfmpegRunner = async (args) => { runs.push(args); throw new Error('ffmpeg failed (exit 1): no such file'); };
    await expect(ffmpegAac(ARGS, {}, runner)).rejects.toThrow('no such file');
    expect(runs).toHaveLength(1);
  });
});

describe('ffmpegAac with the FFmpeg on PATH', () => {
  // FFmpeg 9.1's AAC encoder never finishes this click track in mono at 192 kb/s (digital silence
  // between short bursts). A quick probe tells whether the FFmpeg on PATH is one that stalls on it.
  const clicks = join(tempDir(), 'clicks.wav');
  writeFileSync(clicks, clickTrack(48000, 12, 0.25, 0.5));
  const stalls = spawnSync(FFMPEG, ['-v', 'error', '-nostdin', '-i', clicks, '-c:a', 'aac', '-b:a', '192k', '-f', 'null', '-'], { timeout: 2000, killSignal: 'SIGKILL' }).signal === 'SIGKILL';

  it.skipIf(!stalls)('encodes the click track all the same (runs only with an FFmpeg that stalls on it, such as 9.1)', async () => {
    const limit = aacStallLimit.reports;
    aacStallLimit.reports = 4;
    try {
      const out = join(tempDir(), 'clicks.m4a');
      await ffmpegAac(['-y', '-i', clicks, '-c:a', 'aac', '-b:a', '192k', out]);
      expect((await probe(out)).duration).toBeCloseTo(12, 1);
    } finally {
      aacStallLimit.reports = limit;
    }
  }, 60_000); // a stall of about 2 s and a retry with the fast coder: seconds; a stall that is never stopped fails here
});
