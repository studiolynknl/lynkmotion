import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Analysis, MediaAsset } from '@lynkmotion/core';
import { detectBeats } from './beats.ts';
import { ffmpeg } from './ffmpeg.ts';

export async function measureLoudness(file: string, signal?: AbortSignal): Promise<Analysis['loudness'] | undefined> {
  const r = await ffmpeg(['-i', file, '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { signal });
  return parseLoudness(r.stderr);
}

export async function detectSilences(file: string, noiseDb: number, minDur = 0.25, duration = Infinity, signal?: AbortSignal) {
  const r = await ffmpeg(['-i', file, '-vn', '-af', `silencedetect=noise=${noiseDb}dB:d=${minDur}`, '-f', 'null', '-'], { signal });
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

export async function detectScenes(file: string, threshold = 0.35, signal?: AbortSignal): Promise<number[]> {
  const r = await ffmpeg(['-i', file, '-an', '-vf', `scale=320:-2,select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-'], { signal });
  const out: number[] = [];
  for (const m of r.stderr.matchAll(/pts_time:([\d.]+)/g)) out.push(round3(Number(m[1])));
  return out;
}

/**
 * The beats of a music file on their own: for analyses made before beat detection. The same decode
 * (8 kHz mono) and detector as the analysis.
 */
export async function beatsOf(file: string, signal?: AbortSignal): Promise<Pick<Analysis, 'beats' | 'bpm'>> {
  const r = await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { signal });
  return beatsOfPcm(r.stdout);
}

/** Beats of 8 kHz mono PCM. No clear pulse gives `beats: []`, so the step is known to have run. */
function beatsOfPcm(pcm: Buffer): Pick<Analysis, 'beats' | 'bpm'> {
  const found = detectBeats(new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2)), 8000);
  return found ? { beats: found.beats, bpm: found.bpm } : { beats: [] };
}

/** Peaks (0–255) at 100 per second, mono. */
export async function waveformPeaks(file: string, perSecond = 100): Promise<number[]> {
  const sampleRate = 8000;
  const r = await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-']);
  return peaksOf(r.stdout, sampleRate, perSecond);
}

/**
 * The proxy's sound uses the fast AAC coder: FFmpeg 9.1's default coder can stall forever on some
 * audio, and the guard the export and noise removal have (ffmpegAac) cannot see it in the video pass,
 * whose filmstrip output starts only at the end of the video, so FFmpeg reports no progress before
 * then. The fast coder did not stall on any audio that stalled the others, and the proxy only plays in
 * the studio's preview: the export reads the original media.
 */
const PROXY_AAC = ['-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '128k'];

export async function makeProxy(file: string, out: string) {
  await mkdir(dirname(out), { recursive: true });
  await ffmpeg(['-y', '-i', file, '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', 'scale=w=960:h=960:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0',
    ...PROXY_AAC, '-ar', '48000', '-movflags', '+faststart', out]);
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
function ffmpegLines(args: string[], onLine: (line: string) => void, signal?: AbortSignal) {
  let rest = '';
  return ffmpeg(args, {
    signal,
    onStderr: (chunk) => {
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop() ?? '';
      for (const l of lines) onLine(l);
    },
  }).finally(() => { if (rest) onLine(rest); });
}

/** A log context, `[name @ 0x…]`: the filter instance that wrote what follows it. */
const CONTEXT = /\[([^\]\s]+) @ (?:0x)?[0-9a-fA-F]+\]/g;

/**
 * Every match of `re` in a log line, with the filter context printed last before it in that line
 * (undefined when there is none). Not anchored: a level or a time before or after the context, or a
 * second record glued to the line by another thread, does not hide a match.
 */
function matchesWithContext(line: string, re: RegExp): { context?: string; m: RegExpMatchArray }[] {
  const contexts = [...line.matchAll(CONTEXT)].map((c) => ({ at: c.index!, name: c[1] }));
  return [...line.matchAll(re)].map((m) => ({ context: contexts.filter((c) => c.at < m.index!).at(-1)?.name, m }));
}

/**
 * Scene changes from the video pass's log. The scene filter also keeps the first frame (`n: 0`), a
 * heartbeat: without it the log could not be read, and the caller falls back to a separate pass.
 */
export function parseSceneLog(lines: Iterable<string>): { heartbeat: boolean; scenes: number[] } {
  const scenes: number[] = [];
  let heartbeat = false;
  for (const line of lines) {
    for (const { context, m } of matchesWithContext(line, /\bn:\s*(\d+)\s+pts:\s*-?\d+\s+pts_time:\s*(-?[\d.]+)/g)) {
      // the only filter in that pass that prints frames this way; when a context is there it must be it
      if (context !== undefined && !/showinfo|scenes/.test(context)) continue;
      if (Number(m[1]) === 0) heartbeat = true;
      else scenes.push(round3(Number(m[2])));
    }
  }
  return { heartbeat, scenes };
}

export type SilenceEvents = Map<number | 'canary', { key: 'start' | 'end'; value: number }[]>;

/**
 * Silence starts and ends from the audio pass's log, per threshold. `names` maps a filter context to
 * its threshold: the instance name (`ametadata@sil43`), and FFmpeg's default name for the same
 * filter (`Parsed_ametadata_12`) in case a build prints that instead. Lines it cannot place are ignored.
 */
export function parseSilenceLog(lines: Iterable<string>, names: Map<string, number | 'canary'>): SilenceEvents {
  const events: SilenceEvents = new Map();
  for (const line of lines) {
    for (const { context, m } of matchesWithContext(line, /lavfi\.silence_(start|end)=(-?[\d.]+)/g)) {
      const at = context === undefined ? undefined : names.get(context) ?? names.get(context.replace(/^[^@]*@/, ''));
      if (at === undefined) continue;
      const list = events.get(at) ?? [];
      list.push({ key: m[1] as 'start' | 'end', value: Number(m[2]) });
      events.set(at, list);
    }
  }
  return events;
}

/** A filter graph built from chains of filters, with each filter's FFmpeg default name (`Parsed_<filter>_<index>`). */
function graphOf(chains: { in?: string; filters: string[]; out?: string }[]) {
  const defaults = new Map<string, string>();
  let index = 0;
  const text = chains.map((c) => {
    for (const f of c.filters) {
      const name = /^[\w]+(?:@[\w]+)?/.exec(f)![0];
      defaults.set(name, `Parsed_${name.split('@')[0]}_${index++}`);
    }
    return `${c.in ?? ''}${c.filters.join(',')}${c.out ?? ''}`;
  }).join(';');
  return { text, defaults };
}

type CachePaths = { proxy: string; waveform: string; filmstrip: string; filmstripMeta: string };

/** One decode of the video, split into the proxy (with the sound), scene detection and the filmstrip. */
async function videoPass(asset: MediaAsset, absPath: string, paths: CachePaths, signal?: AbortSignal): Promise<number[]> {
  await mkdir(dirname(paths.proxy), { recursive: true });
  await mkdir(dirname(paths.filmstrip), { recursive: true });
  const count = Math.max(1, Math.min(120, Math.ceil(asset.probe.duration)));
  const interval = asset.probe.duration / count;
  const tileHeight = 96;
  const graph = [
    '[0:v:0]split=3[pv][sv][fv]',
    '[pv]scale=w=960:h=960:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[proxyv]',
    // the scene filter of detectScenes, which also keeps the first frame as a heartbeat (scene scores are
    // computed on every frame, so the scenes found are the same); named, so its lines can be told apart
    "[sv]scale=320:-2,select='eq(n,0)+gt(scene,0.35)',showinfo@scenes,nullsink",
    `[fv]fps=1/${interval.toFixed(4)},scale=-2:${tileHeight},tile=${count}x1[stripv]`,
  ];
  const log: string[] = [];
  await ffmpegLines(['-nostats', '-y', '-i', absPath, '-filter_complex', graph.join(';'),
    '-map', '[proxyv]', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0',
    ...PROXY_AAC, '-ar', '48000', '-movflags', '+faststart', paths.proxy,
    '-map', '[stripv]', '-frames:v', '1', '-q:v', '5', paths.filmstrip,
  ], (line) => { if (line.includes('pts_time:')) log.push(line); }, signal);
  let { heartbeat, scenes } = parseSceneLog(log);
  if (!heartbeat) {
    console.warn(`[lynk] ${asset.name}: scene detection gave no readable output in the combined pass; running it separately`);
    scenes = await detectScenes(absPath, 0.35, signal);
  }
  const { probe } = await import('./probe.ts');
  const p = await probe(paths.filmstrip);
  const meta: FilmstripMeta = { interval, count, tileWidth: Math.round((p.width ?? count) / count), tileHeight };
  await writeFile(paths.filmstripMeta, JSON.stringify(meta));
  return scenes;
}

/**
 * One decode of the audio, split into loudness, silences and the waveform, and for music (audio
 * media) the beats, from the waveform's PCM. The silence threshold follows the loudness, which is only
 * known at the end, so silences are detected at every threshold it can be (26 cheap filters) and the
 * right one is kept. A canary branch (the same detector on the audio turned down to nothing) always
 * finds a silence: without it the log could not be read, and the caller falls back to the separate
 * pass. The same goes for a missing loudness summary.
 */
async function audioPass(asset: MediaAsset, absPath: string, waveform: string, signal?: AbortSignal): Promise<Pick<Analysis, 'loudness' | 'silences' | 'beats' | 'bpm'>> {
  const { text, names } = audioGraph();
  const log: string[] = [];
  let summary = '';
  const r = await ffmpegLines(['-nostats', '-y', '-i', absPath, '-filter_complex', text, '-map', '[wavea]', '-f', 's16le', 'pipe:1'], (line) => {
    if (line.includes('lavfi.silence_')) log.push(line);
    // ebur128's summary is its last output: everything from "Summary:" on
    if (line.includes('Summary:')) summary = '';
    if (summary || line.includes('Summary:')) summary += `${line}\n`;
  }, signal);
  let loudness = parseLoudness(summary);
  if (!summary) {
    console.warn(`[lynk] ${asset.name}: loudness gave no readable summary in the combined pass; measuring it separately`);
    loudness = await measureLoudness(absPath, signal);
  }
  const noise = noiseFor(loudness?.integrated ?? -23);
  const events = parseSilenceLog(log, names);
  let silences: { start: number; end: number }[] = [];
  if (!events.has('canary')) {
    console.warn(`[lynk] ${asset.name}: silence detection gave no readable output in the combined pass; running it separately`);
    silences = await detectSilences(absPath, noise, 0.25, asset.probe.duration, signal);
  } else {
    let start: number | undefined;
    for (const e of events.get(noise) ?? []) {
      if (e.key === 'start') start = Math.max(0, e.value);
      else if (start !== undefined) {
        silences.push({ start: round3(start), end: round3(e.value) });
        start = undefined;
      }
    }
    // a silence still running at the end lasts until the last decoded sample
    if (start !== undefined) silences.push({ start: round3(start), end: round3(r.stdout.length / 2 / 8000) });
  }
  await mkdir(dirname(waveform), { recursive: true });
  await writeFile(waveform, JSON.stringify({ perSecond: 100, peaks: peaksOf(r.stdout, 8000, 100) }));
  return { loudness, silences, ...(asset.kind === 'audio' ? beatsOfPcm(r.stdout) : {}) };
}

/** The audio pass's filter graph (input [0:a:0], output [wavea]), and the log contexts that name each threshold. */
export function audioGraph(): { text: string; names: Map<string, number | 'canary'> } {
  const thresholds: number[] = [];
  for (let n = NOISE_MAX; n >= NOISE_MIN; n--) thresholds.push(n);
  // silencedetect straight after the decoder, as with -af: the frames it sees are the same
  const branches = ['[loud]', '[wave]', '[canary]', ...thresholds.map((n) => `[sil${-n}]`)];
  const { text, defaults } = graphOf([
    { in: '[0:a:0]', filters: [`asplit=${branches.length}`], out: branches.join('') },
    { in: '[loud]', filters: ['ebur128=peak=true:framelog=quiet', 'anullsink'] },
    { in: '[wave]', filters: ['aresample=8000', 'aformat=sample_fmts=s16:channel_layouts=mono'], out: '[wavea]' },
    // ametadata prints each start and end under its own name; silencedetect's log lines do not say which filter wrote them
    { in: '[canary]', filters: ['volume=0', 'silencedetect=noise=-50dB:d=0.25', 'ametadata@silcanary=mode=print', 'anullsink'] },
    ...thresholds.map((n) => ({ in: `[sil${-n}]`, filters: [`silencedetect=noise=${n}dB:d=0.25`, `ametadata@sil${-n}=mode=print`, 'anullsink'] })),
  ]);
  const names = new Map<string, number | 'canary'>();
  for (const [name, at] of [['ametadata@silcanary', 'canary'] as const, ...thresholds.map((n) => [`ametadata@sil${-n}`, n] as const)]) {
    names.set(name, at);
    names.set(name.split('@')[1], at);
    names.set(defaults.get(name)!, at);
  }
  return { text, names };
}

/**
 * Full analysis for one media asset: one decode of the video (proxy, scenes, filmstrip) and one of the
 * audio (loudness, silences, waveform; beats for audio media), side by side. The filters and their
 * settings are those of the separate passes above, so the results match. Writes the cache files and
 * returns the Analysis record (without faces). `signal` stops it: its FFmpeg processes are killed, and it rejects once they have exited.
 */
export async function analyzeMedia(asset: MediaAsset, absPath: string, paths: CachePaths, signal?: AbortSignal): Promise<Analysis> {
  const analysis: Analysis = { format: 'lynkmotion.analysis', version: 1, mediaId: asset.id, probe: asset.probe, silences: [], scenes: [] };
  const jobs: Promise<unknown>[] = [];
  if (asset.probe.hasAudio && asset.kind !== 'image') jobs.push(audioPass(asset, absPath, paths.waveform, signal).then((a) => Object.assign(analysis, a)));
  if (asset.kind === 'video') jobs.push(videoPass(asset, absPath, paths, signal).then((s) => { analysis.scenes = s; }));
  // both passes end before this does (one failing must not leave the other running behind it)
  const ended = await Promise.allSettled(jobs);
  const failed = ended.find((r) => r.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return analysis;
}

function round3(n: number) {
  return Math.round(n * 1000) / 1000;
}
