import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ffmpeg } from './ffmpeg.ts';
import { renameRetry } from './fs-retry.ts';

/** The FFmpeg call `denoiseAudio` makes; a test passes its own to see what a failing FFmpeg does. */
export type FfmpegRunner = (args: string[], opts?: { signal?: AbortSignal }) => Promise<unknown>;

/**
 * Write the audio of `src` with background noise removed (FFT denoiser, noise floor -25 dB) to `out`.
 * It is encoded to a temp file next to `out` and renamed, so `out` never holds a half-written file.
 */
export async function denoiseAudio(src: string, out: string, signal?: AbortSignal, run: FfmpegRunner = ffmpeg): Promise<void> {
  signal?.throwIfAborted();
  await mkdir(dirname(out), { recursive: true });
  signal?.throwIfAborted();
  const tmp = `${out}.${process.pid}.tmp.m4a`;
  try {
    await run(['-y', '-i', src, '-vn', '-af', 'afftdn=nf=-25', '-c:a', 'aac', '-b:a', '192k', tmp], { signal });
    await renameRetry(tmp, out);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}
