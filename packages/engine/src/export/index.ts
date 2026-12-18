import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { frameAt, projectDuration, type Project } from '@lynkmotion/core';
import type { Page } from 'playwright-core';
import { cleanEvalError, closeRenderPage, renderPages, withRenderSession } from '../browser.ts';
import { encoderFor, ffmpeg, ffmpegAac, FFMPEG, parseFfmpegTime, type H264Encoder } from '../ffmpeg.ts';
import { renameRetry } from '../fs-retry.ts';
import { killTree } from '../process-tree.ts';
import type { RenderRoutes } from '../http/render-routes.ts';
import type { ProjectStore } from '../store.ts';
import { loudnormFilter, measureForLoudnorm, mixAudio } from './audio.ts';
import { resolveExportSettings, type EncodeSettings, type ExportOptions } from './presets.ts';

export * from './presets.ts';
export * from './audio.ts';

export interface ExportProgress { stage: 'prepare' | 'audio' | 'render' | 'encode' | 'done'; progress: number; message?: string }
export interface ExportResult {
  file: string;
  size: number;
  duration: number;
  bitrateKbps: number;
  width: number;
  height: number;
  fps: number;
  preset: string;
  warnings: string[];
  settings: EncodeSettings;
  /** The H.264 encoder that made the video. */
  encoder: H264Encoder;
  /** Why the platform's encoder was not used, when it failed and libx264 took over. */
  encoderFallback?: string;
}

/**
 * Tag frames as BT.709 limited range inside the filter graph. Since FFmpeg 8 the command line
 * negotiates colour space and range in the filter graph and takes primaries/transfer from the
 * frames, so output options alone would convert untagged frames as BT.601 and drop the tags.
 */
const BT709_FRAMES = 'setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv';
const BT709_TAGS = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];

function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'video';
}

/** VideoToolbox's target bitrate as a share of the quality level's cap: keeps Mac files close to x264 CRF sizes. */
const VIDEOTOOLBOX_TARGET_SHARE = 0.65;

/**
 * Video options of the final encode. Both encoders make High profile yuv420p with a keyframe every
 * 2 s and BT.709 limited-range tags. libx264 encodes at the quality level's CRF under its bitrate
 * cap; VideoToolbox has no CRF, so it gets a share of that bitrate as its target, the bitrate as its
 * cap, and may use Apple's software encoder where the hardware cannot start (`-allow_sw 1`).
 * Two-pass target-size encodes add their bitrate per pass.
 */
export function videoEncoderArgs(s: EncodeSettings, encoder: H264Encoder): string[] {
  const gop = ['-g', String(Math.round(s.fps * 2))];
  if (encoder === 'h264_videotoolbox') {
    return ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-pix_fmt', 'yuv420p', ...gop,
      '-b:v', `${Math.round(s.maxrateKbps * VIDEOTOOLBOX_TARGET_SHARE)}k`, '-maxrate', `${s.maxrateKbps}k`, '-bufsize', `${s.bufsizeKbps}k`, ...BT709_TAGS];
  }
  const x264 = ['-c:v', 'libx264', '-preset', s.x264Preset, '-profile:v', 'high', '-pix_fmt', 'yuv420p', ...gop,
    '-keyint_min', String(Math.round(s.fps)), '-bf', '3', ...BT709_TAGS];
  return s.targetVideoKbps ? x264 : [...x264, '-crf', String(s.crf), '-maxrate', `${s.maxrateKbps}k`, '-bufsize', `${s.bufsizeKbps}k`];
}

/** A video encoder failed (rather than the render): another encoder may still succeed. */
class EncoderFailure extends Error {}

/** An FFmpeg process that takes raw I420 frames (BT.709 limited range, converted in the render page) on stdin. */
class FrameEncoder {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly done: Promise<void>;
  failed: Error | null = null;
  exited = false;
  killed = false;
  /** Rejects the write that waits for 'drain', when FFmpeg exits instead. */
  private waiting: (() => void) | null = null;

