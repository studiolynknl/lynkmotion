import { spawn } from 'node:child_process';
import { killTree } from './process-tree.ts';

export const FFMPEG = process.env.LYNK_FFMPEG || 'ffmpeg';
export const FFPROBE = process.env.LYNK_FFPROBE || 'ffprobe';

export interface RunResult { code: number; stdout: Buffer; stderr: string }

/**
 * Run a binary, collecting stdout (binary) and stderr (text), and passing each on as it comes to
 * `onStdout` and `onStderr`. Rejects on spawn failure, and when `signal` aborts: the process is
 * killed with every process it started (see killTree) and the promise rejects once it has exited, so a
 * caller that awaits it knows the process is gone.
 */
export function run(bin: string, args: string[], opts: { input?: Buffer; onStdout?: (chunk: Buffer) => void; onStderr?: (chunk: string) => void; signal?: AbortSignal } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(abortError(opts.signal));
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let aborted: Error | null = null;
    const onAbort = () => {
      aborted = abortError(opts.signal!);
      killTree(child);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (d: Buffer) => {
      out.push(d);
      opts.onStdout?.(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      const s = d.toString();
      err += s;
      if (err.length > 2_000_000) err = err.slice(-1_000_000);
      opts.onStderr?.(s);
    });
    child.on('error', (e: NodeJS.ErrnoException) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (e.code === 'ENOENT') reject(new Error(`${bin} not found. Install FFmpeg (https://ffmpeg.org/download.html) or set LYNK_FFMPEG / LYNK_FFPROBE.`));
      else reject(e);
    });
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (aborted) reject(aborted);
      else resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err });
    });
    if (opts.input) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason as unknown;
  return reason instanceof Error ? reason : Object.assign(new Error(typeof reason === 'string' ? reason : 'The operation was aborted.'), { name: 'AbortError' });
}

export async function ffmpeg(args: string[], opts: Parameters<typeof run>[2] = {}): Promise<RunResult> {
  const r = await run(FFMPEG, ['-hide_banner', '-nostdin', ...args], opts);
  if (r.code !== 0) {
    const tail = r.stderr.trim().split('\n').slice(-8).join('\n');
    throw new Error(`ffmpeg failed (exit ${r.code}): ${tail}`);
  }
  return r;
}

/** The option that reads a filter graph from a file, per FFmpeg runner: see ffmpegWithGraphFile. */
const graphFileOption = new WeakMap<typeof ffmpeg, string>();

/**
 * Run FFmpeg with the filter graph in `graphFile`, so a long graph (an audio mix with hundreds of duck
 * points) stays off the command line, which Windows caps at 32,767 characters. FFmpeg 7 and later read
 * it with `-/filter_complex` (the bundled FFmpeg has no `-filter_complex_script` any more); older ones
 * only know `-filter_complex_script`. The first run finds out which, once per process.
 */
export async function ffmpegWithGraphFile(before: string[], graphFile: string, after: string[], opts: Parameters<typeof run>[2] = {}, runner: typeof ffmpeg = ffmpeg): Promise<RunResult> {
  const known = graphFileOption.get(runner);
  if (known) return runner([...before, known, graphFile, ...after], opts);
  try {
    const r = await runner([...before, '-/filter_complex', graphFile, ...after], opts);
    graphFileOption.set(runner, '-/filter_complex');
    return r;
  } catch (e) {
    if (!/Unrecognized option '\/filter_complex'/.test((e as Error).message)) throw e;
    graphFileOption.set(runner, '-filter_complex_script');
    return runner([...before, '-filter_complex_script', graphFile, ...after], opts);
  }
}

/** Parse "HH:MM:SS.xx" from ffmpeg progress lines. */
export function parseFfmpegTime(line: string): number | undefined {
  const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : undefined;
}

/** The H.264 encoders an export can use. */
export type H264Encoder = 'libx264' | 'h264_videotoolbox';

let encoderList: Promise<string> | null = null;

/** `ffmpeg -encoders`, read once per process. */
export function listEncoders(): Promise<string> {
  encoderList ??= run(FFMPEG, ['-hide_banner', '-encoders']).then((r) => {
    if (r.code !== 0) throw new Error(`ffmpeg -encoders failed (exit ${r.code})`);
    return r.stdout.toString();
  });
  encoderList.catch(() => { encoderList = null; });
  return encoderList;
}

/**
 * The H.264 encoder for exports on `platform`: the Mac's hardware encoder (VideoToolbox) on macOS
 * when this FFmpeg has it, libx264 everywhere else and when the list cannot be read.
 */
export async function encoderFor(platform: NodeJS.Platform = process.platform, encoders: () => Promise<string> = listEncoders): Promise<H264Encoder> {
  if (platform !== 'darwin') return 'libx264';
  try {
    return /^\s*V\S*\s+h264_videotoolbox\s/m.test(await encoders()) ? 'h264_videotoolbox' : 'libx264';
  } catch {
    return 'libx264';
  }
}

