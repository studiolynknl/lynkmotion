/**
 * Pure maths behind clip.place and clip.align: where a clip has to go, as transform values.
 * The handlers in apply.ts decide whether those land in base values or keyframes.
 */
import { interpolateKeyframes } from '../animation-math.ts';
import { defaultX, defaultY, evaluateClip } from '../evaluate/evaluate.ts';
import { clipViewport, intrinsicSize, mediaSize, nodeBox, sizeFor, sourceDisplaySize, type Point, type Rect } from '../geometry.ts';
import type { ImageClip, MediaAsset, Project, VideoClip, VisualClip } from '../types.ts';

export type Region = 'top-left' | 'top' | 'top-right' | 'left' | 'center' | 'right' | 'bottom-left' | 'bottom' | 'bottom-right';
export type TransformProp = 'x' | 'y' | 'scale' | 'scaleX' | 'scaleY' | 'rotation';
export type TransformValues = Partial<Record<TransformProp, number>>;
export type PlaceTarget =
  | 'fill'
  | 'fit'
  | { box: Rect; align: Region }
  | { region: Region; size: number; margin: number };
export type AlignEdge = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom';

export interface Placement {
  set: { fit: 'cover' | 'contain' };
  transform: TransformValues;
  /** fill/fit: drop x and y (and their keyframes) so the clip sits at the viewport centre. */
  clearPosition: boolean;
}

/** Horizontal and vertical position (0, 0.5 or 1) a region name stands for. */
function regionFactors(r: Region): [number, number] {
  const fx = r.endsWith('left') ? 0 : r.endsWith('right') ? 1 : 0.5;
  const fy = r.startsWith('top') ? 0 : r.startsWith('bottom') ? 1 : 0.5;
  return [fx, fy];
}

const round = (v: number, step: number) => Math.round(v / step) * step;

/**
 * Transform values that put a video or image clip where `to` says. `rotation` is the clip's
 * rotation at the moment being placed; the box is positioned by its rotated bounds.
 */
export function placeTransform(project: Project, clip: VideoClip | ImageClip, media: MediaAsset, to: PlaceTarget, rotation = clip.transform.rotation): Placement {
  if (to === 'fill' || to === 'fit') {
    return { set: { fit: to === 'fill' ? 'cover' : 'contain' }, transform: { scale: 1, scaleX: 1, scaleY: 1 }, clearPosition: true };
  }
  const area = clipViewport(project, clip);
  const src = sourceDisplaySize(media);
  const { w, h } = sizeFor(src.width, src.height, { fit: 'contain', crop: clip.crop }, area);
  let box: Rect;
  let align: Region;
  if ('box' in to) {
    box = to.box;
    align = to.align;
  } else {
    const bw = to.size * area.width;
    const bh = (bw * h) / w;
    const m = to.margin * area.width;
    const [fx, fy] = regionFactors(to.region);
    const x = fx === 0 ? area.x + m : fx === 1 ? area.x + area.width - m - bw : area.x + (area.width - bw) / 2;
    const y = fy === 0 ? area.y + m : fy === 1 ? area.y + area.height - m - bh : area.y + (area.height - bh) / 2;
    box = { x, y, width: bw, height: bh };
    align = 'center';
  }
  const s = Math.min(box.width / w, box.height / h);
  const [fx, fy] = regionFactors(align);
  const cx = box.x + (box.width - w * s) * fx + (w * s) / 2;
  const cy = box.y + (box.height - h * s) * fy + (h * s) / 2;
  // Where the anchor sits relative to the rotated bounds' centre.
  const b = nodeBox({ x: 0, y: 0, scaleX: s, scaleY: s, rotation, anchorX: clip.transform.anchorX, anchorY: clip.transform.anchorY }, w, h).bounds;
  return {
    set: { fit: 'contain' },
    transform: { x: round(cx - (b.x + b.width / 2), 0.01), y: round(cy - (b.y + b.height / 2), 0.01), scale: round(s, 1e-5), scaleX: 1, scaleY: 1 },
    clearPosition: false,
  };
}

