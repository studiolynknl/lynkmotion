/**
 * Maths for the viewer's transform handles, in project pixels. Pure functions, so the
 * gestures can be tested without a browser. The viewer turns their output into ops.
 */
import { sizeFor, type Point, type Rect } from '@lynkmotion/core';

export type Handle = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw' | 'rotate';
export type TransformKey = 'x' | 'y' | 'scale' | 'scaleX' | 'scaleY' | 'rotation';
export type TransformValues = Partial<Record<TransformKey, number>>;

/** The clip's transform when the gesture started, and its unscaled size `w`×`h`. */
export interface DragStart {
  x: number; y: number; scale: number; scaleX: number; scaleY: number; rotation: number;
  anchorX: number; anchorY: number; w: number; h: number;
}

const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Handle positions for a box's corners (TL, TR, BR, BL); the rotate handle sits `rotateOffset` outside the top edge. */
export function handlePoints(corners: readonly [Point, Point, Point, Point], rotateOffset = 40): Record<Exclude<Handle, 'move'>, Point> {
  const [nw, ne, se, sw] = corners;
  const n = mid(nw, ne);
  const s = mid(sw, se);
  const len = Math.hypot(n.x - s.x, n.y - s.y) || 1;
  const rotate = { x: n.x + ((n.x - s.x) / len) * rotateOffset, y: n.y + ((n.y - s.y) / len) * rotateOffset };
  return { nw, ne, se, sw, n, s, e: mid(ne, se), w: mid(nw, sw), rotate };
}

const AXES: Record<Exclude<Handle, 'move' | 'rotate'>, [number, number]> = {
  n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0], ne: [1, -1], nw: [-1, -1], se: [1, 1], sw: [-1, 1],
};
const MIN_FACTOR = 0.01;

/**
 * New transform values for dragging `handle` from `from` to `to`. Corners scale uniformly
 * (Shift: width and height separately), edges stretch one axis, `rotate` turns around the anchor
 * (Shift: 15° steps). Scaling is around the anchor; Alt keeps the opposite corner or edge in place.
 * Only the changed properties are returned.
 */
