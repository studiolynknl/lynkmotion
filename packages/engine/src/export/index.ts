import { spawn } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { frameAt, projectDuration } from '@lynkmotion/core';
import { cleanEvalError, renderPages, withRenderSession } from '../browser.ts';
import { ffmpeg, FFMPEG, parseFfmpegTime } from '../ffmpeg.ts';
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
}

/**
 * Tag frames as BT.709 limited range inside the filter graph. Since FFmpeg 8 the command line
 * negotiates colour space and range in the filter graph and takes primaries/transfer from the
 * frames, so output options alone would convert untagged frames as BT.601 and drop the tags.
 */
const BT709_FRAMES = 'setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv';

function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'video';
}

/**
 * Stream raw I420 frames (BT.709 limited range, converted in the render page)
 * into a lossless intermediate in the final pixel format.
 */
function startIntermediate(file: string, s: EncodeSettings) {
  const proc = spawn(FFMPEG, [
    '-hide_banner', '-nostdin', '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${s.width}x${s.height}`, '-r', String(s.fps), '-i', 'pipe:0',
    '-vf', BT709_FRAMES, '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', file,
  ]);
  let err = '';
  proc.stderr.on('data', (d) => { err += d.toString(); });
  const done = new Promise<void>((resolve, reject) => {
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`frame encoder failed: ${err.trim().split('\n').slice(-3).join(' ')}`))));
    proc.on('error', reject);
  });
  done.catch(() => undefined);
  return { proc, done };
}

