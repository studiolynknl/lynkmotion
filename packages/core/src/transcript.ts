import { clipEnd } from './project.ts';
import type { Project, Transcript } from './types.ts';

export interface TimelineWord {
  id: string;
  text: string;
  start: number;
  end: number;
  clipId: string;
  mediaId: string;
  trackId: string;
  speaker?: string;
}

/**
 * Map transcript words (source time) onto the timeline through every audible
 * video/audio clip. A word belongs to a clip when its midpoint lies inside the
 * clip's source range. Words of muted clips/tracks only count where no audible clip has words
 * nearby, so a muted second camera does not double the captions but a muted camera clip that
 * holds the only transcript (sync sound) still captions.
 */
export function timelineWords(
  project: Project,
  transcripts: Record<string, Transcript | undefined>,
  opts: { mediaIds?: string[] } = {},
): TimelineWord[] {
  const audible: TimelineWord[] = [];
  const muted: TimelineWord[] = [];
  const seenAudible = new Set<string>();
  const seenMuted = new Set<string>();
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      if (clip.type !== 'video' && clip.type !== 'audio') continue;
      if (opts.mediaIds && !opts.mediaIds.includes(clip.mediaId)) continue;
      const tr = transcripts[clip.mediaId];
      if (!tr) continue;
      const srcStart = clip.in;
      const srcEnd = clip.in + clip.duration * clip.speed;
      for (const w of tr.words) {
        if (!w.text.trim()) continue;
        const mid = (w.start + w.end) / 2;
        if (mid < srcStart || mid >= srcEnd) continue;
        const start = Math.max(clip.start, clip.start + (w.start - srcStart) / clip.speed);
        const end = Math.min(clipEnd(clip), clip.start + (w.end - srcStart) / clip.speed);
        const key = `${w.id}@${start.toFixed(3)}`;
        const isMuted = clip.muted || track.muted;
        const seen = isMuted ? seenMuted : seenAudible;
        if (seen.has(key)) continue;
        seen.add(key);
        (isMuted ? muted : audible).push({ id: w.id, text: w.text, start, end: Math.max(end, start), clipId: clip.id, mediaId: clip.mediaId, trackId: track.id, speaker: w.speaker });
      }
    }
  }
  // spans where audible speech exists (words joined across short pauses)
  const spans: [number, number][] = [];
  for (const w of [...audible].sort((a, b) => a.start - b.start)) {
    const last = spans[spans.length - 1];
    if (last && w.start <= last[1] + MUTED_JOIN_GAP) last[1] = Math.max(last[1], w.end);
    else spans.push([w.start, w.end]);
  }
  // a muted copy of a word never hides the audible copy of it, whatever the track order
  const fallback = muted.filter((w) => {
    if (seenAudible.has(`${w.id}@${w.start.toFixed(3)}`)) return false;
    const mid = (w.start + w.end) / 2;
    return !spans.some(([a, b]) => mid >= a && mid <= b);
  });
  const out = [...audible, ...fallback];
  out.sort((a, b) => a.start - b.start);
  return out;
}

const MUTED_JOIN_GAP = 1;

/** Group words into sentences (split on . ! ? or gaps > maxGap seconds). */
export function groupSentences<T extends { text: string; start: number; end: number }>(words: T[], maxGap = 1.2): T[][] {
  const groups: T[][] = [];
  let cur: T[] = [];
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && w.start - prev.end > maxGap) {
      groups.push(cur);
      cur = [];
    }
    cur.push(w);
    if (/[.!?…]["')\]]*$/.test(w.text)) {
      groups.push(cur);
      cur = [];
    }
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/** Silences from analysis mapped onto the timeline through media clips (merged, sorted). */
export function timelineSilences(
  project: Project,
  analysis: Record<string, { silences: { start: number; end: number }[] } | undefined>,
  minDuration = 0.4,
): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const track of project.tracks) {
    for (const c of track.clips) {
      if (c.type !== 'video' && c.type !== 'audio') continue;
      const a = analysis[c.mediaId];
      if (!a) continue;
      const srcEnd = c.in + c.duration * c.speed;
      for (const s of a.silences) {
        const a0 = Math.max(s.start, c.in);
        const b0 = Math.min(s.end, srcEnd);
        if (b0 - a0 < minDuration) continue;
        out.push({ start: round3(c.start + (a0 - c.in) / c.speed), end: round3(c.start + (b0 - c.in) / c.speed) });
      }
    }
  }
  out.sort((x, y) => x.start - y.start);
  const merged: { start: number; end: number }[] = [];
  for (const s of out) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end + 1e-6) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  return merged;
}

function round3(n: number) {
  return Math.round(n * 1000) / 1000;
}
