import { z } from 'zod';
import { newId } from '../ids.ts';
import { ANIMATION_PRESETS, BUILTIN_SCENES, CAPTION_STYLE_PRESETS, TEXT_STYLE_PRESETS } from '../presets.ts';
import { clipEnd, findClip, formatZodIssues, projectDuration } from '../project.ts';
import { ClipSchema } from '../schema/clips.ts';
import { BG_BLUR, BG_DIM } from '../schema/common.ts';
import { ProjectSchema, SettingsSchema } from '../schema/project.ts';
import { findUnknownKey, type UnknownKey } from '../schema/unknown-keys.ts';
import { buildCaptionPages } from '../captions.ts';
import { parseTime } from '../time.ts';
import { timelineWords } from '../transcript.ts';
import { scanSilences, type SilenceReport } from '../audio.ts';
import type { Analysis, AudioClip, Clip, ImageClip, Keyframe, Project, Track, Transcript, VideoClip, VisualClip } from '../types.ts';
import {
  carveRange, EPS, overlaps, shiftFrom, snap, snapClip, sortTrack, splitClip, splitTrackAt, trimLeft, trimRight,
  type EditCtx,
} from './edit.ts';
import { fail, OpFailure, type OpError } from './errors.ts';
import { OP_DEFS, OP_NAMES, type Op, type OpInput, type OpName, type OpOf } from './schema.ts';
import { expandTemplate, TEMPLATES } from './templates.ts';
import { alignTransform, focusTransform, framingCentre, placeTransform, transformValueAt, type TransformProp, type TransformValues } from './placement.ts';
import { clipBox, type Point } from '../geometry.ts';
import { faceSegments, followPath, nearestFace, reduceKeyframes } from '../faces.ts';

export interface ApplyContext {
  transcripts?: Record<string, Transcript>;
  analysis?: Record<string, Analysis>;
}

export type ApplyResult =
  | { ok: true; project: Project; transcripts: Record<string, Transcript>; created: string[]; changedTranscripts: string[]; warnings: string[]; silences?: SilenceReport }
  | { ok: false; error: OpError };

interface State extends EditCtx {
  p: Project;
  transcripts: Record<string, Transcript>;
  analysis: Record<string, Analysis>;
  created: string[];
  changedTranscripts: Set<string>;
  warnings: string[];
  /** Set by timeline.removeSilences: the clips its warnings name, structured. */
  silences?: SilenceReport;
}

/** Apply a batch of operations atomically. Never mutates the input. */
export function applyOps(project: Project, ops: readonly (Op | OpInput)[], ctx: ApplyContext = {}): ApplyResult {
  const st: State = {
    p: structuredClone(project),
    transcripts: { ...(ctx.transcripts ?? {}) },
    analysis: ctx.analysis ?? {},
    created: [],
    changedTranscripts: new Set(),
    warnings: [],
    fps: project.settings.fps,
    newClipId: () => uniqueId(st.p, 'c'),
  };
  for (let i = 0; i < ops.length; i++) {
    const raw = ops[i] as OpInput;
    try {
      const op = parseOp(raw);
      st.fps = st.p.settings.fps;
      HANDLERS[op.op](st, op as never);
      checkIntegrity(st.p);
    } catch (e) {
      if (e instanceof OpFailure) {
        return { ok: false, error: { opIndex: i, op: raw?.op, code: e.code, path: e.path, message: e.message, hint: e.hint } };
      }
      throw e;
    }
  }
  // Safety net: whatever the ops did, the result must be a project that can be opened again.
  const whole = ProjectSchema.safeParse(st.p);
  if (!whole.success) {
    const issue = formatZodIssues(whole.error)[0];
    const i = ops.length - 1;
    return { ok: false, error: { opIndex: i, op: (ops[i] as OpInput)?.op, code: 'INVALID', path: issue.path, message: `The batch would make project.json invalid at ${issue.path}: ${issue.message}`, hint: 'Check the values this batch sets at that path; nothing was applied.' } };
  }
  st.p.revision = (project.revision ?? 0) + 1;
  return { ok: true, project: st.p, transcripts: st.transcripts, created: st.created, changedTranscripts: [...st.changedTranscripts], warnings: st.warnings, ...(st.silences ? { silences: st.silences } : {}) };
}

function parseOp(raw: OpInput): Op {
  if (!raw || typeof raw !== 'object' || typeof raw.op !== 'string' || !(raw.op in OP_DEFS)) {
    fail('INVALID_OP', `Unknown op ${JSON.stringify(raw?.op)}.`, `Valid ops: ${OP_NAMES.join(', ')}.`);
  }
  const { op, ...rest } = raw;
  const unknown = findUnknownKey(OP_DEFS[op as OpName] as z.ZodType, rest);
  if (unknown) failUnknownKey(`${op}:`, unknown, unknown.path);
  const r = (OP_DEFS[op as OpName] as z.ZodType).safeParse(rest);
  if (!r.success) {
    const issue = formatZodIssues(r.error)[0];
    fail('INVALID', `${op}: ${issue.path || '(root)'}: ${issue.message}`, 'See `lynk reference ops` for the op fields.', issue.path);
  }
  return { op, ...(r.data as object) } as Op;
}

function uniqueId(p: Project, prefix: string): string {
  const taken = new Set<string>();
  for (const t of p.tracks) { taken.add(t.id); for (const c of t.clips) taken.add(c.id); }
  for (const m of p.media) taken.add(m.id);
  for (const m of p.markers) taken.add(m.id);
  let id = newId(prefix);
  while (taken.has(id)) id = newId(prefix);
  return id;
}

function idTaken(p: Project, id: string) {
  return p.tracks.some((t) => t.id === id || t.clips.some((c) => c.id === id)) || p.media.some((m) => m.id === id) || p.markers.some((m) => m.id === id);
}

function time(st: State, v: string | number | undefined, field: string): number {
  if (v === undefined) fail('BAD_TIME', `${field} is required`);
  try {
    return snap(parseTime(v, st.fps), st.fps);
  } catch (e) {
    fail('BAD_TIME', (e as Error).message, undefined, field);
  }
}

/** Parse a time without snapping to the frame grid; a bad string fails as BAD_TIME with its path. */
function parsedTime(st: State, v: string | number, field: string): number {
  try {
    return parseTime(v, st.fps);
  } catch (e) {
    fail('BAD_TIME', (e as Error).message, undefined, field);
  }
}

function getTrack(st: State, id: string): Track {
  const t = st.p.tracks.find((x) => x.id === id);
  if (!t) fail('NOT_FOUND', `Track ${id} not found.`, `Existing tracks: ${st.p.tracks.map((x) => `${x.id} (${x.kind} "${x.name}")`).join(', ')}.`);
  return t;
}

function getClip(st: State, id: string) {
  const f = findClip(st.p, id);
  if (!f) fail('NOT_FOUND', `Clip ${id} not found.`, 'Run `lynk context` (MCP get_context) to list clip ids.');
  return f;
}

function assertUnlocked(track: Track) {
  if (track.locked) fail('LOCKED_TRACK', `Track ${track.id} ("${track.name}") is locked.`, `Unlock it first: {"op":"track.update","id":"${track.id}","locked":false}.`);
}

function freeTracksHint(st: State, s: number, e: number, kind: Track['kind'], exclude?: string) {
  const free = st.p.tracks.filter((t) => t.kind === kind && t.id !== exclude && !t.locked && overlaps(t, s, e).length === 0).map((t) => t.id);
  return free.length
    ? `Free ${kind} tracks in that range: ${free.join(', ')}. Or pass mode: "overwrite" | "ripple".`
    : `No free ${kind} track in that range: add one with {"op":"track.add","kind":"${kind}"}, or pass mode: "overwrite" | "ripple".`;
}

