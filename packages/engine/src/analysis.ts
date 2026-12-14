import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Analysis, MediaAsset } from '@lynkmotion/core';
import { ffmpeg } from './ffmpeg.ts';

export async function measureLoudness(file: string): Promise<Analysis['loudness'] | undefined> {
  const r = await ffmpeg(['-i', file, '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  const summary = r.stderr.slice(r.stderr.lastIndexOf('Summary:'));
  const i = /I:\s+(-?[\d.]+|-inf) LUFS/.exec(summary);
  if (!i || i[1] === '-inf') return undefined;
  const lra = /LRA:\s+(-?[\d.]+) LU/.exec(summary);
  const tp = /Peak:\s+(-?[\d.]+|-inf) dBFS/.exec(summary);
  return { integrated: Number(i[1]), lra: lra ? Number(lra[1]) : undefined, truePeak: tp && tp[1] !== '-inf' ? Number(tp[1]) : undefined };
}

export async function detectSilences(file: string, noiseDb: number, minDur = 0.25, duration = Infinity) {
  const r = await ffmpeg(['-i', file, '-vn', '-af', `silencedetect=noise=${noiseDb}dB:d=${minDur}`, '-f', 'null', '-']);
  const out: { start: number; end: number }[] = [];
  let start: number | undefined;
  for (const line of r.stderr.split('\n')) {
    const s = /silence_start: (-?[\d.]+)/.exec(line);
    if (s) start = Math.max(0, Number(s[1]));
    const e = /silence_end: ([\d.]+)/.exec(line);
    if (e && start !== undefined) {
      out.push({ start: round3(start), end: round3(Number(e[1])) });
      start = undefined;
    }
  }
  if (start !== undefined && Number.isFinite(duration)) out.push({ start: round3(start), end: round3(duration) });
  return out;
}

export async function detectScenes(file: string, threshold = 0.35): Promise<number[]> {
  const r = await ffmpeg(['-i', file, '-an', '-vf', `scale=320:-2,select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-']);
  const out: number[] = [];
  for (const m of r.stderr.matchAll(/pts_time:([\d.]+)/g)) out.push(round3(Number(m[1])));
  return out;
}

/** Peaks (0–255) at 100 per second, mono. */
export async function waveformPeaks(file: string, perSecond = 100): Promise<number[]> {
  const sampleRate = 8000;
  const r = await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-']);
  const samples = new Int16Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 2));
  const win = sampleRate / perSecond;
  const peaks: number[] = [];
  for (let i = 0; i < samples.length; i += win) {
    let max = 0;
    const end = Math.min(samples.length, i + win);
    for (let k = i; k < end; k++) { const v = Math.abs(samples[k]); if (v > max) max = v; }
    peaks.push(Math.min(255, Math.round(Math.sqrt(max / 32768) * 255)));
  }
  return peaks;
}

export async function makeProxy(file: string, out: string) {
  await mkdir(dirname(out), { recursive: true });
  await ffmpeg(['-y', '-i', file, '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', 'scale=w=960:h=960:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-movflags', '+faststart', out]);
}

export interface FilmstripMeta { interval: number; count: number; tileWidth: number; tileHeight: number }

export async function makeFilmstrip(file: string, duration: number, out: string): Promise<FilmstripMeta> {
  await mkdir(dirname(out), { recursive: true });
  const count = Math.max(1, Math.min(120, Math.ceil(duration)));
  const interval = duration / count;
  const tileHeight = 96;
  await ffmpeg(['-y', '-i', file, '-an', '-vf', `fps=1/${interval.toFixed(4)},scale=-2:${tileHeight},tile=${count}x1`, '-frames:v', '1', '-q:v', '5', out]);
  const { probe } = await import('./probe.ts');
  const p = await probe(out);
  return { interval, count, tileWidth: Math.round((p.width ?? count) / count), tileHeight };
}

/** Full analysis for one media asset. Writes cache files and returns the Analysis record. */
export async function analyzeMedia(asset: MediaAsset, absPath: string, paths: { proxy: string; waveform: string; filmstrip: string; filmstripMeta: string }): Promise<Analysis> {
  const analysis: Analysis = { format: 'lynkmotion.analysis', version: 1, mediaId: asset.id, probe: asset.probe, silences: [], scenes: [] };
  const jobs: Promise<unknown>[] = [];
  if (asset.probe.hasAudio) {
    jobs.push((async () => {
      analysis.loudness = await measureLoudness(absPath);
      const integrated = analysis.loudness?.integrated ?? -23;
      const noise = Math.max(-55, Math.min(-30, Math.round(integrated - 20)));
      analysis.silences = await detectSilences(absPath, noise, 0.25, asset.probe.duration);
      const peaks = await waveformPeaks(absPath);
      await mkdir(dirname(paths.waveform), { recursive: true });
      await writeFile(paths.waveform, JSON.stringify({ perSecond: 100, peaks }));
    })());
  }
  if (asset.kind === 'video') {
    jobs.push(detectScenes(absPath).then((s) => { analysis.scenes = s; }));
    jobs.push(makeProxy(absPath, paths.proxy));
    jobs.push(makeFilmstrip(absPath, asset.probe.duration, paths.filmstrip).then((meta) => writeFile(paths.filmstripMeta, JSON.stringify(meta))));
  }
  await Promise.all(jobs);
  return analysis;
}

function round3(n: number) {
  return Math.round(n * 1000) / 1000;
}
