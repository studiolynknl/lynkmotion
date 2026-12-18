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

/** Who stopped a silence from being cut, and why. */
export interface SilenceBlocker { clipId: string; mediaId: string; reason: 'not analysed yet' | 'has sound there' }
/** What removeSilences could not do as asked, for a front end to say in its own words (the warnings say it for agents). */
export interface SilenceReport {
  /** How many stretches were cut (0: nothing was found, or everything was blocked). */
  cut: number;
  blocked: SilenceBlocker[];
  /** Audio clips without transcript words that were cut: music never votes, so a voice-over not transcribed yet is cut like music. */
  music: { clipId: string; mediaId: string }[];
}
export interface SilenceScan {
  ranges: SilentRange[];
  /**
   * Clips whose sound, or unknown sound, removed part of another voter's silence of at least minDuration.
   * A clip with transcript words that is analysed is speech: where it blocks, someone talks, so it is not listed.
   */
  blocked: SilenceBlocker[];
  /** How many audible clips counted as possible speech. */
  voters: number;
}
type SilenceInput = { analysis: Record<string, SilenceData | undefined>; transcripts: Record<string, Transcript> };

/**
 * Music never decides where a cut goes ("muziek telt nooit mee"): an audio-only clip whose media has no
 * transcript words, or any clip that ducks under speech.
 */
export function isMusicClip(c: MediaClip, transcripts: Record<string, Transcript>): boolean {
  return typeof c.duckUnderSpeech === 'number' || (c.type === 'audio' && !transcripts[c.mediaId]?.words.length);
}

function overlapLength(a: Region[], b: Region[]): number {
  let n = 0;
  for (const x of a) for (const y of b) n += Math.max(0, Math.min(x.end, y.end) - Math.max(x.start, y.start));
  return n;
}

/**
 * Where nobody talks ("niemand praat"). Voters are audible clips (unmuted clip on an unmuted track,
 * volume above 0, media with sound) that are not music; clips on locked tracks vote too, so locked
 * dialogue is never cut under unlocked b-roll. A range is silent only where every voter covering it is
 * analysed and silent there: a voter without analysis may be talking, and a range no voter covers has no
 * speech evidence, so neither is cut. `mediaIds` limits the ranges to silences of those media.
 * Ranges shorter than `minDuration` are dropped.
 */
export function scanSilences(project: Project, data: SilenceInput, opts: { minDuration?: number; mediaIds?: string[] } = {}): SilenceScan {
  const candidates: Region[] = [];
  const sounds: { clip: MediaClip; regions: Region[]; reason?: SilenceBlocker['reason'] }[] = [];
  const edges: number[] = [];
  let voters = 0;
  for (const c of audibleClips(project)) {
    if (isMusicClip(c, data.transcripts)) continue;
    const a = data.analysis[c.mediaId];
    const media = project.media.find((m) => m.id === c.mediaId);
    if (media?.probe.hasAudio === false || a?.probe?.hasAudio === false) continue;
    voters++;
    const span = { start: c.start, end: clipEnd(c) };
    if (!a) {
      sounds.push({ clip: c, regions: [span], reason: 'not analysed yet' });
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
    const speech = !!data.transcripts[c.mediaId]?.words.length;
    sounds.push({ clip: c, regions: subtractRegions([span], own), reason: speech ? undefined : 'has sound there' });
    if (!opts.mediaIds || opts.mediaIds.includes(c.mediaId)) candidates.push(...own);
  }
  const min = opts.minDuration ?? 0;
  const long = (r: Region) => r.end - r.start >= min - TINY;
  const bordersSound = (t: number) => edges.some((e) => Math.abs(e - t) <= TINY);
  const silent = mergeRegions(candidates);
  const ranges = subtractRegions(silent, mergeRegions(sounds.flatMap((s) => s.regions)))
    .filter(long)
    .map((r) => ({ ...r, padStart: bordersSound(r.start), padEnd: bordersSound(r.end) }));
  const wanted = silent.filter(long);
  const blocked = sounds.flatMap((s) => (s.reason && overlapLength(wanted, s.regions) > TINY
    ? [{ clipId: s.clip.id, mediaId: s.clip.mediaId, reason: s.reason }] : []));
  return { ranges, blocked, voters };
}

/** Silent ranges (see scanSilences) for the context: rounded to milliseconds, no padding. */
export function timelineSilences(project: Project, data: SilenceInput, minDuration = 0.4): { start: number; end: number }[] {
  return scanSilences(project, data, { minDuration }).ranges.map((r) => ({ start: round3(r.start), end: round3(r.end) }));
}

function round3(n: number) {
  return Math.round(n * 1000) / 1000;
}
