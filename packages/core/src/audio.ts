/**
 * Audio gain model shared by preview (Web Audio) and export (FFmpeg): fades, volume, "even
 * loudness" (a static dB offset) and "duck under speech" (dB breakpoints on timeline time).
 * Pure functions; the callers apply the result.
 */
import { clipEnd } from './project.ts';
import { timelineWords } from './transcript.ts';
import type { Analysis, AudioClip, Project, Transcript, VideoClip } from './types.ts';

export const LOUDNESS_TARGET = -14;
export const DUCK_DEFAULT_DB = -12;
export const DUCK_ATTACK = 0.15;
export const DUCK_RELEASE = 0.4;
/** Speech separated by less than this many seconds counts as one region. */
export const SPEECH_GAP = 0.4;

export type Breakpoints = { t: number; db: number }[];
export interface AudioData { transcripts: Record<string, Transcript>; analysis: Record<string, Analysis> }
export interface Envelope { staticDb: number; duck: Breakpoints }
type Region = { start: number; end: number };
type MediaClip = VideoClip | AudioClip;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** dB offset that brings a measured integrated loudness to the target; 0 when unknown. */
export function normalizeGainDb(integrated: number | undefined): number {
  if (integrated === undefined || !Number.isFinite(integrated)) return 0;
  return clamp(LOUDNESS_TARGET - integrated, -12, 12);
}

/** Not muted (clip or track) and volume above zero. */
function audibleClips(project: Project): MediaClip[] {
  const out: MediaClip[] = [];
  for (const track of project.tracks) {
    if (track.muted) continue;
    for (const c of track.clips) {
      if ((c.type === 'video' || c.type === 'audio') && !c.muted && c.volume > 0) out.push(c);
    }
  }
  return out;
}

/** Where other audible clips are speaking, as merged timeline ranges. */
export function speechRegions(project: Project, data: AudioData, exceptClipId: string): Region[] {
  const clips = audibleClips(project).filter((c) => c.id !== exceptClipId);
  const ids = new Set(clips.map((c) => c.id));
  const spans: Region[] = timelineWords(project, data.transcripts)
    .filter((w) => ids.has(w.clipId))
    .map((w) => ({ start: w.start, end: w.end }));
  // Video with no transcript: fall back to its non-silent ranges, if it was analysed.
  for (const c of clips) {
    if (c.type !== 'video' || data.transcripts[c.mediaId]) continue;
    const a = data.analysis[c.mediaId];
    if (!a || a.probe.hasAudio === false) continue;
    const srcEnd = c.in + c.duration * c.speed;
    let cursor = c.in;
    const push = (s0: number, s1: number) => {
      if (s1 - s0 <= 0) return;
      spans.push({ start: c.start + (s0 - c.in) / c.speed, end: Math.min(clipEnd(c), c.start + (s1 - c.in) / c.speed) });
    };
    for (const s of [...a.silences].sort((x, y) => x.start - y.start)) {
      if (s.end <= cursor) continue;
      if (s.start >= srcEnd) break;
      push(cursor, Math.min(s.start, srcEnd));
      cursor = Math.max(cursor, s.end);
    }
    if (cursor < srcEnd) push(cursor, srcEnd);
  }
  spans.sort((a, b) => a.start - b.start);
  const merged: Region[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start - last.end < SPEECH_GAP) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  return merged;
}

/** The dB curve of one region: down over the attack, held, back up over the release. */
function regionDb(r: Region, db: number, t: number): number {
  if (t <= r.start - DUCK_ATTACK || t >= r.end + DUCK_RELEASE) return 0;
  if (t < r.start) return db * ((t - (r.start - DUCK_ATTACK)) / DUCK_ATTACK);
  if (t <= r.end) return db;
  return db * (1 - (t - r.end) / DUCK_RELEASE);
}

/** Breakpoints (timeline time, ascending) that duck by `db` under the regions touching `range`. */
export function duckBreakpoints(regions: Region[], db: number, range: Region): Breakpoints {
  const near = regions.filter((r) => r.end + DUCK_RELEASE > range.start && r.start - DUCK_ATTACK < range.end);
  const times = new Set<number>();
  for (const r of near) for (const t of [r.start - DUCK_ATTACK, r.start, r.end, r.end + DUCK_RELEASE]) times.add(t);
  // Overlapping ramps: the lower value wins at every knot.
  return [...times].sort((a, b) => a - b).map((t) => ({ t, db: Math.min(0, ...near.map((r) => regionDb(r, db, t))) }));
}

/** Interpolated dB at t; 0 with no points, the end values outside them. */
export function dbAt(bp: Breakpoints, t: number): number {
  if (!bp.length) return 0;
  if (t <= bp[0].t) return bp[0].db;
  const last = bp[bp.length - 1];
  if (t >= last.t) return last.db;
  for (let i = 1; i < bp.length; i++) {
    if (t <= bp[i].t) {
      const a = bp[i - 1], b = bp[i];
      return b.t === a.t ? b.db : a.db + (b.db - a.db) * ((t - a.t) / (b.t - a.t));
    }
  }
  return 0;
}

