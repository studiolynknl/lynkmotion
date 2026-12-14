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
 * clip's source range.
 */
export function timelineWords(
  project: Project,
  transcripts: Record<string, Transcript | undefined>,
  opts: { mediaIds?: string[] } = {},
): TimelineWord[] {
  const out: TimelineWord[] = [];
  const seen = new Set<string>();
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
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id: w.id, text: w.text, start, end: Math.max(end, start), clipId: clip.id, mediaId: clip.mediaId, trackId: track.id, speaker: w.speaker });
      }
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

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