/** An FFmpeg run: `ffmpeg`, or a test's own to see what a failing or stalling FFmpeg does. */
export type FfmpegRunner = (args: string[], opts?: { signal?: AbortSignal; onStdout?: (chunk: Buffer) => void; onStderr?: (chunk: string) => void }) => Promise<unknown>;

/**
 * How many progress reports in a row an AAC encode may send without its output moving on: 120, a
 * minute at FFmpeg's one report per half second. FFmpeg 9.1's AAC encoder can loop forever on a
 * single frame: it encodes a frame that is over the size limit again with less quality, and once the
 * quality is at its floor it does so forever, while FFmpeg keeps reporting the same output. A working
 * encode moves on in every report: the processes this watches encode only sound, with any video
 * copied, so even a slow machine writes something every fraction of a second. A minute also covers a
 * busy machine or a network drive that hangs a while, and costs a stalled export only that minute.
 * Counted in reports rather than seconds, so a computer that sleeps, or a pause without reports (the
 * index written at the end), does not count. Tests lower it.
 */
export const aacStallLimit = { reports: 120 };

/** An AAC encode stopped because its output stopped moving. */
class AacStall extends Error {}

/**
 * Run an FFmpeg command that encodes AAC (`-c:a aac`), and make sure it ends: an encode whose output
 * stops moving for `aacStallLimit` is killed and run once more with the fast coder, which did not
 * stall on any audio that stalled the default coder. The first run keeps the default, the better
 * coder. A cancel through `signal` stops it as `ffmpeg` does, without a second run. FFmpeg writes its
 * progress to stdout, so the command must write its output to a file.
 */
export async function ffmpegAac(args: string[], opts: { signal?: AbortSignal; onStderr?: (chunk: string) => void } = {}, runner: FfmpegRunner = ffmpeg): Promise<void> {
  // the retry puts the fast coder after `-c:a aac`; a command that names the encoder another way would be
  // run again unchanged, and stall again, so it is refused before anything runs
  if (!args.some((a, i) => a === 'aac' && args[i - 1] === '-c:a')) throw new Error(`ffmpegAac needs the audio encoder given as -c:a aac: ${args.join(' ')}`);
  try {
    return await untilStalled(args, opts, runner);
  } catch (e) {
    if (!(e instanceof AacStall)) throw e;
  }
  const seconds = Math.round(aacStallLimit.reports / 2);
  console.warn(`[lynk] An AAC encode made no progress for ${seconds} s; encoding again with -aac_coder fast`);
  const fast = args.flatMap((a, i) => (a === 'aac' && args[i - 1] === '-c:a' ? [a, '-aac_coder', 'fast'] : [a]));
  try {
    return await untilStalled(fast, opts, runner);
  } catch (e) {
    if (!(e instanceof AacStall)) throw e;
    // all the reports say is that the output stood still: the encoder looping, or a disk or network drive
    // that stopped taking the file, look the same
    throw new Error(`An AAC encode made no progress for ${seconds} s, twice, the second time with -aac_coder fast. `
      + 'Either FFmpeg\'s AAC encoder loops on this audio (try another FFmpeg build, LYNK_FFMPEG), or the output could not be written (check the disk).');
  }
}

/** One run of `ffmpegAac`: rejects with AacStall when the output stands still for `aacStallLimit` reports. */
async function untilStalled(args: string[], opts: { signal?: AbortSignal; onStderr?: (chunk: string) => void }, runner: FfmpegRunner): Promise<void> {
  const stop = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
  // a report is a block of key=value lines that ends with progress=continue (or =end, the last)
  let rest = '';
  let report: Record<string, string> = {};
  let last = '';
  let same = 0;
  const onStdout = (chunk: Buffer) => {
    const lines = (rest + chunk.toString()).split(/\r?\n/);
    rest = lines.pop() ?? '';
    for (const line of lines) {
      const at = line.indexOf('=');
      if (at < 0) continue;
      const key = line.slice(0, at);
      if (key !== 'progress') {
        report[key] = line.slice(at + 1);
        continue;
      }
      // the output moves on when frames, bytes or time do: a mux waiting on its video still grows
      const now = `${report.frame} ${report.total_size} ${report.out_time_us}`;
      report = {};
      if (now !== last) {
        last = now;
        same = 0;
      } else if (line === 'progress=continue' && ++same >= aacStallLimit.reports && !stop.signal.aborted) {
        stop.abort(new AacStall('stalled'));
      }
    }
  };
  try {
    await runner(['-progress', 'pipe:1', ...args], { signal, onStdout, onStderr: opts.onStderr });
  } catch (e) {
    if (stop.signal.aborted && !opts.signal?.aborted) throw new AacStall('stalled');
    throw e;
  }
}