/** Envelopes for every video/audio clip that asked for even loudness or ducking. */
export function audioEnvelopes(project: Project, data: AudioData): Map<string, Envelope> {
  const out = new Map<string, Envelope>();
  for (const track of project.tracks) {
    for (const c of track.clips) {
      if (c.type !== 'video' && c.type !== 'audio') continue;
      const duckDb = typeof c.duckUnderSpeech === 'number' ? c.duckUnderSpeech : undefined;
      if (!c.normalize && duckDb === undefined) continue;
      const staticDb = c.normalize ? normalizeGainDb(data.analysis[c.mediaId]?.loudness?.integrated) : 0;
      const duck = duckDb === undefined || duckDb === 0 ? []
        : duckBreakpoints(speechRegions(project, data, c.id), duckDb, { start: c.start, end: clipEnd(c) });
      out.set(c.id, { staticDb, duck });
    }
  }
  return out;
}

/** Linear gain at timeline time t: volume × fades × envelope. Never negative, no upper cap. */
export function clipGain(clip: MediaClip, env: Envelope | undefined, t: number): number {
  const local = t - clip.start;
  let g = clip.volume;
  if (clip.fadeIn > 0 && local < clip.fadeIn) g *= Math.max(0, local / clip.fadeIn);
  const left = clip.duration - local;
  if (clip.fadeOut > 0 && left < clip.fadeOut) g *= Math.max(0, left / clip.fadeOut);
  if (env) g *= 10 ** ((env.staticDb + dbAt(env.duck, t)) / 20);
  return Math.max(0, g);
}

/** A stretch of the timeline where nobody talks. `padStart`/`padEnd`: that edge borders sound inside a clip. */
export interface SilentRange { start: number; end: number; padStart: boolean; padEnd: boolean }
type SilenceData = { silences: Region[]; probe?: { hasAudio?: boolean } };

const TINY = 1e-6;

function mergeRegions(rs: Region[]): Region[] {
  const out: Region[] = [];
  for (const r of [...rs].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + TINY) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** `from` minus `cut`; both merged and sorted. */
function subtractRegions(from: Region[], cut: Region[]): Region[] {
  const out: Region[] = [];
  for (const r of from) {
    let s = r.start;
    for (const c of cut) {
      if (c.end <= s + TINY || c.start >= r.end - TINY) continue;
      if (c.start > s + TINY) out.push({ start: s, end: c.start });
      s = Math.max(s, c.end);
    }
    if (r.end - s > TINY) out.push({ start: s, end: r.end });
  }
  return out;
}

/**
 * Where nobody talks ("niemand praat"): timeline ranges where every audible clip is silent.
 * Audible: unmuted clip on an unmuted track, volume above 0, media with sound. Locked tracks
 * (kept out of ripple edits, e.g. music locked before cutting) and music that ducks under speech
 * do not count. A clip whose media has no analysis may be talking, so nothing under it is silent.
 * `mediaIds` limits the ranges to silences of those media. Ranges shorter than `minDuration` are dropped.
 */
export function silentRanges(
  project: Project,
  analysis: Record<string, SilenceData | undefined>,
  opts: { minDuration?: number; mediaIds?: string[] } = {},
): SilentRange[] {
  const locked = new Set(project.tracks.filter((t) => t.locked).flatMap((t) => t.clips.map((c) => c.id)));
  const silent: Region[] = [];
  const sound: Region[] = [];
  const edges: number[] = [];
  for (const c of audibleClips(project)) {
    if (locked.has(c.id) || typeof c.duckUnderSpeech === 'number') continue;
    const a = analysis[c.mediaId];
    const media = project.media.find((m) => m.id === c.mediaId);
    if (media?.probe.hasAudio === false || a?.probe?.hasAudio === false) continue;
    const span = { start: c.start, end: clipEnd(c) };
    if (!a) {
      sound.push(span);
      continue;
    }
    const srcEnd = c.in + c.duration * c.speed;
    const own = mergeRegions(a.silences.flatMap((s) => {
      const a0 = Math.max(s.start, c.in);
      const b0 = Math.min(s.end, srcEnd);
      return b0 - a0 > TINY ? [{ start: c.start + (a0 - c.in) / c.speed, end: c.start + (b0 - c.in) / c.speed }] : [];
    }));
    // a silence edge inside the clip borders its sound; edges at the clip's own ends do not
    for (const r of own) for (const e of [r.start, r.end]) if (e > span.start + TINY && e < span.end - TINY) edges.push(e);
    sound.push(...subtractRegions([span], own));
    if (!opts.mediaIds || opts.mediaIds.includes(c.mediaId)) silent.push(...own);
  }
  const min = opts.minDuration ?? 0;
  const bordersSound = (t: number) => edges.some((e) => Math.abs(e - t) <= TINY);
  return subtractRegions(mergeRegions(silent), mergeRegions(sound))
    .filter((r) => r.end - r.start >= min - TINY)
    .map((r) => ({ ...r, padStart: bordersSound(r.start), padEnd: bordersSound(r.end) }));
}

/** Silent ranges (see silentRanges) for the context: rounded to milliseconds, no padding. */
export function timelineSilences(
  project: Project,
  analysis: Record<string, SilenceData | undefined>,
  minDuration = 0.4,
): { start: number; end: number }[] {
  return silentRanges(project, analysis, { minDuration }).map((r) => ({ start: round3(r.start), end: round3(r.end) }));
}

function round3(n: number) {
  return Math.round(n * 1000) / 1000;
}