function placeClip(st: State, track: Track, clip: Clip, mode: 'error' | 'overwrite' | 'ripple') {
  assertUnlocked(track);
  const s = clip.start;
  const e = clipEnd(clip);
  if (mode === 'overwrite') {
    st.created.push(...carveRange(track, s, e, st));
  } else if (mode === 'ripple') {
    st.created.push(...splitTrackAt(track, s, st));
    shiftFrom(track, s, clip.duration);
  } else {
    const hit = overlaps(track, s, e, clip.id);
    if (hit.length) {
      fail('CLIP_OVERLAP', `Clip ${clip.id} (${s.toFixed(3)}–${e.toFixed(3)}s) overlaps ${hit.map((c) => `${c.id} (${c.start.toFixed(3)}–${clipEnd(c).toFixed(3)}s)`).join(', ')} on track ${track.id}.`, freeTracksHint(st, s, e, track.kind, track.id));
    }
  }
  track.clips.push(clip);
  sortTrack(track);
}

function failUnknownKey(context: string, u: UnknownKey, path: string): never {
  const near = u.allowed.filter((a) => a.toLowerCase() === u.key.toLowerCase() || similar(a, u.key));
  fail('INVALID', `${context} unknown field "${u.key}" at ${path}.`, `${near.length ? `Did you mean ${near.map((n) => `"${n}"`).join(' or ')}? ` : ''}Fields here: ${u.allowed.join(', ')}.`, path);
}

/** Cheap typo check: same letters give or take one (insert, delete, swap or replace). */
function similar(a: string, b: string): boolean {
  a = a.toLowerCase();
  b = b.toLowerCase();
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const tail = (x: string, y: string) => x === y;
  return tail(a.slice(i + 1), b.slice(i + 1)) || tail(a.slice(i), b.slice(i + 1)) || tail(a.slice(i + 1), b.slice(i)) || (a[i] === b[i + 1] && a[i + 1] === b[i] && tail(a.slice(i + 2), b.slice(i + 2)));
}

/** `path` is where the clip sits in the op ("clip", "set", or "" when the op's own fields are clip fields). */
function parseClip(input: unknown, path: string): Clip {
  const unknown = findUnknownKey(ClipSchema, input);
  if (unknown) failUnknownKey('Invalid clip:', unknown, [path, unknown.path].filter(Boolean).join('.'));
  const r = ClipSchema.safeParse(input);
  if (!r.success) {
    const issue = formatZodIssues(r.error)[0];
    fail('INVALID', `Invalid clip: ${issue.path || '(root)'}: ${issue.message}`, 'See `lynk reference clips` for clip fields.', [path, issue.path].filter(Boolean).join('.'));
  }
  return r.data;
}

/** Keys that would reach Object.prototype through a merge; op JSON comes from agents, so never follow them. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMerge(target: Record<string, unknown>, patch: Record<string, unknown>, path: string) {
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(k)) fail('INVALID', `Unknown field "${k}".`, 'Remove it; see `lynk reference clips` for clip fields.', `${path}.${k}`);
    if (v === null) delete target[k];
    else if (typeof v === 'object' && !Array.isArray(v) && typeof target[k] === 'object' && target[k] !== null && !Array.isArray(target[k])) {
      deepMerge(target[k] as Record<string, unknown>, v as Record<string, unknown>, `${path}.${k}`);
    } else target[k] = structuredClone(v);
  }
}

function presetKind(name: string) {
  return (ANIMATION_PRESETS as Record<string, { kind: string }>)[name]?.kind;
}

function mediaDuration(st: State, mediaId: string) {
  const m = st.p.media.find((x) => x.id === mediaId);
  if (!m) fail('NOT_FOUND', `Media ${mediaId} not found.`, `Media: ${st.p.media.map((x) => `${x.id} (${x.name})`).join(', ') || 'none — import first with `lynk import`'}.`);
  return m.probe.duration;
}

/** Ranges [start,end] merged and sorted. */
function mergeRanges(ranges: [number, number][], joinGap = 0): [number, number][] {
  const sorted = ranges.filter(([a, b]) => b - a > EPS).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + joinGap + EPS) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

function removeRange(st: State, s: number, e: number, ripple: boolean, trackIds?: string[]) {
  if (e <= s) fail('BAD_TIME', `Range end (${e}) must be after start (${s}).`);
  const tracks = trackIds ? trackIds.map((id) => getTrack(st, id)) : st.p.tracks.filter((t) => !t.locked);
  for (const t of tracks) {
    assertUnlocked(t);
    st.created.push(...carveRange(t, s, e, st));
    if (ripple) shiftFrom(t, e, -(e - s));
  }
  if (ripple && !trackIds) {
    st.p.markers = st.p.markers.map((m) => (m.t >= e ? { ...m, t: snap(m.t - (e - s), st.fps) } : m.t > s ? { ...m, t: s } : m));
  }
}

/** Add or replace the keyframe of `property` at clip-local time `t` (within half a frame). */
function setKeyframe(st: State, clip: VisualClip, property: string, t: number, value: number, easing: Keyframe['easing'] = 'easeInOut') {
  const kfs = clip.keyframes as Record<string, Keyframe[]>;
  const list = (kfs[property] ?? []).filter((k) => Math.abs(k.t - t) > 1 / (2 * st.fps));
  list.push({ t, value, easing });
  list.sort((a, b) => a.t - b.t);
  kfs[property] = list;
}

/** Clip-local time from an op's `at`, checked to lie inside the clip. */
function localTime(st: State, clip: Clip, at: string | number): number {
  const t = time(st, at, 'at');
  if (t < -EPS || t > clip.duration + EPS) fail('BAD_TIME', `at ${t}s is outside clip ${clip.id} (0–${clip.duration.toFixed(3)}s, clip-local).`, '`at` is measured from the clip start.', 'at');
  return t;
}

/**
 * Write transform values the way the viewer does: as keyframes at `at` (clip-local), or into
 * keyframes at 0 for properties that already have keyframes, otherwise as base values.
 */
function writeTransform(st: State, clip: VisualClip, values: TransformValues, at?: number) {
  const kfs = clip.keyframes as Record<string, Keyframe[]>;
  const keyedAtZero: string[] = [];
  for (const [k, v] of Object.entries(values) as [TransformProp, number | undefined][]) {
    if (v === undefined) continue;
    if (at !== undefined) setKeyframe(st, clip, k, at, v);
    else if (kfs[k]?.length) {
      setKeyframe(st, clip, k, 0, v);
      keyedAtZero.push(k);
    } else clip.transform[k] = v;
  }
  if (keyedAtZero.length) {
    st.warnings.push(`Clip ${clip.id} has keyframes on ${keyedAtZero.join(', ')}; the new value went into a keyframe at 0s. Pass \`at\` to set another moment.`);
  }
}

/** Set `fit` and put the clip back at the viewport centre, scale 1 (keyframes on those are dropped). */
function resetFraming(st: State, clip: VideoClip | ImageClip, fit: 'cover' | 'contain', by: string) {
  clip.fit = fit;
  const kfs = clip.keyframes as Record<string, Keyframe[]>;
  const dropped = (['x', 'y', 'scale', 'scaleX', 'scaleY'] as const).filter((k) => kfs[k]?.length);
  for (const k of dropped) delete kfs[k];
  if (dropped.length) st.warnings.push(`${by} removed the ${dropped.join(', ')} keyframes of ${clip.id}.`);
  delete clip.transform.x;
  delete clip.transform.y;
  Object.assign(clip.transform, { scale: 1, scaleX: 1, scaleY: 1 });
}