  constructor(args: string[], readonly label: string) {
    this.proc = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...args]);
    // EPIPE once FFmpeg has exited; the failure is reported through `done`
    this.proc.stdin.on('error', () => undefined);
    let err = '';
    this.proc.stderr.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-8000); });
    this.done = new Promise<void>((resolve, reject) => {
      this.proc.on('close', (code, signal) => {
        this.exited = true;
        if (code !== 0) {
          const tail = err.trim().split('\n').slice(-3).join(' ');
          this.failed ??= new Error(`${label} failed (${signal ?? `exit ${code}`})${tail ? `: ${tail}` : ''}`);
        }
        this.waiting?.();
        if (this.failed) reject(this.failed);
        else resolve();
      });
      this.proc.on('error', (e) => {
        this.exited = true;
        this.failed ??= new Error(`${label} did not start: ${e.message}`);
        this.waiting?.();
        reject(this.failed);
      });
    });
    this.done.catch(() => undefined);
  }

  /** Write one frame; waits while FFmpeg is behind, and throws once it has failed. */
  async write(data: Buffer) {
    if (this.exited) throw this.stopped();
    if (this.proc.stdin.write(data)) return;
    await new Promise<void>((resolve, reject) => {
      const drained = () => { this.waiting = null; resolve(); };
      this.waiting = () => { this.proc.stdin.off('drain', drained); this.waiting = null; reject(this.stopped()); };
      this.proc.stdin.once('drain', drained);
    });
  }

  private stopped() {
    return this.failed ?? new Error(`${this.label} stopped before the last frame`);
  }

  async finish() {
    this.proc.stdin.end();
    await this.done;
  }

  kill() {
    if (this.exited) return;
    this.killed = true;
    killTree(this.proc);
  }
}

interface Chunk { first: number; count: number; file: string; job: string }

/**
 * How long a render page may go without answering before it is closed (and the render fails), so a
 * stuck page never holds the project's render queue. An export frame takes well under a second here
 * and a few seconds on a slow machine with 4K sources; the first frame of a chunk also loads the
 * project's fonts, images and decoders. A still is one such frame, a contact sheet one per cell.
 * After a cancel or a failure a page stops at its next frame; one still rendering after `stopGraceMs`
 * is stuck. Tests lower them.
 */
export const renderLimits = { frameMs: 60_000, firstFrameMs: 180_000, stopGraceMs: 10_000, stillMs: 120_000, sheetBaseMs: 120_000, sheetPerFrameMs: 10_000 };

/**
 * Render frames [chunk.first, +count) of every chunk in its own render page, in parallel, and
 * stream each chunk's frames in order into its own encoder. On any failure every encoder is
 * killed and every page has stopped before this throws; a failed encoder throws EncoderFailure.
 */
