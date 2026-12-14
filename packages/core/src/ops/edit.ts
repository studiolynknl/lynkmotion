import { interpolateKeyframes } from '../animation-math.ts';
import { ANIMATION_PRESETS } from '../presets.ts';
import { clipEnd } from '../project.ts';
import type { Clip, Keyframe, Track } from '../types.ts';

export const EPS = 1e-6;

export interface EditCtx {
  fps: number;
  newClipId: () => string;
}

export function snap(t: number, fps: number): number {
  const v = Math.round(t * fps) / fps;
  return v <= 0 ? 0 : v;
}

function isMediaClip(c: Clip): c is Extract<Clip, { in: number }> {
  return c.type === 'video' || c.type === 'audio';
}

function shiftKeyframes(c: Clip, delta: number) {
  if (!('keyframes' in c) || !c.keyframes) return;
  for (const [prop, list] of Object.entries(c.keyframes) as [string, Keyframe[]][]) {
    if (!list?.length) continue;
    const at0 = interpolateKeyframes(list, -delta);
    const shifted = list.map((k) => ({ ...k, t: k.t + delta })).filter((k) => k.t >= -EPS);
    if (shifted.length !== list.length && at0 !== undefined) {
      const first = list.find((k) => k.t + delta >= 0);
      shifted.unshift({ t: 0, value: at0, easing: first?.easing ?? 'linear' });
    }
    (c.keyframes as Record<string, Keyframe[]>)[prop] = dedupeKeyframes(shifted.map((k) => ({ ...k, t: Math.max(0, k.t) })));
  }
}

function dedupeKeyframes(list: Keyframe[]): Keyframe[] {
  const out: Keyframe[] = [];
  for (const k of list) {
    if (out.length && Math.abs(out[out.length - 1].t - k.t) < EPS) out[out.length - 1] = k;
    else out.push(k);
  }
  return out;
}

/** Move the left edge to `newStart` keeping content anchored to the timeline. */
export function trimLeft(c: Clip, newStart: number) {
  const delta = newStart - c.start;
  c.start = newStart;
  c.duration -= delta;
  if (isMediaClip(c)) c.in = Math.max(0, c.in + delta * c.speed);
  shiftKeyframes(c, -delta);
  if (c.type === 'captions') {
    c.words = c.words
      .map((w) => ({ ...w, start: w.start - delta, end: w.end - delta }))
      .filter((w) => w.end > EPS)
      .map((w) => ({ ...w, start: Math.max(0, w.start) }));
  }
}

/** Move the right edge to `newEnd`. */
export function trimRight(c: Clip, newEnd: number) {
  c.duration = newEnd - c.start;
  if (c.type === 'captions') {
    c.words = c.words.filter((w) => w.start < c.duration - EPS).map((w) => ({ ...w, end: Math.min(w.end, c.duration) }));
  }
}

/** Split a clip at timeline time `at`; returns [left, right] (left is the original object). */
export function splitClip(c: Clip, at: number, ctx: EditCtx): [Clip, Clip] {
  const right = structuredClone(c) as Clip;
  right.id = ctx.newClipId();
  trimRight(c, at);
  trimLeft(right, at);
  if ('animations' in c && 'animations' in right) {
    const kind = (p: string) => (ANIMATION_PRESETS as Record<string, { kind: string }>)[p]?.kind;
    c.animations = c.animations.filter((a) => kind(a.preset) !== 'out');
    right.animations = right.animations.filter((a) => kind(a.preset) !== 'in' && kind(a.preset) !== 'text');
    if ('transitionIn' in right) delete (right as { transitionIn?: unknown }).transitionIn;
  }
  if (isMediaClip(c) && isMediaClip(right)) {
    c.fadeOut = 0;
    right.fadeIn = 0;
  }
  return [c, right];
}

export function sortTrack(track: Track) {
  track.clips.sort((a, b) => a.start - b.start);
}

/** Split whatever clip straddles `at` on this track. Returns created ids. */
export function splitTrackAt(track: Track, at: number, ctx: EditCtx): string[] {
  const created: string[] = [];
  for (const c of [...track.clips]) {
    if (c.start < at - EPS && clipEnd(c) > at + EPS) {
      const [, right] = splitClip(c, at, ctx);
      track.clips.push(right);
      created.push(right.id);
    }
  }
  sortTrack(track);
  return created;
}

/** Remove content in [s, e) from a track without moving anything else. */
export function carveRange(track: Track, s: number, e: number, ctx: EditCtx): string[] {
  const created = [...splitTrackAt(track, s, ctx), ...splitTrackAt(track, e, ctx)];
  track.clips = track.clips.filter((c) => !(c.start >= s - EPS && clipEnd(c) <= e + EPS));
  return created.filter((id) => track.clips.some((c) => c.id === id));
}

/** Shift clips that start at/after `at` by delta. */
export function shiftFrom(track: Track, at: number, delta: number) {
  for (const c of track.clips) if (c.start >= at - EPS) c.start = Math.max(0, c.start + delta);
  sortTrack(track);
}

export function overlaps(track: Track, s: number, e: number, ignoreId?: string): Clip[] {
  return track.clips.filter((c) => c.id !== ignoreId && c.start < e - EPS && clipEnd(c) > s + EPS);
}

/** Snap all timeline-facing fields of a clip to the frame grid. */
export function snapClip(c: Clip, fps: number) {
  const end = snap(c.start + c.duration, fps);
  c.start = snap(c.start, fps);
  c.duration = Math.max(1 / fps, end - c.start);
}