/** The two largest faces seen in a clip's source range, left one first; undefined if fewer than two. */
function twoFaces(st: State, clip: VideoClip | ImageClip): [Point, Point] | undefined {
  const a = st.analysis[clip.mediaId];
  if (!a?.faces?.frames.length) return undefined;
  const srcIn = clip.type === 'video' ? clip.in : 0;
  const srcOut = clip.type === 'video' ? clip.in + clip.duration * clip.speed : Infinity;
  const frames = a.faces.frames.filter((f) => f.t >= srcIn - EPS && f.t <= srcOut + EPS);
  const seg = faceSegments({ ...a, scenes: [], faces: { ...a.faces, frames } })[0];
  const faces = (seg?.faces ?? []).sort((p, q) => q.w * q.h - p.w * p.h).slice(0, 2);
  if (faces.length < 2) return undefined;
  const pts = faces.map((f) => ({ x: f.x + f.w / 2, y: f.y + f.h / 2 })).sort((p, q) => p.x - q.x);
  return [pts[0], pts[1]];
}

/**
 * Put a track's clips on a new fps grid. Clips that touched stay touching, even where the end before
 * moved (a source clamp, or the one-frame minimum); a clip never starts inside the one before it.
 * A media clip's head trim or extension moves its `in` with it, and its end never passes its source end.
 */
function snapTrackToFps(st: State, track: Track, fps: number) {
  const frame = 1 / fps;
  let prevEnd = -Infinity;
  let prevOrigEnd = Number.NaN;
  for (const c of [...track.clips].sort((a, b) => a.start - b.start)) {
    const origEnd = clipEnd(c);
    const snapped = snap(c.start, fps);
    let s = Math.abs(c.start - prevOrigEnd) <= EPS ? prevEnd : Math.max(snapped, prevEnd);
    if (c.type === 'video' || c.type === 'audio') {
      const inAt = c.in + (s - snapped) * c.speed;
      // a head extension cannot reach before the source start: then the clip keeps its own start
      if (inAt < -EPS) s = Math.max(snapped, prevEnd);
      else c.in = Math.max(0, inAt);
    }
    let e = Math.max(snap(origEnd, fps), s + frame);
    if (c.type === 'video' || c.type === 'audio') {
      const src = st.p.media.find((m) => m.id === c.mediaId)?.probe.duration ?? 0;
      if (src > 0) e = Math.max(s + frame, Math.min(e, s + Math.floor(((src - c.in) / c.speed) * fps + 1e-6) / fps));
    }
    prevOrigEnd = origEnd;
    c.start = s;
    c.duration = e - s;
    prevEnd = e;
  }
  sortTrack(track);
}

/** Ids (or labels) for a warning: the first 30, then how many more. */
function idList(ids: string[]): string {
  return ids.length > 30 ? `${ids.slice(0, 30).join(', ')} and ${ids.length - 30} more` : ids.join(', ');
}

/** A visual clip with a position, size, font size or viewport in project pixels: it does not follow a new canvas size. */
function usesPixels(c: Clip): boolean {
  if (c.type === 'audio') return false;
  if (c.transform.x !== undefined || c.transform.y !== undefined || c.viewport) return true;
  if (c.keyframes.x?.length || c.keyframes.y?.length) return true;
  if (c.type === 'shape') return true;
  if ((c.type === 'video' || c.type === 'image') && c.fit === 'none') return true;
  // text sizes are pixels, also when they come from a preset (only maxWidth follows the canvas)
  if (c.type === 'text' || c.type === 'captions') return true;
  return false;
}

type Handler<K extends OpName> = (st: State, op: OpOf<K>) => void;