/**
 * Export the project: FFmpeg audio mix → headless Chromium renders every frame
 * with the editor's compositor → lossless intermediate → final libx264 encode.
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
  const range = opts.range ?? { start: 0, end: full };
  const duration = range.end - range.start;
  const s = resolveExportSettings(project, opts, duration);
  const frames = Math.max(1, Math.round(duration * s.fps));
  const exactDuration = frames / s.fps;
  const job = Math.random().toString(36).slice(2, 10);
  const tmp = join(store.paths.tmp, `export-${job}`);
  await mkdir(tmp, { recursive: true });
  await mkdir(store.paths.exports, { recursive: true });
  const out = opts.out ?? join(store.paths.exports, `${slug(project.name)}-${s.preset}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.mp4`);
  onProgress({ stage: 'prepare', progress: 0 });
  try {
    // 1. audio
    onProgress({ stage: 'audio', progress: 0 });
    const wav = join(tmp, 'mix.wav');
    const hasAudio = await mixAudio(project, store, { start: range.start, end: range.start + exactDuration }, wav);
    const loud = hasAudio && opts.normalize !== false ? await measureForLoudnorm(wav, s.loudnessTarget) : null;
    onProgress({ stage: 'audio', progress: 1 });

    // 2. video frames: N render pages each stream a contiguous chunk into its own lossless segment
    const workers = workerCount(opts.workers, frames, s.fps);
    const chunks = Array.from({ length: workers }, (_, k) => {
      const first = Math.floor((frames * k) / workers);
      return { first, count: Math.floor((frames * (k + 1)) / workers) - first, file: join(tmp, `frames-${k}.mkv`), job: `${job}-${k}` };
    });
    let rendered = 0;
    await withRenderSession(store, async (session) => {
      const pages = await renderPages(session, workers);
      const encoders = chunks.map((c) => startIntermediate(c.file, s));
      try {
        await Promise.all(chunks.map(async (c, k) => {
          const enc = encoders[k];
          let next = c.first;
          session.routes.jobs.set(c.job, {
            project,
            write: async (n, data) => {
              if (n !== next) throw new Error(`frame ${n} out of order (expected ${next})`);
              if (data.length !== s.width * s.height * 1.5) throw new Error(`frame ${n} has ${data.length} bytes`);
              if (!enc.proc.stdin.write(data)) await new Promise<void>((r) => enc.proc.stdin.once('drain', r));
              next++;
              rendered++;
              if (rendered % 5 === 0 || rendered === frames) onProgress({ stage: 'render', progress: rendered / frames });
            },
          });
          try {
            await pages[k].evaluate(
              ([j, w, h, fps, start, first, count]) => (window as unknown as { lynk: { exportFrames: (...a: unknown[]) => Promise<number> } }).lynk.exportFrames(j, w, h, fps, start, first, count),
              [c.job, s.width, s.height, s.fps, range.start, c.first, c.count] as const,
            );
          } catch (e) {
            throw cleanEvalError(e);
          }
          enc.proc.stdin.end();
          await enc.done;
        }));
      } catch (e) {
        for (const enc of encoders) enc.proc.kill('SIGKILL');
        // wait until the encoders have exited: Windows cannot delete files they still hold open
        await Promise.allSettled(encoders.map((enc) => enc.done));
        throw e;
      } finally {
        for (const c of chunks) session.routes.jobs.delete(c.job);
        session.routes.frames.closeAll();
      }
    }, existing);
    const list = join(tmp, 'frames.txt');
    await writeFile(list, chunks.map((c) => `file '${c.file.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    const videoIn = ['-f', 'concat', '-safe', '0', '-i', list];

    // 3. final encode
    const audioIn = hasAudio ? ['-i', wav] : ['-f', 'lavfi', '-t', exactDuration.toFixed(6), '-i', 'anullsrc=r=48000:cl=stereo'];
    const audioFilter = loud ? ['-af', loudnormFilter(loud, s.loudnessTarget)] : [];
    const common = [
      '-vf', BT709_FRAMES, '-c:v', 'libx264', '-preset', s.x264Preset, '-profile:v', 'high', '-pix_fmt', 'yuv420p',
      '-g', String(Math.round(s.fps * 2)), '-keyint_min', String(Math.round(s.fps)), '-bf', '3',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    ];
    const onEnc = (pass: number, passes: number) => (chunk: string) => {
      const t = parseFfmpegTime(chunk);
      if (t !== undefined) onProgress({ stage: 'encode', progress: Math.min(1, ((pass - 1) + t / exactDuration) / passes) });
    };
    onProgress({ stage: 'encode', progress: 0 });
    if (s.targetVideoKbps) {
      const log = join(tmp, 'x264pass');
      await ffmpeg(['-y', ...videoIn, ...common, '-b:v', `${s.targetVideoKbps}k`, '-pass', '1', '-passlogfile', log, '-an', '-f', 'null', '-'], { onStderr: onEnc(1, 2) });
      await ffmpeg(['-y', ...videoIn, ...audioIn, '-map', '0:v:0', '-map', '1:a:0', ...common,
        '-b:v', `${s.targetVideoKbps}k`, '-maxrate', `${Math.round(s.targetVideoKbps * 1.5)}k`, '-bufsize', `${s.targetVideoKbps * 2}k`, '-pass', '2', '-passlogfile', log,
        ...audioFilter, '-c:a', 'aac', '-b:a', `${s.audioKbps}k`, '-ar', '48000', '-ac', '2', '-t', exactDuration.toFixed(6), '-movflags', '+faststart', out], { onStderr: onEnc(2, 2) });
    } else {
      await ffmpeg(['-y', ...videoIn, ...audioIn, '-map', '0:v:0', '-map', '1:a:0', ...common,
        '-crf', String(s.crf), '-maxrate', `${s.maxrateKbps}k`, '-bufsize', `${s.bufsizeKbps}k`,
        ...audioFilter, '-c:a', 'aac', '-b:a', `${s.audioKbps}k`, '-ar', '48000', '-ac', '2', '-t', exactDuration.toFixed(6), '-movflags', '+faststart', out], { onStderr: onEnc(1, 1) });
    }
    const size = (await stat(out)).size;
    const result: ExportResult = {
      file: out, size, duration: exactDuration, bitrateKbps: Math.round((size * 8) / 1000 / exactDuration), width: s.width, height: s.height, fps: s.fps,
      preset: s.preset, warnings: s.warnings, settings: s,
    };
    if (PLATFORM_LIMIT(s.preset) && size / 1024 / 1024 > PLATFORM_LIMIT(s.preset)!) result.warnings.push(`File is ${(size / 1048576).toFixed(1)} MB, above the ${PLATFORM_LIMIT(s.preset)} MB limit.`);
    onProgress({ stage: 'done', progress: 1 });
    return result;
  } finally {
    // a failed cleanup leaves files in .cache/tmp; it must not hide the export's own result or error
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

/** Render one frame as PNG (what an agent "sees"). */
export async function renderStill(store: ProjectStore, t: number, opts: { width?: number } = {}, existing?: { routes: RenderRoutes; baseUrl: string }): Promise<Buffer> {
  const width = Math.round(opts.width ?? Math.min(720, store.project.settings.width));
  const fps = store.project.settings.fps;
  const tt = frameAt(t, fps) / fps;
  return withRenderSession(store, async (s) => {
    try {
      const url = await s.page.evaluate(([time, w]) => (window as unknown as { lynk: { still: (t: number, w: number) => Promise<string> } }).lynk.still(time, w), [tt, width] as const);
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
      const url = await s.page.evaluate(([t, w, c]) => (window as unknown as { lynk: { sheet: (t: number[], w: number, c: number) => Promise<string> } }).lynk.sheet(t, w, c), [ts, cellWidth, columns] as const);
      return dataUrlToBuffer(url);
    } catch (e) {
      throw cleanEvalError(e);
    } finally {
      s.routes.frames.closeAll();
    }
  }, existing);
}
