import { spawn } from 'node:child_process';

export const FFMPEG = process.env.LYNK_FFMPEG || 'ffmpeg';
export const FFPROBE = process.env.LYNK_FFPROBE || 'ffprobe';

export interface RunResult { code: number; stdout: Buffer; stderr: string }

/**
 * Run a binary, collecting stdout (binary) and stderr (text). Rejects on spawn failure, and when
 * `signal` aborts: the process is killed and the promise rejects once it has exited, so a caller that
 * awaits it knows the process is gone.
 */
export function run(bin: string, args: string[], opts: { input?: Buffer; onStderr?: (chunk: string) => void; signal?: AbortSignal } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(abortError(opts.signal));
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let aborted: Error | null = null;
    const onAbort = () => {
      aborted = abortError(opts.signal!);
      child.kill('SIGKILL');
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (d: Buffer) => out.push(d));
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
