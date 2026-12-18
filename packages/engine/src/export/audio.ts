import { audioEnvelopes, type AudioData, type Breakpoints, type Envelope, type Project } from '@lynkmotion/core';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { ffmpeg, ffmpegWithGraphFile } from '../ffmpeg.ts';
import type { ProjectStore } from '../store.ts';

interface AudibleClip { file: string; inPoint: number; srcDur: number; start: number; timelineStart: number; envelope?: Envelope; duration: number; speed: number; volume: number; fadeIn: number; fadeOut: number }

export function audibleClips(project: Project, store: Pick<ProjectStore, 'mediaPath' | 'paths'>, range: { start: number; end: number }, envelopes: Map<string, Envelope> = new Map(), warnings: string[] = []): AudibleClip[] {
  const out: AudibleClip[] = [];
  const warned = new Set<string>();
  for (const track of project.tracks) {
    if (track.muted) continue;
    for (const c of track.clips) {
      if (c.type !== 'video' && c.type !== 'audio') continue;
      if (c.muted || c.volume <= 0) continue;
      const m = project.media.find((x) => x.id === c.mediaId);
      if (!m || !m.probe.hasAudio) continue;
      const s = Math.max(c.start, range.start);
      const e = Math.min(c.start + c.duration, range.end);
      if (e - s <= 1e-3) continue;
      // "Ruis weg": the cleaned file when it is there; else the original, and the export says so
      let file = store.mediaPath(m);
      if (c.denoise) {
        const cleaned = store.paths.denoised(m.id);
        if (existsSync(cleaned)) file = cleaned;
        else if (!warned.has(m.id)) {
          warned.add(m.id);
          warnings.push(`Noise removal was not ready for ${m.name ?? m.id}: its original audio was used.`);
        }
      }
      out.push({
        file, inPoint: c.in + (s - c.start) * c.speed, srcDur: (e - s) * c.speed, start: s - range.start, timelineStart: s, envelope: envelopes.get(c.id), duration: e - s,
        speed: c.speed, volume: c.volume, fadeIn: s === c.start ? c.fadeIn : 0, fadeOut: e === c.start + c.duration ? c.fadeOut : 0,
      });
    }
  }
  return out;
}

/** Breakpoints per volume filter: keeps each expression short. */
const BREAKPOINTS_PER_FILTER = 200;

/** Samples per audio frame under an envelope: the gain steps once per frame. */
const ENVELOPE_FRAME = 480;

/**
 * `terms` summed as a balanced tree, `(a+b)+(c+d)`. FFmpeg's expression parser (libavutil/eval.c) has two
 * limits. Every version refuses 100 or more nested brackets and function arguments, as the whole expression
 * takes one of its 100 levels (its stack guard). FFmpeg 9.1 also refuses a parse tree deeper than 100
 * levels (MAX_DEPTH), where each operator and function call adds a level and `a+b+c` chains to the left;
 * a flat sum of 100 terms would be too deep. The tree adds about log2(terms) to both: a filter of 200
 * breakpoints is 15 levels deep, with 12 nested brackets.
 */
function balancedSum(terms: string[]): string {
  if (terms.length === 1) return terms[0];
  const half = Math.ceil(terms.length / 2);
  const side = (xs: string[]) => (xs.length === 1 ? xs[0] : `(${balancedSum(xs)})`);
  return `${side(terms.slice(0, half))}+${side(terms.slice(half))}`;
}

/**
 * FFmpeg volume filter(s) for a clip's envelope, in the clip's own time: `t` = 0 is timeline time
 * `clipStart` (the clip's start, or the start of its part inside the export range). The gain is
 * 10^((staticDb + duck dB)/20), piecewise linear in dB like the preview. Long envelopes are cut into
 * windows of 200 breakpoints, each its own filter enabled only inside its time span, after a filter that cuts
 * the audio into short frames; '' when there is no gain.
 */