async function renderChunks(
  store: ProjectStore, project: Project, s: EncodeSettings, start: number, chunks: Chunk[],
  encoderArgs: (c: Chunk) => string[], label: string, onFrame: () => void,
  existing?: { routes: RenderRoutes; baseUrl: string }, signal?: AbortSignal,
) {
  await withRenderSession(store, async (session) => {
    signal?.throwIfAborted();
    const pages = await renderPages(session, chunks.length);
    const encoders = chunks.map((c) => new FrameEncoder(encoderArgs(c), label));
    const rendering = new Set<Page>(pages);
    // close the pages still rendering: their evaluate rejects, and the next render opens new ones
    const closeStuck = () => { for (const p of rendering) void closeRenderPage(p); };
    let firstError: unknown = null;
    let grace: NodeJS.Timeout | undefined;
    const stop = (e: unknown) => {
      if (firstError) return;
      firstError = e;
      for (const enc of encoders) enc.kill();
      grace = setTimeout(closeStuck, renderLimits.stopGraceMs);
    };
    // cancelled: the encoders stop, and the pages stop at their next frame (its write is refused)
    const onAbort = () => stop(signal!.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    // a page that sends no frame for a minute is stuck (the first frame gets longer, see renderLimits)
    let lastFrame = Date.now();
    let frames = 0;
    const watchdog = setInterval(() => {
      const limit = frames ? renderLimits.frameMs : renderLimits.firstFrameMs;
      if (!rendering.size || Date.now() - lastFrame < limit) return;
      stop(new Error(`The render stopped: no new frame for ${Math.round(limit / 1000)} s.`));
      closeStuck();
    }, Math.min(5_000, renderLimits.frameMs / 4));
    try {
      await Promise.allSettled(chunks.map(async (c, k) => {
        const enc = encoders[k];
        let next = c.first;
        session.routes.jobs.set(c.job, {
          project,
          write: async (n, data) => {
            lastFrame = Date.now();
            frames++;
            signal?.throwIfAborted();
            if (n !== next) throw new Error(`frame ${n} out of order (expected ${next})`);
            if (data.length !== s.width * s.height * 1.5) throw new Error(`frame ${n} has ${data.length} bytes`);
            await enc.write(data);
            next++;
            onFrame();
          },
        });
        try {
          await pages[k].evaluate(
            ([j, w, h, fps, t0, first, count]) => (window as unknown as { lynk: { exportFrames: (...a: unknown[]) => Promise<number> } }).lynk.exportFrames(j, w, h, fps, t0, first, count),
            [c.job, s.width, s.height, s.fps, start, c.first, c.count] as const,
          ).finally(() => rendering.delete(pages[k]));
          await enc.finish();
        } catch (e) {
          stop(enc.failed && !enc.killed ? enc.failed : cleanEvalError(e));
          throw e;
        }
      }));
      // wait until the encoders have exited: Windows cannot delete files they still hold open
      await Promise.allSettled(encoders.map((enc) => enc.done));
    } finally {
      clearInterval(watchdog);
      clearTimeout(grace);
      signal?.removeEventListener('abort', onAbort);
      for (const c of chunks) session.routes.jobs.delete(c.job);
      session.routes.frames.closeAll();
    }
    signal?.throwIfAborted();
    if (firstError) {
      const broken = encoders.find((enc) => enc.failed && !enc.killed);
      if (broken) throw new EncoderFailure(broken.failed!.message);
      throw firstError;
    }
  }, existing);
}

/**
 * Export the project: FFmpeg audio mix, then headless Chromium renders every frame with the
 * editor's compositor, in parallel chunks that stream straight into the final video encoder;
 * the chunks are joined without re-encoding and muxed with the audio. Target-size exports
 * keep libx264 two-pass, which reads the frames twice, from a lossless intermediate.
 */
export async function exportProject(
  store: ProjectStore,
  opts: ExportOptions = {},
  onProgress: (p: ExportProgress) => void = () => {},
  existing?: { routes: RenderRoutes; baseUrl: string },
): Promise<ExportResult> {
  const project = structuredClone(store.project);
  const full = projectDuration(project);
  if (full <= 0) throw new Error('Nothing to export: the timeline is empty.');
  // a range past the edit would render black frames up to its end, and NaN would render one frame
  const asked = opts.range ?? { start: 0, end: full };
  if (!Number.isFinite(asked.start) || !Number.isFinite(asked.end) || asked.start < 0 || asked.end <= asked.start) {
    throw new Error(`Invalid export range ${asked.start}-${asked.end}: give a start and an end in seconds, with the end after the start.`);
  }
  if (asked.start >= full) throw new Error(`Invalid export range ${asked.start}-${asked.end}: the project is only ${full.toFixed(2)} s long.`);
  const range = { start: asked.start, end: Math.min(asked.end, full) };
  const duration = range.end - range.start;
  const s = resolveExportSettings(project, opts, duration);
  if (range.end < asked.end) s.warnings.push(`Export range ends at ${asked.end} s, after the project; it was cut to ${full.toFixed(2)} s.`);
  const frames = Math.max(1, Math.round(duration * s.fps));
  const exactDuration = frames / s.fps;
  const job = Math.random().toString(36).slice(2, 10);
  await mkdir(store.paths.exports, { recursive: true });
  const out = opts.out ?? join(store.paths.exports, `${slug(project.name)}-${s.preset}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.mp4`);
  // fail before the render, not after it: FFmpeg picks the container from the extension and needs the folder
  if (!/^\.(mp4|m4v|mov)$/i.test(extname(out))) throw new Error(`Export file "${out}" must end in .mp4 (or .m4v, .mov): the video is an H.264 MP4.`);
  await mkdir(dirname(out), { recursive: true });
  const tmp = join(store.paths.tmp, `export-${job}`);
  await mkdir(tmp, { recursive: true });
  // FFmpeg writes the file under this name and it takes out's name once it is whole: a failed or
  // cancelled export leaves no broken file at out, and an earlier export there stays as it was
  const partial = `${out.slice(0, out.length - extname(out).length)}.partial${extname(out)}`;
  let finished = false;
  onProgress({ stage: 'prepare', progress: 0 });
  try {
    // 1. audio
    onProgress({ stage: 'audio', progress: 0 });
    const wav = join(tmp, 'mix.wav');
    // "Ruis weg": wait for the cleaned files of clips that ask for them; a failure leaves the original audio and a warning
    const cleaning = new Set<string>();
    for (const t of project.tracks) for (const c of t.clips) if ((c.type === 'video' || c.type === 'audio') && c.denoise && !c.muted) cleaning.add(c.mediaId);
    await Promise.all([...cleaning].map((id) => store.ensureDenoised(id)));
    opts.signal?.throwIfAborted();
    const hasAudio = await mixAudio(project, store, { start: range.start, end: range.start + exactDuration }, wav, { transcripts: store.transcripts, analysis: store.analysis }, s.warnings);
    opts.signal?.throwIfAborted();
    const loud = hasAudio && opts.normalize !== false ? await measureForLoudnorm(wav, s.loudnessTarget) : null;
    onProgress({ stage: 'audio', progress: 1 });
    opts.signal?.throwIfAborted();

    // 2. video: N render pages each stream a contiguous chunk into its own encoder
    const twoPass = !!s.targetVideoKbps;
    let encoder: H264Encoder = twoPass ? 'libx264' : opts.encoder ?? await encoderFor();
    let encoderFallback: string | undefined;
    const workers = workerCount(opts.workers, frames, s.fps);
    const chunks: Chunk[] = Array.from({ length: workers }, (_, k) => {
      const first = Math.floor((frames * k) / workers);
      return { first, count: Math.floor((frames * (k + 1)) / workers) - first, file: join(tmp, twoPass ? `frames-${k}.mkv` : `video-${k}.mp4`), job: `${job}-${k}` };
    });
    const rawIn = ['-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${s.width}x${s.height}`, '-r', String(s.fps), '-i', 'pipe:0', '-vf', BT709_FRAMES];
    const render = async (enc: H264Encoder) => {
      let rendered = 0;
      const args = (c: Chunk) => twoPass
        ? [...rawIn, '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', ...BT709_TAGS, c.file]
        : [...rawIn, ...videoEncoderArgs(s, enc), '-an', '-f', 'mp4', c.file];
      await renderChunks(store, project, s, range.start, chunks, args, twoPass ? 'frame encoder' : `video encoder (${enc})`, () => {
        rendered++;
        if (rendered % 5 === 0 || rendered === frames) onProgress({ stage: 'render', progress: rendered / frames });
      }, existing, opts.signal);
    };
    try {
      await render(encoder);
    } catch (e) {
      if (encoder === 'libx264' || !(e instanceof EncoderFailure) || opts.signal?.aborted) throw e;
      encoderFallback = `${e.message.slice(0, 300)}; encoded with libx264 instead`;
      console.warn(`[lynk] export: ${encoderFallback}`);
      encoder = 'libx264';
      onProgress({ stage: 'render', progress: 0, message: 'libx264' });
      await render(encoder);
    }
    const list = join(tmp, 'frames.txt');
    await writeFile(list, chunks.map((c) => `file '${c.file.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    let videoIn = ['-f', 'concat', '-safe', '0', '-i', list];

    // 3. final encode (two-pass) or mux
    const audioIn = hasAudio ? ['-i', wav] : ['-f', 'lavfi', '-t', exactDuration.toFixed(6), '-i', 'anullsrc=r=48000:cl=stereo'];
    const audioOut = [...(loud ? ['-af', loudnormFilter(loud, s.loudnessTarget)] : []), '-c:a', 'aac', '-b:a', `${s.audioKbps}k`, '-ar', '48000', '-ac', '2'];
    // each FFmpeg run fills its share of the encode bar, `from` to `to`, by the time it has written. A
    // two-pass export runs three: the two video passes, then the mux that encodes the sound (quick, but
    // the bar must not be full while it runs)
    const onEnc = (from: number, to: number) => (chunk: string) => {
      const t = parseFfmpegTime(chunk);
      if (t !== undefined) onProgress({ stage: 'encode', progress: from + (to - from) * Math.min(1, t / exactDuration) });
    };
    onProgress({ stage: 'encode', progress: 0 });
    // a cancel stops FFmpeg (its spawn gets the signal) and the export rejects with the signal's reason
    const encodeRun = async (run: (args: string[], o: { onStderr?: (chunk: string) => void; signal?: AbortSignal }) => Promise<unknown>, args: string[], onStderr?: (chunk: string) => void) => {
      try {
        await run(args, { onStderr, signal: opts.signal });
      } catch (e) {
        opts.signal?.throwIfAborted();
        throw e;
      }
    };
    if (twoPass) {
      // the video only: the sound is encoded in the mux below, where the video is copied, so the process
      // that encodes AAC always moves on while it works (see aacStallLimit)
      const common = ['-vf', BT709_FRAMES, ...videoEncoderArgs(s, 'libx264')];
      const log = join(tmp, 'x264pass');
      const video = join(tmp, 'video.mp4');
      await encodeRun(ffmpeg, ['-y', ...videoIn, ...common, '-b:v', `${s.targetVideoKbps}k`, '-pass', '1', '-passlogfile', log, '-an', '-f', 'null', '-'], onEnc(0, 0.45));
      await encodeRun(ffmpeg, ['-y', ...videoIn, ...common,
        '-b:v', `${s.targetVideoKbps}k`, '-maxrate', `${Math.round(s.targetVideoKbps! * 1.5)}k`, '-bufsize', `${s.targetVideoKbps! * 2}k`, '-pass', '2', '-passlogfile', log,
        '-an', '-t', exactDuration.toFixed(6), video], onEnc(0.45, 0.9));
      videoIn = ['-i', video];
    }
    // the video as it is (the chunks, encoded with the same settings, or the second pass) and the sound
    // encoded: FFmpeg 9.1's AAC encoder can stall, and ffmpegAac sees to it that the export ends all the same
    await encodeRun(ffmpegAac, ['-y', ...videoIn, ...audioIn, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
      ...audioOut, '-t', exactDuration.toFixed(6), '-movflags', '+faststart', partial], twoPass ? onEnc(0.9, 1) : onEnc(0, 1));
    opts.signal?.throwIfAborted();
    await renameRetry(partial, out);
    finished = true;
    const size = (await stat(out)).size;
    const result: ExportResult = {
      file: out, size, duration: exactDuration, bitrateKbps: Math.round((size * 8) / 1000 / exactDuration), width: s.width, height: s.height, fps: s.fps,
      preset: s.preset, warnings: s.warnings, settings: s, encoder, ...(encoderFallback ? { encoderFallback } : {}),
    };
    if (PLATFORM_LIMIT(s.preset) && size / 1024 / 1024 > PLATFORM_LIMIT(s.preset)!) result.warnings.push(`File is ${(size / 1048576).toFixed(1)} MB, above the ${PLATFORM_LIMIT(s.preset)} MB limit.`);
    onProgress({ stage: 'done', progress: 1 });
    return result;
  } finally {
    // a failed cleanup leaves files in .cache/tmp; it must not hide the export's own result or error
    if (!finished) await rm(partial, { force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  }
}

/** Parallel render pages: one per spare core (max 4), a single one for short clips. */
export function workerCount(requested: number | undefined, frames: number, fps: number): number {
  const auto = frames < fps * 2 ? 1 : Math.min(4, Math.max(1, availableParallelism() - 1));
  return Math.max(1, Math.min(requested ?? auto, frames, 8));
}

import { PLATFORM_PRESETS } from './presets.ts';
function PLATFORM_LIMIT(name: string) {
  return PLATFORM_PRESETS[name]?.maxSizeMB;
}

function dataUrlToBuffer(url: string): Buffer {
  return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
}

/**
 * `evaluate` on the session's first page, or an error after `ms`: the page is then closed, so the
 * project's next render opens a new one instead of waiting behind a stuck page.
 */
async function within<T>(page: Page, ms: number, what: string, evaluate: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void closeRenderPage(page);
      reject(new Error(`The ${what} did not render within ${Math.round(ms / 1000)} s.`));
    }, ms);
  });
  try {
    return await Promise.race([evaluate, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Render one frame as PNG (what an agent "sees"). */
export async function renderStill(store: ProjectStore, t: number, opts: { width?: number } = {}, existing?: { routes: RenderRoutes; baseUrl: string }): Promise<Buffer> {
  const width = Math.round(opts.width ?? Math.min(720, store.project.settings.width));
  const fps = store.project.settings.fps;
  const tt = frameAt(t, fps) / fps;
  return withRenderSession(store, async (s) => {
    try {
      const url = await within(s.page, renderLimits.stillMs, 'frame',
        s.page.evaluate(([time, w]) => (window as unknown as { lynk: { still: (t: number, w: number) => Promise<string> } }).lynk.still(time, w), [tt, width] as const));
      return dataUrlToBuffer(url);
    } catch (e) {
      throw cleanEvalError(e);
    } finally {
      s.routes.frames.closeAll();
    }
  }, existing);
}

/** A grid of frames with timecodes — a cheap way for an agent to review a whole edit. */
export async function renderContactSheet(store: ProjectStore, times?: number[], opts: { cellWidth?: number; columns?: number } = {}, existing?: { routes: RenderRoutes; baseUrl: string }): Promise<Buffer> {
  const dur = projectDuration(store.project);
  const ts = times ?? Array.from({ length: 12 }, (_, i) => (dur * (i + 0.5)) / 12);
  const columns = opts.columns ?? (store.project.settings.height > store.project.settings.width ? 6 : 4);
  const cellWidth = opts.cellWidth ?? (store.project.settings.height > store.project.settings.width ? 180 : 320);
  return withRenderSession(store, async (s) => {
    try {
      const url = await within(s.page, renderLimits.sheetBaseMs + ts.length * renderLimits.sheetPerFrameMs, 'contact sheet',
        s.page.evaluate(([t, w, c]) => (window as unknown as { lynk: { sheet: (t: number[], w: number, c: number) => Promise<string> } }).lynk.sheet(t, w, c), [ts, cellWidth, columns] as const));
      return dataUrlToBuffer(url);
    } catch (e) {
      throw cleanEvalError(e);
    } finally {
      s.routes.frames.closeAll();
    }
  }, existing);
}
