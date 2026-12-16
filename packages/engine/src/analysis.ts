import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Analysis, MediaAsset } from '@lynkmotion/core';
import { ffmpeg } from './ffmpeg.ts';

export async function measureLoudness(file: string): Promise<Analysis['loudness'] | undefined> {
  const r = await ffmpeg(['-i', file, '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  return parseLoudness(r.stderr);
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
  return peaksOf(r.stdout, sampleRate, perSecond);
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

/** Silence thresholds analyzeMedia can pick: the integrated loudness minus 20, within -55..-30 dB. */
const NOISE_MIN = -55;
const NOISE_MAX = -30;
const noiseFor = (integrated: number) => Math.max(NOISE_MIN, Math.min(NOISE_MAX, Math.round(integrated - 20)));

/** Parse an ebur128 summary (the text after its last "Summary:"). */
function parseLoudness(stderr: string): Analysis['loudness'] | undefined {
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const i = /I:\s+(-?[\d.]+|-inf) LUFS/.exec(summary);
  if (!i || i[1] === '-inf') return undefined;
  const lra = /LRA:\s+(-?[\d.]+) LU/.exec(summary);
  const tp = /Peak:\s+(-?[\d.]+|-inf) dBFS/.exec(summary);
  return { integrated: Number(i[1]), lra: lra ? Number(lra[1]) : undefined, truePeak: tp && tp[1] !== '-inf' ? Number(tp[1]) : undefined };
}

function peaksOf(pcm: Buffer, sampleRate: number, perSecond: number): number[] {
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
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

/** Run FFmpeg, handing each stderr line to `onLine` as it arrives (run() keeps only the last megabyte of a long log). */
function ffmpegLines(args: string[], onLine: (line: string) => void) {
  let rest = '';
  return ffmpeg(args, {
    onStderr: (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      for (const l of lines) onLine(l);
    },
  }).finally(() => { if (rest) onLine(rest); });
}

type CachePaths = { proxy: string; waveform: string; filmstrip: string; filmstripMeta: string };

/** One decode of the video, split into the proxy (with the sound), scene detection and the filmstrip. */
async function videoPass(asset: MediaAsset, absPath: string, paths: CachePaths): Promise<number[]> {
  await mkdir(dirname(paths.proxy), { recursive: true });
  await mkdir(dirname(paths.filmstrip), { recursive: true });
  const count = Math.max(1, Math.min(120, Math.ceil(asset.probe.duration)));
  const interval = asset.probe.duration / count;
  const tileHeight = 96;
  const graph = [
    '[0:v:0]split=3[pv][sv][fv]',
    '[pv]scale=w=960:h=960:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[proxyv]',
    // named, so its lines can be told from FFmpeg's other output
    "[sv]scale=320:-2,select='gt(scene,0.35)',showinfo@scenes,nullsink",
    `[fv]fps=1/${interval.toFixed(4)},scale=-2:${tileHeight},tile=${count}x1[stripv]`,
  ];
  const scenes: number[] = [];
  await ffmpegLines(['-nostats', '-y', '-i', absPath, '-filter_complex', graph.join(';'),
    '-map', '[proxyv]', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-movflags', '+faststart', paths.proxy,
    '-map', '[stripv]', '-frames:v', '1', '-q:v', '5', paths.filmstrip,
  ], (line) => {
    const m = /^\[showinfo@scenes @ [^\]]+\].*pts_time:([\d.]+)/.exec(line);
    if (m) scenes.push(round3(Number(m[1])));
  });
  const { probe } = await import('./probe.ts');
  const p = await probe(paths.filmstrip);
  const meta: FilmstripMeta = { interval, count, tileWidth: Math.round((p.width ?? count) / count), tileHeight };
  await writeFile(paths.filmstripMeta, JSON.stringify(meta));
  return scenes;
}

/**
 * One decode of the audio, split into loudness, silences and the waveform. The silence threshold
 * follows the loudness, which is only known at the end, so silences are detected at every threshold
 * it can be (26 cheap filters) and the right one is kept.
 */
async function audioPass(absPath: string, waveform: string): Promise<Pick<Analysis, 'loudness' | 'silences'>> {
  const thresholds: number[] = [];
  for (let n = NOISE_MAX; n >= NOISE_MIN; n--) thresholds.push(n);
  // silencedetect straight after the decoder, as with -af: the frames it sees are the same
  const branches = ['[loud]', '[wave]', ...thresholds.map((n) => `[sil${-n}]`)];
  const graph = [
    `[0:a:0]asplit=${branches.length}${branches.join('')}`,
    '[loud]ebur128=peak=true:framelog=quiet,anullsink',
    '[wave]aresample=8000,aformat=sample_fmts=s16:channel_layouts=mono[wavea]',
    // ametadata prints each start and end under its own name; silencedetect's log lines do not say which filter wrote them
    ...thresholds.map((n) => `[sil${-n}]silencedetect=noise=${n}dB:d=0.25,ametadata@sil${-n}=mode=print,anullsink`),
  ];
  const events = new Map<number, { key: 'start' | 'end'; value: number }[]>();
  let summary = '';
  let inSummary = false;
  const r = await ffmpegLines(['-nostats', '-y', '-i', absPath, '-filter_complex', graph.join(';'), '-map', '[wavea]', '-f', 's16le', 'pipe:1'], (line) => {
    const sil = /^\[ametadata@sil(\d+) @ [^\]]+\] lavfi\.silence_(start|end)=(-?[\d.]+)/.exec(line);
    if (sil) {
      const list = events.get(-Number(sil[1])) ?? [];
      list.push({ key: sil[2] as 'start' | 'end', value: Number(sil[3]) });
      events.set(-Number(sil[1]), list);
    }
    if (/\] Summary:/.test(line)) { inSummary = true; summary = ''; }
    if (inSummary) summary += `${line}\n`;
  });
  const loudness = parseLoudness(summary);
  const silences: { start: number; end: number }[] = [];
  let start: number | undefined;
  for (const e of events.get(noiseFor(loudness?.integrated ?? -23)) ?? []) {
    if (e.key === 'start') start = Math.max(0, e.value);
    else if (start !== undefined) {
      silences.push({ start: round3(start), end: round3(e.value) });
      start = undefined;
    }
  }
  // a silence still running at the end lasts until the last decoded sample
  if (start !== undefined) silences.push({ start: round3(start), end: round3(r.stdout.length / 2 / 8000) });
  await mkdir(dirname(waveform), { recursive: true });
  await writeFile(waveform, JSON.stringify({ perSecond: 100, peaks: peaksOf(r.stdout, 8000, 100) }));
  return { loudness, silences };
}

/**
 * Full analysis for one media asset: one decode of the video (proxy, scenes, filmstrip) and one of the
 * audio (loudness, silences, waveform), side by side. The filters and their settings are those of the
 * separate passes above, so the results match. Writes the cache files and returns the Analysis record
 * (without faces).
 */
export async function analyzeMedia(asset: MediaAsset, absPath: string, paths: CachePaths): Promise<Analysis> {
  const analysis: Analysis = { format: 'lynkmotion.analysis', version: 1, mediaId: asset.id, probe: asset.probe, silences: [], scenes: [] };
  const jobs: Promise<unknown>[] = [];
  if (asset.probe.hasAudio && asset.kind !== 'image') jobs.push(audioPass(absPath, paths.waveform).then((a) => Object.assign(analysis, a)));
  if (asset.kind === 'video') jobs.push(videoPass(asset, absPath, paths).then((s) => { analysis.scenes = s; }));
  await Promise.all(jobs);
  return analysis;
}

function round3(n: number) {
  return Math.round(n * 1000) / 1000;
}