export function volumeExpr(staticDb: number, bp: Breakpoints, clipStart: number): string {
  const n = (x: number) => Number(x.toFixed(6)).toString();
  const filters: string[] = [];
  if (Math.abs(staticDb) > 1e-6) filters.push(`volume=${n(staticDb)}dB`);
  // equal times would divide by zero; the later point wins, as in dbAt
  const pts = bp.map((p) => ({ t: p.t - clipStart, db: p.db })).filter((p, i, a) => i === a.length - 1 || a[i + 1].t - p.t > 1e-9);
  if (pts.length && pts.some((p) => Math.abs(p.db) > 1e-6)) {
    const windows: typeof pts[] = [];
    for (let i = 0; i < pts.length - 1; i += BREAKPOINTS_PER_FILTER - 1) windows.push(pts.slice(i, i + BREAKPOINTS_PER_FILTER));
    if (!windows.length) windows.push(pts);
    // The gain is computed once per audio frame, at its start. Decoders hand out frames of their own size
    // (FFmpeg 9.1 reads WAV in 4096 samples, 85 ms; 6.1 in 1024), which made the gain lag a ramp by up to a
    // frame. Cut to frames of 10 ms at 48 kHz first, so it follows the ramp as the preview does.
    filters.push(`asetnsamples=n=${ENVELOPE_FRAME}:p=0`);
    windows.forEach((w, k) => {
      // dB at t as a sum of one term per segment (each is 0 outside its [a,b)), plus the end values
      // before the first and after the last point. A sum, not nested ifs, and balanced: see balancedSum.
      const terms: string[] = [];
      if (k === 0) terms.push(`lt(t,${n(w[0].t)})*${n(w[0].db)}`);
      for (let i = 0; i < w.length - 1; i++) {
        const a = w[i], b = w[i + 1];
        terms.push(`gte(t,${n(a.t)})*lt(t,${n(b.t)})*(${n(a.db)}+${n(b.db - a.db)}*(t-${n(a.t)})/${n(b.t - a.t)})`);
      }
      if (k === windows.length - 1) terms.push(`gte(t,${n(w[w.length - 1].t)})*${n(w[w.length - 1].db)}`);
      const expr = balancedSum(terms);
      const from = k === 0 ? '' : `gte(t,${n(w[0].t)})`;
      const to = k === windows.length - 1 ? '' : `lt(t,${n(w[w.length - 1].t)})`;
      const enable = from && to ? `${from}*${to}` : from || to;
      filters.push(`volume='pow(10,(${expr})/20)':eval=frame${enable ? `:enable='${enable}'` : ''}`);
    });
  }
  return filters.join(',');
}

function atempoChain(speed: number): string[] {
  const out: string[] = [];
  let s = speed;
  while (s > 2) { out.push('atempo=2'); s /= 2; }
  while (s < 0.5) { out.push('atempo=0.5'); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-3) out.push(`atempo=${s.toFixed(5)}`);
  return out;
}

/** Mix every audible clip to a 48 kHz stereo WAV of exactly `duration` seconds. Returns false when silent. */
export async function mixAudio(project: Project, store: Pick<ProjectStore, 'mediaPath' | 'paths'>, range: { start: number; end: number }, out: string, data: AudioData = { transcripts: {}, analysis: {} }, warnings: string[] = []): Promise<boolean> {
  const clips = audibleClips(project, store, range, audioEnvelopes(project, data), warnings);
  if (!clips.length) return false;
  const duration = range.end - range.start;
  const args: string[] = ['-y'];
  const chains: string[] = [];
  clips.forEach((c, i) => {
    args.push('-ss', c.inPoint.toFixed(6), '-t', (c.srcDur + 0.05).toFixed(6), '-i', c.file);
    const f: string[] = [`aformat=sample_rates=48000:channel_layouts=stereo`, ...atempoChain(c.speed), `atrim=0:${c.duration.toFixed(6)}`, 'asetpts=PTS-STARTPTS'];
    if (c.volume !== 1) f.push(`volume=${c.volume}`);
    // the same envelope the preview applies; t is local to the segment, so pass its timeline start
    const env = c.envelope ? volumeExpr(c.envelope.staticDb, c.envelope.duck, c.timelineStart) : '';
    if (env) f.push(env);
    const fi = Math.max(0.01, c.fadeIn);
    const fo = Math.max(0.01, c.fadeOut);
    f.push(`afade=t=in:st=0:d=${fi.toFixed(4)}`, `afade=t=out:st=${Math.max(0, c.duration - fo).toFixed(4)}:d=${fo.toFixed(4)}`);
    const delay = Math.round(c.start * 1000);
    if (delay > 0) f.push(`adelay=${delay}:all=1`);
    chains.push(`[${i}:a]${f.join(',')}[a${i}]`);
  });
  const mix = `${clips.map((_, i) => `[a${i}]`).join('')}amix=inputs=${clips.length}:normalize=0:dropout_transition=0,apad=whole_dur=${duration.toFixed(6)},atrim=0:${duration.toFixed(6)}[out]`;
  // the graph goes in a file next to `out`: with many clips or duck points it outgrows a command line
  const graph = `${out}.graph.txt`;
  await writeFile(graph, [...chains, mix].join(';\n'));
  try {
    await ffmpegWithGraphFile(args, graph, ['-map', '[out]', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', out]);
  } finally {
    await rm(graph, { force: true });
  }
  return true;
}

export interface LoudnessMeasurement { input_i: string; input_tp: string; input_lra: string; input_thresh: string; target_offset: string }

export async function measureForLoudnorm(file: string, target: number): Promise<LoudnessMeasurement | null> {
  const r = await ffmpeg(['-i', file, '-af', `loudnorm=I=${target}:TP=-1:LRA=11:print_format=json`, '-f', 'null', '-']);
  const json = r.stderr.slice(r.stderr.lastIndexOf('{'), r.stderr.lastIndexOf('}') + 1);
  try {
    const m = JSON.parse(json) as LoudnessMeasurement;
    if (!Number.isFinite(Number(m.input_i)) || Number(m.input_i) < -70) return null;
    return m;
  } catch {
    return null;
  }
}

export function loudnormFilter(m: LoudnessMeasurement, target: number): string {
  return `loudnorm=I=${target}:TP=-1:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true:print_format=none,aresample=48000`;
}