const HANDLERS: { [K in OpName]: Handler<K> } = {
  'project.update': (st, op) => {
    if (op.name !== undefined) st.p.name = op.name;
    if (op.settings) {
      const next = { ...st.p.settings, ...Object.fromEntries(Object.entries(op.settings).filter(([, v]) => v !== undefined)) };
      const r = SettingsSchema.safeParse(next);
      if (!r.success) {
        const issue = formatZodIssues(r.error)[0];
        fail('INVALID', `Invalid settings: ${issue.path}: ${issue.message}`, 'Width and height are whole pixels from 16 to 7680; fps is above 0 and at most 120.', `settings.${issue.path}`);
      }
      const before = st.p.settings;
      st.p.settings = r.data;
      if (r.data.fps !== before.fps) for (const t of st.p.tracks) snapTrackToFps(st, t, r.data.fps);
      if (r.data.width !== before.width || r.data.height !== before.height) {
        const ids = st.p.tracks.flatMap((t) => t.clips).filter(usesPixels).map((c) => c.id);
        if (ids.length) {
          st.warnings.push(`The canvas changed from ${before.width}×${before.height} to ${r.data.width}×${r.data.height}; nothing was rescaled. These clips use pixel positions, sizes or viewports that may no longer fit: ${idList(ids)}. Check them and adjust with clip.place or layout.apply.`);
        }
      }
    }
  },

  'media.add': (st, op) => {
    if (idTaken(st.p, op.asset.id)) fail('DUPLICATE_ID', `Id ${op.asset.id} already exists.`);
    st.p.media.push(op.asset);
  },

  'media.remove': (st, op) => {
    const idx = st.p.media.findIndex((m) => m.id === op.id);
    if (idx < 0) fail('NOT_FOUND', `Media ${op.id} not found.`);
    const users = st.p.tracks.flatMap((t) => t.clips).filter((c) => 'mediaId' in c && c.mediaId === op.id);
    if (op.force) for (const t of st.p.tracks) if (t.clips.some((c) => 'mediaId' in c && c.mediaId === op.id)) assertUnlocked(t);
    if (users.length && !op.force) fail('MEDIA_IN_USE', `Media ${op.id} is used by ${users.map((c) => c.id).join(', ')}.`, 'Pass force: true to remove those clips too.');
    for (const t of st.p.tracks) t.clips = t.clips.filter((c) => !('mediaId' in c && c.mediaId === op.id));
    st.p.media.splice(idx, 1);
  },

  'track.add': (st, op) => {
    const id = op.id ?? uniqueId(st.p, 't');
    if (op.id && idTaken(st.p, op.id)) fail('DUPLICATE_ID', `Id ${op.id} already exists.`);
    const n = st.p.tracks.filter((t) => t.kind === op.kind).length + 1;
    const track: Track = { id, kind: op.kind, name: op.name ?? (op.kind === 'visual' ? `V${n}` : `A${n}`), muted: false, hidden: false, locked: false, clips: [] };
    const index = op.index === undefined ? st.p.tracks.length : Math.max(0, Math.min(op.index, st.p.tracks.length));
    st.p.tracks.splice(index, 0, track);
    st.created.push(id);
  },

  'track.update': (st, op) => {
    const t = getTrack(st, op.id);
    if (op.name !== undefined) t.name = op.name;
    if (op.muted !== undefined) t.muted = op.muted;
    if (op.hidden !== undefined) t.hidden = op.hidden;
    if (op.locked !== undefined) t.locked = op.locked;
  },

  'track.remove': (st, op) => {
    const t = getTrack(st, op.id);
    if (t.clips.length && !op.force) fail('TRACK_NOT_EMPTY', `Track ${t.id} has ${t.clips.length} clip(s).`, 'Pass force: true to delete it with its clips.');
    if (t.clips.length) assertUnlocked(t);
    st.p.tracks = st.p.tracks.filter((x) => x.id !== op.id);
  },

  'track.move': (st, op) => {
    const t = getTrack(st, op.id);
    st.p.tracks = st.p.tracks.filter((x) => x.id !== op.id);
    st.p.tracks.splice(Math.min(op.index, st.p.tracks.length), 0, t);
  },

  'clip.add': (st, op) => {
    const track = getTrack(st, op.trackId);
    const input = structuredClone(op.clip) as Record<string, unknown>;
    if (typeof input.id === 'string') {
      if (idTaken(st.p, input.id)) fail('DUPLICATE_ID', `Id ${input.id} already exists.`, 'Omit `id` to get a generated one.');
    } else input.id = st.newClipId();
    const trackEnd = track.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
    input.start = input.start === undefined ? trackEnd : time(st, input.start as string | number, 'clip.start');
    if (input.duration === undefined) {
      if ((input.type === 'video' || input.type === 'audio') && typeof input.mediaId === 'string') {
        const speed = typeof input.speed === 'number' ? input.speed : 1;
        const inPt = typeof input.in === 'number' ? input.in : 0;
        input.duration = Math.max(1 / st.fps, (mediaDuration(st, input.mediaId) - inPt) / speed);
      } else input.duration = 3;
    } else input.duration = parsedTime(st, input.duration as string | number, 'clip.duration');
    const clip = parseClip(input, 'clip');
    snapClip(clip, st.fps);
    placeClip(st, track, clip, op.mode);
    st.created.push(clip.id);
  },

  'clip.update': (st, op) => {
    const f = getClip(st, op.id);
    assertUnlocked(f.track);
    if ('id' in op.set && op.set.id !== f.clip.id) fail('INVALID', 'Cannot change a clip id.', undefined, 'set.id');
    if ('type' in op.set && op.set.type !== f.clip.type) fail('INVALID', 'Cannot change a clip type; remove it and add a new clip.', undefined, 'set.type');
    const draft = structuredClone(f.clip) as unknown as Record<string, unknown>;
    deepMerge(draft, op.set, 'set');
    if (typeof draft.start === 'string') draft.start = parsedTime(st, draft.start, 'set.start');
    if (typeof draft.duration === 'string') draft.duration = parsedTime(st, draft.duration, 'set.duration');
    const clip = parseClip(draft, 'set');
    snapClip(clip, st.fps);
    f.track.clips[f.index] = clip;
    sortTrack(f.track);
  },

  'clip.place': (st, op) => {
    const f = getClip(st, op.id);
    assertUnlocked(f.track);
    const clip = f.clip;
    if (clip.type !== 'video' && clip.type !== 'image') {
      fail('UNSUPPORTED_CLIP', `clip.place works on video and image clips; ${clip.id} is ${clip.type}.`, 'Move other clips with clip.align or clip.update { transform: { x, y, scale } }.');
    }
    const media = st.p.media.find((m) => m.id === clip.mediaId);
    if (!media) fail('NOT_FOUND', `Media ${clip.mediaId} not found.`);
    if (!media.probe.width || !media.probe.height) fail('UNSUPPORTED_CLIP', `Media ${media.id} has no known size.`, 'Re-import it so it gets probed.');
    const at = op.at === undefined ? undefined : localTime(st, clip, op.at);
    const fit = op.to === 'fill' ? 'cover' : 'contain';
    if (at !== undefined && (typeof op.to === 'string' || clip.fit !== fit)) {
      fail('AT_NOT_ALLOWED', `clip.place ${JSON.stringify(op.to)} changes fit, which cannot be keyframed.`, 'fit changes apply to the whole clip; use clip.reframe or keyframe.set for animated framing', 'at');
    }
    const r = placeTransform(st.p, clip, media, op.to, transformValueAt(st.p, clip, 'rotation', at ?? 0));
    if (r.clearPosition) resetFraming(st, clip, r.set.fit, `clip.place "${op.to}"`);
    else {
      clip.fit = r.set.fit;
      writeTransform(st, clip, r.transform, at);
    }
  },

  'clip.align': (st, op) => {
    const f = getClip(st, op.id);
    assertUnlocked(f.track);
    const clip = f.clip;
    if (clip.type === 'audio') fail('UNSUPPORTED_CLIP', `Clip ${clip.id} is audio.`);
    const at = op.at === undefined ? undefined : localTime(st, clip, op.at);
    const t = clip.start + (at ?? 0);
    let target;
    if (op.to === 'frame') target = { x: 0, y: 0, width: st.p.settings.width, height: st.p.settings.height };
    else {
      const other = getClip(st, op.to).clip;
      if (other.type === 'audio') fail('UNSUPPORTED_CLIP', `Clip ${other.id} is audio.`, undefined, 'to');
      const box = clipBox(st.p, other, t);
      if (!box) fail('UNSUPPORTED_CLIP', `The size of ${other.type} clip ${other.id} is not known here.`, 'Align to "frame" or to a video, image or shape clip.', 'to');
      target = box.bounds;
    }
    const v = alignTransform(st.p, clip, op.edge, target, t);
    if (!v) fail('UNSUPPORTED_CLIP', `The size of ${clip.type} clip ${clip.id} is not known here, so it cannot be aligned by its edges.`, 'Position text and captions with clip.update { transform: { x, y, anchorX, anchorY } }.');
    writeTransform(st, clip, v, at);
  },

  'clip.reframe': (st, op) => {
    const f = getClip(st, op.id);
    assertUnlocked(f.track);
    const clip = f.clip;
    if ((op.focus === undefined) === (op.follow === undefined)) {
      fail('INVALID', 'clip.reframe needs exactly one of focus or follow.', 'focus: { x, y } or "face" frames one moment; follow: "face" tracks a face over the whole clip.');
    }
    if (clip.type !== 'video' && clip.type !== 'image') fail('UNSUPPORTED_CLIP', `clip.reframe works on video and image clips; ${clip.id} is ${clip.type}.`);
    if (clip.fit !== 'cover') {
      fail('NOT_FILLED', `Clip ${clip.id} has fit "${clip.fit}", so it does not cover its viewport and there is nothing to reframe.`, `apply {"op":"clip.place","id":"${clip.id}","to":"fill"} first`);
    }
    const media = st.p.media.find((m) => m.id === clip.mediaId);
    if (!media?.probe.width || !media.probe.height) fail('UNSUPPORTED_CLIP', `Media ${clip.mediaId} has no known size.`);
    const at = op.at === undefined ? undefined : localTime(st, clip, op.at);
    if (Math.abs(transformValueAt(st.p, clip, 'rotation', at ?? 0)) > 1e-6) {
      fail('ROTATED', `Clip ${clip.id} is rotated; reframing assumes an upright clip.`, `Set rotation to 0 first: {"op":"clip.update","id":"${clip.id}","set":{"transform":{"rotation":0}}}.`);
    }
    const focus = op.focus;
    if (focus !== undefined && focus !== 'face') {
      writeTransform(st, clip, focusTransform(st.p, clip, media, focus, op.zoom), at);
      return;
    }
    const faces = st.analysis[media.id]?.faces;
    if (!faces?.frames.length) fail('NO_FACES', `No face data for media ${media.id}.`, `Run \`lynk analyze ${media.id} --faces\` first.`);
    const speed = clip.type === 'video' ? clip.speed : 1;
    const srcIn = clip.type === 'video' ? clip.in : 0;
    if (focus === 'face') {
      const lt = at ?? 0;
      const ts = srcIn + lt * speed;
      const frame = faces.frames.reduce((a, b) => (Math.abs(b.t - ts) < Math.abs(a.t - ts) ? b : a));
      const face = Math.abs(frame.t - ts) <= 1 ? nearestFace(frame, framingCentre(st.p, clip, media, lt)) : undefined;
      if (!face) fail('NO_FACES', `No face detected near ${ts.toFixed(2)}s of media ${media.id}.`, 'Pick another moment with `at`, or give focus: { x, y } in source pixels.', 'at');
      writeTransform(st, clip, focusTransform(st.p, clip, media, { x: face.x + face.w / 2, y: face.y + face.h / 2 }, op.zoom), at);
      return;
    }
    if (at !== undefined) fail('INVALID', 'follow covers the whole clip, so it takes no `at`.', 'Drop `at`, or use focus: "face" with `at` for one moment.', 'at');
    if (clip.type !== 'video') fail('UNSUPPORTED_CLIP', `follow needs a video clip; ${clip.id} is ${clip.type}.`, 'Use focus: "face" for a still image.');
    const path = followPath(st.analysis[media.id], { in: srcIn, out: srcIn + clip.duration * speed }, framingCentre(st.p, clip, media, 0), { pick: op.pick, smooth: op.smooth });
    const kfs = clip.keyframes as Record<string, Keyframe[]>;
    for (const k of ['x', 'y', 'scale'] as const) delete kfs[k];
    clip.transform.scale = op.zoom;
    const pts = path.map((p) => ({
      t: snap((p.t - srcIn) / speed, st.fps), cut: p.cut,
      cutAt: p.cutAt === undefined ? undefined : snap((p.cutAt - srcIn) / speed, st.fps),
      ...focusTransform(st.p, clip, media, p, op.zoom),
    }));
    for (const axis of ['x', 'y'] as const) {
      const values = pts.map((p) => p[axis]);
      if (!values.length || Math.max(...values) - Math.min(...values) <= 4) {
        if (values.length) clip.transform[axis] = values.reduce((a, b) => a + b, 0) / values.length;
        continue;
      }
      const reduced = reduceKeyframes(pts.map((p) => ({ t: p.t, value: p[axis], cut: p.cut, cutAt: p.cutAt })), 4);
      reduced.forEach((p, i) => {
        if (p.cut && i > 0) {
          // Jump at the scene change itself: hold the old framing until the frame before it.
          const prev = reduced[i - 1];
          const at = Math.min(p.t, Math.max(prev.t + 1 / st.fps, p.cutAt ?? p.t));
          setKeyframe(st, clip, axis, Math.max(prev.t, at - 1 / st.fps), prev.value, 'linear');
          if (at < p.t - 1e-9) setKeyframe(st, clip, axis, at, p.value, 'linear');
        }
        setKeyframe(st, clip, axis, p.t, p.value, 'linear');
      });
    }
  },

  'layout.apply': (st, op) => {
    if ((op.ids === undefined) === (op.track === undefined)) fail('INVALID', 'layout.apply needs exactly one of ids or track.', 'ids: ["c_…"] for chosen clips, track: "t_…" for every video clip on a track.');
    const found = op.ids
      ? op.ids.map((id) => getClip(st, id))
      : (() => {
        const t = getTrack(st, op.track!);
        return t.clips.filter((c) => c.type === 'video').map((c) => getClip(st, c.id));
      })();
    if (!found.length) fail('NOT_FOUND', `Track ${op.track} has no video clips.`, undefined, 'track');
    for (const f of found) {
      assertUnlocked(f.track);
      if (f.clip.type !== 'video' && f.clip.type !== 'image') fail('UNSUPPORTED_CLIP', `layout.apply works on video and image clips; ${f.clip.id} is ${f.clip.type}.`, undefined, op.ids ? 'ids' : 'track');
    }
    const clips = found.map((f) => f.clip as VideoClip | ImageClip);
    if (op.layout !== 'stacked') {
      for (const clip of clips) {
        resetFraming(st, clip, op.layout === 'fill' ? 'cover' : 'contain', `layout.apply ${op.layout}`);
        delete clip.viewport;
        if (op.layout === 'fill') delete clip.background;
        else if (op.layout === 'fit-blur') clip.background = { type: 'blur', amount: BG_BLUR, dim: BG_DIM };
        else clip.background = { type: 'color', color: op.color ?? '#000000' };
        st.created.push(clip.id);
      }
      return;
    }
    const source = found[0].track;
    if (found.some((f) => f.track !== source)) fail('INVALID', 'stacked works on clips of one track.', 'Run it once per track.', 'ids');
    const { width: W, height: H } = st.p.settings;
    const focusFor = (clip: VideoClip | ImageClip): [Point, Point] | undefined => {
      if (op.focus === undefined) return undefined;
      if (op.focus !== 'faces') return [op.focus[0], op.focus[1]];
      const two = twoFaces(st, clip);
      if (!two) fail('NO_FACES', `Fewer than two faces found in clip ${clip.id}.`, st.analysis[clip.mediaId]?.faces ? 'Give focus: [{x,y},{x,y}] in source pixels instead.' : `Run \`lynk analyze ${clip.mediaId} --faces\` first, or give focus: [{x,y},{x,y}].`, 'focus');
      return two;
    };
    const track: Track = { id: uniqueId(st.p, 't'), kind: 'visual', name: 'Stacked', muted: false, hidden: false, locked: false, clips: [] };
    st.p.tracks.splice(st.p.tracks.indexOf(source) + 1, 0, track);
    const copies: string[] = [];
    for (const clip of clips) {
      const focus = focusFor(clip);
      resetFraming(st, clip, 'cover', 'layout.apply stacked');
      delete clip.background;
      clip.viewport = { x: 0, y: 0, width: W, height: H / 2 };
      const copy = structuredClone(clip) as VideoClip | ImageClip;
      copy.id = st.newClipId();
      copy.viewport = { x: 0, y: H / 2, width: W, height: H / 2 };
      if (copy.type === 'video') copy.muted = true;
      const media = st.p.media.find((m) => m.id === clip.mediaId);
      if (focus && media?.probe.width && media.probe.height) {
        writeTransform(st, clip, focusTransform(st.p, clip, media, focus[0], 1));
        writeTransform(st, copy, focusTransform(st.p, copy, media, focus[1], 1));
      }
      track.clips.push(copy);
      copies.push(copy.id);
      st.created.push(clip.id);
    }
    sortTrack(track);
    st.created.push(track.id, ...copies);
  },

  'clip.move': (st, op) => {
    const f = getClip(st, op.id);
    assertUnlocked(f.track);
    const target = op.trackId ? getTrack(st, op.trackId) : f.track;
    if ((f.clip.type === 'audio') !== (target.kind === 'audio')) fail('WRONG_TRACK_KIND', `A ${f.clip.type} clip cannot go on a ${target.kind} track.`);
    f.track.clips.splice(f.index, 1);
    const clip = f.clip;
    if (op.start !== undefined) clip.start = time(st, op.start, 'start');
    placeClip(st, target, clip, op.mode);
  },

  'clip.trim': (st, op) => {
    const f = getClip(st, op.id);
    assertUnlocked(f.track);
    const c = f.clip;
    const oldEnd = clipEnd(c);
    if (op.start !== undefined) {
      const s = time(st, op.start, 'start');
      if (s >= oldEnd - EPS) fail('BAD_TIME', `New start ${s} must be before the clip end ${oldEnd}.`);
      if ((c.type === 'video' || c.type === 'audio') && c.in + (s - c.start) * c.speed < -EPS) {
        fail('SOURCE_RANGE', `Cannot extend ${c.id} left past its source start.`, `Earliest start: ${(c.start - c.in / c.speed).toFixed(3)}s.`);
      }
      trimLeft(c, s);
    }
    if (op.end !== undefined) {
      const e = time(st, op.end, 'end');
      if (e <= c.start + EPS) fail('BAD_TIME', `New end ${e} must be after the clip start ${c.start}.`);
      const before = clipEnd(c);
      trimRight(c, e);
      if (op.ripple) {
        for (const o of f.track.clips) if (o.id !== c.id && o.start >= before - EPS) o.start = Math.max(0, o.start + (e - before));
        sortTrack(f.track);
      }
    }
    snapClip(c, st.fps);
  },

  'clip.split': (st, op) => {
    const f = getClip(st, op.id);
    assertUnlocked(f.track);
    const at = time(st, op.at, 'at');
    if (at <= f.clip.start + EPS || at >= clipEnd(f.clip) - EPS) {
      fail('BAD_TIME', `Split point ${at}s is not inside clip ${f.clip.id} (${f.clip.start}–${clipEnd(f.clip)}s).`);
    }
    const [, right] = splitClip(f.clip, at, st);
    f.track.clips.push(right);
    sortTrack(f.track);
    st.created.push(right.id);
  },

  'clip.remove': (st, op) => {
    const f = getClip(st, op.id);
    assertUnlocked(f.track);
    f.track.clips.splice(f.index, 1);
    if (op.ripple) shiftFrom(f.track, clipEnd(f.clip), -f.clip.duration);
  },

  'clip.duplicate': (st, op) => {
    const f = getClip(st, op.id);
    const target = op.trackId ? getTrack(st, op.trackId) : f.track;
    assertUnlocked(target);
    const copy = structuredClone(f.clip);
    copy.id = st.newClipId();
    copy.start = op.start !== undefined ? time(st, op.start, 'start') : clipEnd(f.clip);
    placeClip(st, target, copy, op.trackId || op.start !== undefined ? 'error' : 'ripple');
    st.created.push(copy.id);
  },

  'timeline.removeRange': (st, op) => {
    removeRange(st, time(st, op.start, 'start'), time(st, op.end, 'end'), op.ripple, op.trackIds);
  },

  'timeline.insertGap': (st, op) => {
    const at = time(st, op.at, 'at');
    const d = time(st, op.duration, 'duration');
    const tracks = op.trackIds ? op.trackIds.map((id) => getTrack(st, id)) : st.p.tracks.filter((t) => !t.locked);
    if (op.trackIds) tracks.forEach(assertUnlocked);
    for (const t of tracks) {
      st.created.push(...splitTrackAt(t, at, st));
      shiftFrom(t, at, d);
    }
    if (!op.trackIds) st.p.markers = st.p.markers.map((m) => (m.t >= at ? { ...m, t: m.t + d } : m));
  },

  'timeline.ripple': (st, op) => {
    const t = getTrack(st, op.trackId);
    assertUnlocked(t);
    const from = op.from !== undefined ? time(st, op.from, 'from') : 0;
    const clips = [...t.clips].sort((a, b) => a.start - b.start);
    let end = from;
    for (const c of clips) {
      const ce = clipEnd(c);
      if (ce <= from + EPS) continue;
      if (c.start >= from - EPS && c.start > end + EPS) c.start = end;
      end = Math.max(end, clipEnd(c));
    }
  },

  'timeline.removeSilences': (st, op) => {
    const analysed = st.p.tracks.some((t) => !t.locked && t.clips.some((c) => (c.type === 'video' || c.type === 'audio')
      && (!op.mediaIds || op.mediaIds.includes(c.mediaId)) && st.analysis[c.mediaId]));
    if (!analysed) fail('NOT_FOUND', 'No analysed media clips on the timeline.', 'Media is analysed on import (`lynk import`); re-run `lynk analyze <mediaId>` if analysis is missing.');
    const scan = scanSilences(st.p, st, { minDuration: op.minDuration, mediaIds: op.mediaIds });
    const ranges: [number, number][] = [];
    for (const s of scan.ranges) {
      // keep padding of air next to speech, but not at the clip boundaries
      const ts = s.start + (s.padStart ? op.padding : 0);
      const te = s.end - (s.padEnd ? op.padding : 0);
      if (te - ts > 1 / st.fps) ranges.push([snap(ts, st.fps), snap(te, st.fps)]);
    }
    const merged = mergeRanges(ranges);
    // music never votes, so an untranscribed voice-over is cut like music: say so before it is gone (if it can be heard)
    const cutTracks = op.trackIds ? op.trackIds.map((id) => getTrack(st, id)) : st.p.tracks.filter((t) => !t.locked);
    const music = cutTracks.filter((t) => !t.muted).flatMap((t) => t.clips).filter((c): c is AudioClip => c.type === 'audio'
      && !c.muted && c.volume > 0 && typeof c.duckUnderSpeech !== 'number'
      && !st.transcripts[c.mediaId]?.words.length && merged.some(([a, b]) => a < clipEnd(c) - EPS && b > c.start + EPS));
    for (let i = merged.length - 1; i >= 0; i--) removeRange(st, merged[i][0], merged[i][1], true, op.trackIds);
    st.silences ??= { cut: 0, blocked: [], music: [] };
    st.silences.cut += merged.length;
    st.silences.blocked.push(...scan.blocked);
    st.silences.music.push(...music.map((c) => ({ clipId: c.id, mediaId: c.mediaId })));
    for (const c of music) st.warnings.push(`${c.id} counts as music because it has no transcript; if it is speech, transcribe it and run removeSilences again (undo restores this cut).`);
    if (scan.blocked.length) {
      const named = idList(scan.blocked.map((b) => `${b.clipId} (${b.reason})`));
      st.warnings.push(`Some silences were not cut because another clip may be talking there: ${named}. Not analysed yet: run \`lynk analyze <mediaId>\`. Sound that is not speech (b-roll, ambience): mute that clip or set its volume to 0, then cut again.`);
    } else if (!scan.voters) {
      st.warnings.push('Nothing was cut: no audible clip counts as speech. Music never counts (audio clips without transcript words, and clips with duckUnderSpeech); transcribe a voice-over so its silences count.');
    } else if (!merged.length) {
      st.warnings.push(`No silences of at least ${op.minDuration}s were found where nobody talks.`);
    }
  },

  'timeline.removeWords': (st, op) => {
    const words = timelineWords(st.p, st.transcripts);
    if (!words.length) fail('NOT_FOUND', 'No transcript words on the timeline.', 'Transcribe first: `lynk transcribe <project> <mediaId>` (MCP: transcribe).');
    const wanted = new Set(op.wordIds);
    const hits = words.filter((w) => wanted.has(w.id));
    const missing = op.wordIds.filter((id) => !hits.some((h) => h.id === id));
    if (missing.length) fail('NOT_FOUND', `Words not on the timeline: ${missing.slice(0, 10).join(', ')}.`, 'Use word ids from `lynk context` (they must be inside a clip).');
    // contiguous words (adjacent in timeline order) merge into one range
    const idx = hits.map((h) => words.indexOf(h)).sort((a, b) => a - b);
    const ranges: [number, number][] = [];
    let runStart = idx[0];
    for (let k = 1; k <= idx.length; k++) {
      if (k < idx.length && idx[k] === idx[k - 1] + 1) continue;
      const first = words[runStart];
      const last = words[idx[k - 1]];
      // floor/ceil to the frame grid: a word shorter than a frame still cuts a frame
      const a = Math.max(0, Math.floor((first.start - op.padding) * st.fps + 1e-6) / st.fps);
      const b = Math.max(0, Math.ceil((last.end + op.padding) * st.fps - 1e-6) / st.fps);
      if (b - a <= EPS) st.warnings.push(`Nothing was cut for ${words.slice(runStart, idx[k - 1] + 1).map((w) => w.id).join(', ')}: the word has no duration.`);
      ranges.push([a, b]);
      runStart = idx[k];
    }
    const merged = mergeRanges(ranges);
    for (let i = merged.length - 1; i >= 0; i--) removeRange(st, merged[i][0], merged[i][1], true);
  },

  'captions.generate': (st, op) => {
    const preset = CAPTION_STYLE_PRESETS[op.preset];
    if (!preset) fail('NOT_FOUND', `Unknown caption preset "${op.preset}".`, `Presets: ${Object.keys(CAPTION_STYLE_PRESETS).join(', ')}.`);
    const words = timelineWords(st.p, st.transcripts, { mediaIds: op.mediaIds });
    if (!words.length) fail('NO_WORDS', 'No transcript words on the timeline to caption.', 'Transcribe first: `lynk transcribe <project> <mediaId>` (MCP: transcribe), or import subtitles with `lynk transcribe --from file.srt`.');
    let track = op.trackId ? getTrack(st, op.trackId) : st.p.tracks.find((t) => t.kind === 'visual' && t.name === 'Captions');
    if (!track) {
      track = { id: uniqueId(st.p, 't'), kind: 'visual', name: 'Captions', muted: false, hidden: false, locked: false, clips: [] };
      st.p.tracks.push(track);
      st.created.push(track.id);
    }
    assertUnlocked(track);
    if (op.replace) track.clips = track.clips.filter((c) => c.type !== 'captions');
    const style = { preset: op.preset, ...structuredClone(preset.style), ...(op.style ?? {}) } as Record<string, unknown>;
    const maxWords = op.maxWordsPerPage ?? (style.maxWordsPerPage as number | undefined) ?? 4;
    style.maxWordsPerPage = maxWords;
    const start = snap(words[0].start, st.fps);
    const end = Math.max(start + 1 / st.fps, snap(words[words.length - 1].end, st.fps));
    const rel = words.map((w) => ({ text: w.text, start: Math.max(0, w.start - start), end: Math.max(0, w.end - start), sourceWordId: w.id }));
    const clip = parseClip({ id: st.newClipId(), type: 'captions', start, duration: end - start, words: buildCaptionPages(rel, { maxWordsPerPage: maxWords }), style }, 'captions');
    const carved = op.trackId ? track.clips.filter((c) => c.start < clipEnd(clip) - EPS && clipEnd(c) > clip.start + EPS).map((c) => c.id) : [];
    placeClip(st, track, clip, 'overwrite');
    if (carved.length) st.warnings.push(`Captions were placed on ${track.id} over existing clips, which were cut or removed: ${carved.join(', ')}.`);
    st.created.push(clip.id);
  },

  'captions.editWord': (st, op) => {
    const f = getClip(st, op.clipId);
    if (f.clip.type !== 'captions') fail('INVALID', `Clip ${op.clipId} is a ${f.clip.type} clip, not captions.`);
    assertUnlocked(f.track);
    const w = f.clip.words[op.index];
    if (!w) fail('NOT_FOUND', `Caption word index ${op.index} out of range (0–${f.clip.words.length - 1}).`);
    if (op.text !== undefined) {
      if (!op.text.trim()) { f.clip.words.splice(op.index, 1); return; }
      w.text = op.text;
    }
    // clip-relative seconds; words stay in order, or the pager loses every later word
    const dur = f.clip.duration;
    const prev = f.clip.words[op.index - 1];
    const next = f.clip.words[op.index + 1];
    const start = op.start === undefined ? w.start : Math.min(dur, Math.max(0, op.start));
    if (prev && start < prev.start - EPS) fail('BAD_TIME', `Word ${op.index} cannot start (${start}s) before word ${op.index - 1} (${prev.start}s).`, 'start/end are clip-relative seconds (0 = clip start), not timeline seconds.', 'start');
    if (next && start > next.start + EPS) fail('BAD_TIME', `Word ${op.index} cannot start (${start}s) after word ${op.index + 1} (${next.start}s).`, 'start/end are clip-relative seconds (0 = clip start), not timeline seconds.', 'start');
    w.start = start;
    w.end = Math.min(dur, Math.max(start, op.end ?? w.end));
  },

  'captions.setStyle': (st, op) => {
    const f = getClip(st, op.clipId);
    if (f.clip.type !== 'captions') fail('INVALID', `Clip ${op.clipId} is not a captions clip.`);
    assertUnlocked(f.track);
    let style = { ...f.clip.style } as Record<string, unknown>;
    if (op.preset) {
      const preset = CAPTION_STYLE_PRESETS[op.preset];
      if (!preset) fail('NOT_FOUND', `Unknown caption preset "${op.preset}".`, `Presets: ${Object.keys(CAPTION_STYLE_PRESETS).join(', ')}.`);
      style = { preset: op.preset, ...structuredClone(preset.style) };
    }
    deepMerge(style, op.style ?? {}, 'style');
    f.track.clips[f.index] = parseClip({ ...f.clip, style }, '');
  },

  'transcript.editWord': (st, op) => {
    const tr = editableTranscript(st, op.mediaId);
    const w = tr.words.find((x) => x.id === op.wordId);
    if (!w) fail('NOT_FOUND', `Word ${op.wordId} not in transcript of ${op.mediaId}.`);
    w.text = op.text;
  },

  'transcript.replace': (st, op) => {
    const tr = editableTranscript(st, op.mediaId);
    const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');
    const find = op.find.trim().split(/\s+/).map(norm);
    const repl = op.replace.trim().split(/\s+/);
    let count = 0;
    for (let i = 0; i + find.length <= tr.words.length; i++) {
      if (!find.every((f, k) => norm(tr.words[i + k].text) === f)) continue;
      const trailing = /[^\p{L}\p{N}']+$/u.exec(tr.words[i + find.length - 1].text)?.[0] ?? '';
      for (let k = 0; k < find.length; k++) {
        const w = tr.words[i + k];
        if (find.length === repl.length) w.text = repl[k];
        else w.text = k === 0 ? op.replace.trim() : '';
      }
      // the first word holds the whole replacement when the word counts differ
      const carrier = find.length === repl.length ? find.length - 1 : 0;
      if (trailing && !/[^\p{L}\p{N}']$/u.test(tr.words[i + carrier].text)) tr.words[i + carrier].text += trailing;
      count++;
      if (!op.all) break;
      i += find.length - 1;
    }
    if (!count) st.warnings.push(`"${op.find}" not found in transcript of ${op.mediaId}.`);
  },

  'keyframe.set': (st, op) => {
    const f = getClip(st, op.clipId);
    if (!('keyframes' in f.clip)) fail('INVALID', `Clip ${op.clipId} (${f.clip.type}) has no keyframes.`);
    assertUnlocked(f.track);
    setKeyframe(st, f.clip, op.property, time(st, op.t, 't'), op.value, op.easing ?? 'easeInOut');
  },

  'keyframe.remove': (st, op) => {
    const f = getClip(st, op.clipId);
    if (!('keyframes' in f.clip)) fail('INVALID', `Clip ${op.clipId} has no keyframes.`);
    assertUnlocked(f.track);
    const kfs = f.clip.keyframes as Record<string, Keyframe[]>;
    if (op.t === undefined) delete kfs[op.property];
    else {
      const t = time(st, op.t, 't');
      kfs[op.property] = (kfs[op.property] ?? []).filter((k) => Math.abs(k.t - t) > 1 / (2 * st.fps));
    }
  },

  'animation.add': (st, op) => {
    const f = getClip(st, op.clipId);
    if (!('animations' in f.clip)) fail('INVALID', `Clip ${op.clipId} (${f.clip.type}) cannot be animated.`);
    assertUnlocked(f.track);
    const kind = presetKind(op.animation.preset);
    f.clip.animations = f.clip.animations.filter((a) => (kind === 'loop' ? a.preset !== op.animation.preset : presetKind(a.preset) !== kind));
    f.clip.animations.push(op.animation);
  },

  'animation.remove': (st, op) => {
    const f = getClip(st, op.clipId);
    if (!('animations' in f.clip)) fail('INVALID', `Clip ${op.clipId} cannot be animated.`);
    assertUnlocked(f.track);
    f.clip.animations = op.preset ? f.clip.animations.filter((a) => a.preset !== op.preset) : [];
  },

  'transition.set': (st, op) => {
    const f = getClip(st, op.clipId);
    if (!('transitionIn' in f.clip) && f.clip.type === 'audio') fail('INVALID', 'Audio clips use fadeIn/fadeOut instead of transitions.');
    assertUnlocked(f.track);
    const clip = f.clip as Exclude<Clip, { type: 'audio' }>;
    if (op.transition === null) { delete clip.transitionIn; return; }
    if (!['fadeBlack', 'fadeWhite'].includes(op.transition.type)) {
      const prev = f.track.clips.find((c) => Math.abs(clipEnd(c) - clip.start) < 1 / (2 * st.fps));
      if (!prev) fail('NO_ADJACENT_CLIP', `A ${op.transition.type} needs a clip ending exactly at ${clip.start}s on the same track.`, 'Move the clips together (clip.move) or use type "fadeBlack".');
    }
    if (op.transition.duration > clip.duration) fail('BAD_TIME', 'Transition is longer than the clip.');
    clip.transitionIn = op.transition;
  },

  'template.apply': (st, op) => {
    const info = TEMPLATES[op.template];
    if (!info) fail('NOT_FOUND', `Unknown template "${op.template}".`, `Templates: ${Object.keys(TEMPLATES).join(', ')}.`);
    const start = op.start !== undefined ? time(st, op.start, 'start') : 0;
    let duration = op.duration !== undefined ? time(st, op.duration, 'duration') : info.defaultDuration;
    if (!duration) duration = Math.max(1, projectDuration(st.p) - start);
    const parts = expandTemplate(op.template, op.params, st.p, start, duration);
    if ('error' in parts) fail('INVALID', parts.error, `Params: ${JSON.stringify(info.params)}`);
    let minIndex = 1;
    for (const part of parts) {
      const clip = parseClip({ ...part.clip, id: st.newClipId() }, `template.${part.role}`);
      snapClip(clip, st.fps);
      let ti = st.p.tracks.findIndex((t, i) => i >= minIndex && t.kind === 'visual' && !t.locked && t.name !== 'Captions' && overlaps(t, clip.start, clipEnd(clip)).length === 0);
      if (ti < 0) {
        const captionsIdx = st.p.tracks.findIndex((t) => t.name === 'Captions');
        ti = captionsIdx >= minIndex ? captionsIdx : st.p.tracks.length;
        const id = uniqueId(st.p, 't');
        st.p.tracks.splice(ti, 0, { id, kind: 'visual', name: `${op.template}`, muted: false, hidden: false, locked: false, clips: [] });
        st.created.push(id);
      }
      placeClip(st, st.p.tracks[ti], clip, 'error');
      st.created.push(clip.id);
      minIndex = ti + 1;
    }
  },

  'marker.add': (st, op) => {
    const id = op.id ?? uniqueId(st.p, 'mk');
    if (op.id && idTaken(st.p, op.id)) fail('DUPLICATE_ID', `Id ${op.id} already exists.`);
    st.p.markers.push({ id, t: time(st, op.t, 't'), label: op.label, kind: op.kind, ...(op.color ? { color: op.color } : {}) });
    st.p.markers.sort((a, b) => a.t - b.t);
    st.created.push(id);
  },

  'marker.remove': (st, op) => {
    if (!st.p.markers.some((m) => m.id === op.id)) fail('NOT_FOUND', `Marker ${op.id} not found.`);
    st.p.markers = st.p.markers.filter((m) => m.id !== op.id);
  },
};

function editableTranscript(st: State, mediaId: string): Transcript {
  const tr = st.transcripts[mediaId];
  if (!tr) fail('NOT_FOUND', `No transcript for ${mediaId}.`, 'Transcribe first: `lynk transcribe <project> <mediaId>`.');
  if (!st.changedTranscripts.has(mediaId)) {
    // A transcript is flat (scalars and a list of flat words), so this copies all of it, about ten times
    // faster than structuredClone: an edit in a 6,000-word transcript copies it each time.
    st.transcripts[mediaId] = { ...tr, words: tr.words.map((w) => ({ ...w })) };
    st.changedTranscripts.add(mediaId);
  }
  return st.transcripts[mediaId];
}

/** Preset and scene names are plain strings in the schema; an unknown one would silently render a default. */
function checkNames(c: Clip) {
  if (c.type === 'text' || c.type === 'captions') {
    const preset = c.style.preset;
    if (typeof preset === 'string' && !TEXT_STYLE_PRESETS[preset] && !CAPTION_STYLE_PRESETS[preset]) {
      const own = Object.keys(c.type === 'text' ? TEXT_STYLE_PRESETS : CAPTION_STYLE_PRESETS);
      fail('INVALID', `Clip ${c.id}: unknown style preset "${preset}".`, `${c.type === 'text' ? 'Text' : 'Caption'} style presets: ${own.join(', ')}.`, 'clip.style.preset');
    }
  }
  if (c.type === 'three' && c.scene.startsWith('builtin:') && !BUILTIN_SCENES[c.scene]) {
    fail('NOT_FOUND', `Clip ${c.id}: unknown built-in scene "${c.scene}".`, `Built-in scenes: ${Object.keys(BUILTIN_SCENES).join(', ')}; or a project file like "scenes/logo.js".`, 'clip.scene');
  }
}

/** Whole-project invariants checked after every op. */
export function checkIntegrity(p: Project) {
  const fps = p.settings.fps;
  const ids = new Set<string>();
  for (const t of p.tracks) {
    if (ids.has(t.id)) fail('DUPLICATE_ID', `Duplicate id ${t.id}.`);
    ids.add(t.id);
    let prevEnd = -Infinity;
    let prevId = '';
    for (const c of t.clips) {
      if (ids.has(c.id)) fail('DUPLICATE_ID', `Duplicate id ${c.id}.`);
      ids.add(c.id);
      if ((c.type === 'audio') !== (t.kind === 'audio')) {
        fail('WRONG_TRACK_KIND', `A ${c.type} clip (${c.id}) cannot be on ${t.kind} track ${t.id}.`, c.type === 'audio' ? 'Put audio clips on an audio track.' : 'Put visual clips on a visual track (video clips keep their sound there).');
      }
      if (c.start < prevEnd - 1e-6) {
        fail('CLIP_OVERLAP', `Clips ${prevId} and ${c.id} overlap on track ${t.id}.`, 'Use another track, or mode: "overwrite" | "ripple".');
      }
      prevEnd = clipEnd(c);
      prevId = c.id;
      checkNames(c);
      if ('mediaId' in c) {
        const m = p.media.find((x) => x.id === c.mediaId);
        if (!m) fail('NOT_FOUND', `Clip ${c.id} references unknown media ${c.mediaId}.`, `Media: ${p.media.map((x) => x.id).join(', ') || 'none'}.`);
        if (c.type === 'image' && m.kind !== 'image') fail('INVALID', `Image clip ${c.id} needs image media, got ${m.kind}.`);
        if (c.type === 'video' && m.kind !== 'video') fail('INVALID', `Video clip ${c.id} needs video media, got ${m.kind}.`, m.kind === 'image' ? 'Use type "image".' : 'Use type "audio" on an audio track.');
        if (c.type === 'audio' && !m.probe.hasAudio) fail('INVALID', `Media ${m.id} has no audio stream.`);
        if ((c.type === 'video' || c.type === 'audio') && m.probe.duration > 0) {
          const need = c.in + c.duration * c.speed;
          if (need > m.probe.duration + 1 / fps + 1e-6) {
            const max = Math.max(0, (m.probe.duration - c.in) / c.speed);
            fail('SOURCE_RANGE', `Clip ${c.id} needs source up to ${need.toFixed(3)}s but ${m.id} is ${m.probe.duration.toFixed(3)}s long.`, `At in=${c.in.toFixed(3)} the longest duration is ${max.toFixed(3)}s.`);
          }
        }
      }
    }
  }
}
