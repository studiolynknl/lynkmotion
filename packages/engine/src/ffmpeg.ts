import { spawn } from 'node:child_process';

export const FFMPEG = process.env.LYNK_FFMPEG || 'ffmpeg';
export const FFPROBE = process.env.LYNK_FFPROBE || 'ffprobe';

export interface RunResult { code: number; stdout: Buffer; stderr: string }

/** Run a binary, collecting stdout (binary) and stderr (text). Rejects on spawn failure only. */
export function run(bin: string, args: string[], opts: { input?: Buffer; onStderr?: (chunk: string) => void; signal?: AbortSignal } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], signal: opts.signal });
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
      if (e.code === 'ENOENT') reject(new Error(`${bin} not found. Install FFmpeg (https://ffmpeg.org/download.html) or set LYNK_FFMPEG / LYNK_FFPROBE.`));
      else reject(e);
    });
    child.on('close', (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err }));
    if (opts.input) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export async function ffmpeg(args: string[], opts: Parameters<typeof run>[2] = {}): Promise<RunResult> {
  const r = await run(FFMPEG, ['-hide_banner', '-nostdin', ...args], opts);
  if (r.code !== 0) {
    const tail = r.stderr.trim().split('\n').slice(-8).join('\n');
    throw new Error(`ffmpeg failed (exit ${r.code}): ${tail}`);
  }
  return r;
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