/** A transform property at clip-local time `lt`, from keyframes or the base value (no presets). */
export function transformValueAt(project: Project, clip: VisualClip, prop: TransformProp, lt: number): number {
  const kfs = clip.keyframes?.[prop];
  const tr = clip.transform;
  const base = prop === 'x' ? tr.x ?? defaultX(project, clip) : prop === 'y' ? tr.y ?? defaultY(project, clip) : tr[prop];
  return (kfs?.length ? interpolateKeyframes(kfs, lt) : undefined) ?? base;
}

/**
 * The x or y that lines `edge` of the clip's box (at timeline time `t`) up with the same edge
 * of `target`. Null when core cannot know the clip's size (text, captions).
 */
export function alignTransform(project: Project, clip: VisualClip, edge: AlignEdge, target: Rect, t: number): { x?: number; y?: number } | null {
  const node = evaluateClip(project, clip, t);
  const size = intrinsicSize(project, clip, node);
  if (!size) return null;
  const b = nodeBox(node, size.w, size.h).bounds;
  const lt = t - clip.start;
  if (edge === 'left' || edge === 'hcenter' || edge === 'right') {
    const f = edge === 'left' ? 0 : edge === 'right' ? 1 : 0.5;
    const dx = target.x + target.width * f - (b.x + b.width * f);
    return { x: round(transformValueAt(project, clip, 'x', lt) + dx, 0.01) };
  }
  const f = edge === 'top' ? 0 : edge === 'bottom' ? 1 : 0.5;
  const dy = target.y + target.height * f - (b.y + b.height * f);
  return { y: round(transformValueAt(project, clip, 'y', lt) + dy, 0.01) };
}

/**
 * Transform that puts source point `focus` (display pixels of the media) at the centre of a
 * cover-fitted clip's viewport at scale `zoom`, clamped so the viewport stays covered.
 * Assumes rotation 0; scaleX/scaleY are taken from the clip.
 */
export function focusTransform(project: Project, clip: VideoClip | ImageClip, media: MediaAsset, focus: Point, zoom: number): { x: number; y: number; scale: number } {
  const vp = clipViewport(project, clip);
  const { w, h, crop } = mediaSize(project, clip, media);
  const tr = clip.transform;
  const sx = zoom * tr.scaleX;
  const sy = zoom * tr.scaleY;
  const u = ((focus.x - crop.sx) * w) / crop.sw;
  const v = ((focus.y - crop.sy) * h) / crop.sh;
  const clamp = (val: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, val)));
  // Left edge = x − anchorX·w·sx must stay ≤ vp.x; right edge = x + (1 − anchorX)·w·sx ≥ vp.x + vp.width.
  const x = clamp(vp.x + vp.width / 2 - (u - tr.anchorX * w) * sx, vp.x + vp.width - (1 - tr.anchorX) * w * sx, vp.x + tr.anchorX * w * sx);
  const y = clamp(vp.y + vp.height / 2 - (v - tr.anchorY * h) * sy, vp.y + vp.height - (1 - tr.anchorY) * h * sy, vp.y + tr.anchorY * h * sy);
  return { x: round(x, 0.01), y: round(y, 0.01), scale: zoom };
}

/** The source point (display pixels) at the centre of the clip's viewport at clip-local time `lt`. */
export function framingCentre(project: Project, clip: VideoClip | ImageClip, media: MediaAsset, lt: number): Point {
  const vp = clipViewport(project, clip);
  const { w, h, crop } = mediaSize(project, clip, media);
  const tr = clip.transform;
  const scale = transformValueAt(project, clip, 'scale', lt);
  const sx = scale * transformValueAt(project, clip, 'scaleX', lt);
  const sy = scale * transformValueAt(project, clip, 'scaleY', lt);
  const u = (vp.x + vp.width / 2 - transformValueAt(project, clip, 'x', lt)) / sx + tr.anchorX * w;
  const v = (vp.y + vp.height / 2 - transformValueAt(project, clip, 'y', lt)) / sy + tr.anchorY * h;
  return { x: crop.sx + (u * crop.sw) / w, y: crop.sy + (v * crop.sh) / h };
}