export function dragTransform(start: DragStart, handle: Handle, from: Point, to: Point, mods: { shift: boolean; alt: boolean }): TransformValues {
  if (handle === 'move') return { x: start.x + to.x - from.x, y: start.y + to.y - from.y };
  const a = (start.rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  if (handle === 'rotate') {
    const delta = (Math.atan2(to.y - start.y, to.x - start.x) - Math.atan2(from.y - start.y, from.x - start.x)) * (180 / Math.PI);
    let r = start.rotation + delta;
    r = ((((r + 180) % 360) + 360) % 360) - 180;
    if (mods.shift) r = Math.round(r / 15) * 15;
    return { rotation: Math.round(r * 100) / 100 };
  }
  // Pointer delta in the box's own (unrotated) axes.
  const ddx = to.x - from.x;
  const ddy = to.y - from.y;
  const lx = ddx * cos + ddy * sin;
  const ly = -ddx * sin + ddy * cos;
  const sx = start.scale * start.scaleX;
  const sy = start.scale * start.scaleY;
  // Edges in local coordinates relative to the anchor point.
  const left = -start.anchorX * start.w * sx;
  const right = (1 - start.anchorX) * start.w * sx;
  const top = -start.anchorY * start.h * sy;
  const bottom = (1 - start.anchorY) * start.h * sy;
  const [hx, hy] = AXES[handle];
  // Distance from the fixed point (anchor, or the opposite side with Alt) to the dragged side.
  const span = (moving: number, opposite: number) => (mods.alt ? moving - opposite : moving);
  const factor = (moving: number, opposite: number, d: number) => {
    const s = span(moving, opposite);
    if (Math.abs(s) < 1e-9) return 1;
    return Math.max(MIN_FACTOR, (s + d) / s);
  };
  let fx = hx === 0 ? 1 : hx > 0 ? factor(right, left, lx) : factor(left, right, lx);
  let fy = hy === 0 ? 1 : hy > 0 ? factor(bottom, top, ly) : factor(top, bottom, ly);
  const corner = hx !== 0 && hy !== 0;
  const out: TransformValues = {};
  if (corner && !mods.shift) {
    // Uniform: project the dragged corner onto the diagonal from the fixed point.
    const cx = hx > 0 ? right : left;
    const cy = hy > 0 ? bottom : top;
    const ox = mods.alt ? (hx > 0 ? left : right) : 0;
    const oy = mods.alt ? (hy > 0 ? top : bottom) : 0;
    const vx = cx - ox;
    const vy = cy - oy;
    const len2 = vx * vx + vy * vy;
    const f = len2 < 1e-9 ? 1 : Math.max(MIN_FACTOR, ((vx + lx) * vx + (vy + ly) * vy) / len2);
    fx = f;
    fy = f;
    out.scale = round(start.scale * f, 1e-4);
  } else {
    if (hx !== 0) out.scaleX = round(start.scaleX * fx, 1e-4);
    if (hy !== 0) out.scaleY = round(start.scaleY * fy, 1e-4);
  }
  if (mods.alt) {
    // Move the anchor so the opposite side stays where it was.
    const ax = hx === 0 ? 0 : hx > 0 ? -left * (fx - 1) : -right * (fx - 1);
    const ay = hy === 0 ? 0 : hy > 0 ? -top * (fy - 1) : -bottom * (fy - 1);
    out.x = round(start.x + ax * cos - ay * sin, 0.01);
    out.y = round(start.y + ax * sin + ay * cos, 0.01);
  }
  return out;
}

const round = (v: number, step: number) => Math.round(v / step) * step;

/**
 * Snap a box's left/centre/right and top/middle/bottom to the nearest target line within
 * `threshold`. Returns the shift to apply and the guide lines to draw.
 */
export function snap(bounds: Rect, targets: { x: number[]; y: number[] }, threshold: number): { dx: number; dy: number; guides: { x?: number; y?: number } } {
  const best = (lines: number[], ts: number[]) => {
    let d = 0;
    let at: number | undefined;
    let dist = threshold + 1e-9;
    for (const t of ts) for (const l of lines) if (Math.abs(t - l) <= dist) [d, at, dist] = [t - l, t, Math.abs(t - l)];
    return { d, at };
  };
  const bx = best([bounds.x, bounds.x + bounds.width / 2, bounds.x + bounds.width], targets.x);
  const by = best([bounds.y, bounds.y + bounds.height / 2, bounds.y + bounds.height], targets.y);
  const guides: { x?: number; y?: number } = {};
  if (bx.at !== undefined) guides.x = bx.at;
  if (by.at !== undefined) guides.y = by.at;
  return { dx: bx.d, dy: by.d, guides };
}

/**
 * One op batch for a gesture: `keyframe.set` at the clip-local time for properties that have
 * keyframes (as the Inspector does), `clip.update` of the transform for the rest.
 */
export function gestureOps(clip: { id: string; keyframes?: Partial<Record<string, readonly unknown[]>> }, values: TransformValues, localTime: number): Record<string, unknown>[] {
  const ops: Record<string, unknown>[] = [];
  const base: Record<string, number> = {};
  for (const [k, v] of Object.entries(values) as [TransformKey, number | undefined][]) {
    if (v === undefined) continue;
    if (clip.keyframes?.[k]?.length) ops.push({ op: 'keyframe.set', clipId: clip.id, property: k, t: localTime, value: v });
    else base[k] = v;
  }
  if (Object.keys(base).length) ops.push({ op: 'clip.update', id: clip.id, set: { transform: base } });
  return ops;
}

/**
 * Limit a move of a box that covers `viewport` so it keeps covering it. An axis on which the
 * box does not cover the viewport is left free.
 */
export function panClamp(box: Rect, viewport: Rect, dx: number, dy: number): { dx: number; dy: number } {
  const clamp = (d: number, start: number, size: number, vStart: number, vSize: number) => {
    const lo = vStart + vSize - (start + size);
    const hi = vStart - start;
    if (lo > hi + 1e-6) return d;
    return Math.min(hi, Math.max(lo, d)) + 0;
  };
  return { dx: clamp(dx, box.x, box.width, viewport.x, viewport.width), dy: clamp(dy, box.y, box.height, viewport.y, viewport.height) };
}

export interface Crop { top: number; right: number; bottom: number; left: number }
export type Fit = 'cover' | 'contain' | 'fill' | 'none';

/** A transform gesture's start, plus what a crop needs: the clip's crop and fit, the source's display size and the viewport. */
export interface CropStart extends DragStart {
  crop: Crop; fit: Fit; source: { width: number; height: number }; viewport: Rect;
}

/** The kept part of the source is never cut below this fraction of its width or height. */
const MIN_KEEP = 0.02;

/**
 * Crop by dragging `handle` (an edge or corner) from `from` to `to`. Returns the new crop and
 * the scale and position that keep the remaining picture exactly where it was on screen:
 * `cover`/`contain` re-fit the cropped source, so the scale compensates for that.
 * Not meaningful for `fit: "fill"`, which stretches the crop to the viewport.
 */
export function cropDrag(start: CropStart, handle: Exclude<Handle, 'move' | 'rotate'>, from: Point, to: Point): { crop: Crop; x: number; y: number; scale: number } {
  const { width: SW, height: SH } = start.source;
  const before = sizeFor(SW, SH, { fit: start.fit, crop: start.crop }, start.viewport);
  const k0 = before.w / before.crop.sw;
  const a = (start.rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  // Pointer delta in the box's own axes, then in source pixels.
  const ddx = to.x - from.x;
  const ddy = to.y - from.y;
  const du = (ddx * cos + ddy * sin) / (k0 * start.scale * start.scaleX || 1);
  const dv = (-ddx * sin + ddy * cos) / (k0 * start.scale * start.scaleY || 1);
  const [hx, hy] = AXES[handle];
  const c = { ...start.crop };
  const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
  if (hx < 0) c.left = r4(Math.min(1 - c.right - MIN_KEEP, Math.max(0, c.left + du / SW)));
  if (hx > 0) c.right = r4(Math.min(1 - c.left - MIN_KEEP, Math.max(0, c.right - du / SW)));
  if (hy < 0) c.top = r4(Math.min(1 - c.bottom - MIN_KEEP, Math.max(0, c.top + dv / SH)));
  if (hy > 0) c.bottom = r4(Math.min(1 - c.top - MIN_KEEP, Math.max(0, c.bottom - dv / SH)));
  const after = sizeFor(SW, SH, { fit: start.fit, crop: c }, start.viewport);
  const k1 = after.w / after.crop.sw;
  const scale = start.scale * (k0 / k1);
  // A source point inside the kept part (its centre) must land where it was drawn before.
  const u = after.crop.sx + after.crop.sw / 2;
  const v = after.crop.sy + after.crop.sh / 2;
  const world = (k: number, w: number, h: number, sx: number, sy: number, s: number, x: number, y: number) => {
    const lx = ((u - sx) * k - start.anchorX * w) * s * start.scaleX;
    const ly = ((v - sy) * k - start.anchorY * h) * s * start.scaleY;
    return { x: x + lx * cos - ly * sin, y: y + lx * sin + ly * cos };
  };
  const was = world(k0, before.w, before.h, before.crop.sx, before.crop.sy, start.scale, start.x, start.y);
  const off = world(k1, after.w, after.h, after.crop.sx, after.crop.sy, scale, 0, 0);
  return { crop: c, x: round(was.x - off.x, 0.01), y: round(was.y - off.y, 0.01), scale: round(scale, 1e-5) };
}
