/**
 * Where clips are drawn, in project pixels. The compositor, the studio's handles, the
 * placement ops and the LLM context all use these functions, so they always agree.
 */
import { evaluateClip } from './evaluate/evaluate.ts';
import type { RenderNode } from './evaluate/types.ts';
import { clipEnd } from './project.ts';
import type { ImageClip, MediaAsset, Project, VideoClip, VisualClip } from './types.ts';

export interface Point { x: number; y: number }
export interface Rect { x: number; y: number; width: number; height: number }
export type Quad = [Point, Point, Point, Point];
export interface Box { corners: Quad; bounds: Rect }

/** Width and height of a media item as it is displayed (rotation metadata already applied by probe). */
export function sourceDisplaySize(media: MediaAsset): { width: number; height: number } {
  const { width, height } = media.probe;
  if (!width || !height) throw new Error(`media ${media.id} has no size`);
  return { width, height };
}

/** The rectangle a clip is drawn into: its viewport, or the whole frame. */
export function clipViewport(project: Project, clip: VisualClip): Rect {
  if (clip.viewport) return { ...clip.viewport };
  return { x: 0, y: 0, width: project.settings.width, height: project.settings.height };
}

/**
 * Unscaled drawn size of a video or image clip (before its transform), and the part of the
 * source it shows, in display pixels of the source.
 */
export function mediaSize(project: Project, clip: VideoClip | ImageClip, media: MediaAsset): { w: number; h: number; crop: { sx: number; sy: number; sw: number; sh: number } } {
  const src = sourceDisplaySize(media);
  return sizeFor(src.width, src.height, clip, clipViewport(project, clip));
}

/**
 * The same calculation for a source of any size (the compositor draws proxies and decoded
 * frames whose pixel size differs from the display size; `fit: "none"` still uses `display`).
 */
export function sizeFor(width: number, height: number, clip: Pick<VideoClip, 'fit' | 'crop'>, viewport: Rect, display?: { width: number; height: number }) {
  const c = clip.crop;
  const sx = c ? width * c.left : 0;
  const sy = c ? height * c.top : 0;
  const sw = Math.max(1e-6, c ? width * (1 - c.left - c.right) : width);
  const sh = Math.max(1e-6, c ? height * (1 - c.top - c.bottom) : height);
  let w: number;
  let h: number;
  if (clip.fit === 'cover' || clip.fit === 'contain') {
    const s = clip.fit === 'cover' ? Math.max(viewport.width / sw, viewport.height / sh) : Math.min(viewport.width / sw, viewport.height / sh);
    w = sw * s;
    h = sh * s;
  } else if (clip.fit === 'fill') {
    w = viewport.width;
    h = viewport.height;
  } else {
    const k = display ? display.width / width : 1;
    w = sw * k;
    h = sh * k;
  }
  return { w, h, crop: { sx, sy, sw, sh } };
}

/** Corners of a w×h box placed by an evaluated node (position, scale, rotation, anchor). */
export function nodeBox(node: Pick<RenderNode, 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotation' | 'anchorX' | 'anchorY'>, w: number, h: number): Box {
  const a = (node.rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const pt = (u: number, v: number): Point => {
    const lx = (u - node.anchorX * w) * node.scaleX;
    const ly = (v - node.anchorY * h) * node.scaleY;
    return { x: node.x + lx * cos - ly * sin, y: node.y + lx * sin + ly * cos };
  };
  const corners: Quad = [pt(0, 0), pt(w, 0), pt(w, h), pt(0, h)];
  return { corners, bounds: boundsOf(corners) };
}

export function boundsOf(points: readonly Point[]): Rect {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Unscaled size of clips whose size core knows; null for text and captions (font measurement). */
export function intrinsicSize(project: Project, clip: VisualClip, node: RenderNode): { w: number; h: number } | null {
  switch (clip.type) {
    case 'video':
    case 'image': {
      const media = project.media.find((m) => m.id === clip.mediaId);
      if (!media?.probe.width || !media.probe.height) return null;
      const s = mediaSize(project, clip, media);
      return { w: s.w, h: s.h };
    }
    case 'shape':
      return { w: node.width ?? clip.width, h: node.height ?? clip.height };
    case 'three':
      return { w: project.settings.width, h: project.settings.height };
    default:
      return null;
  }
}

/**
 * Where a clip is drawn at timeline time `t` (clamped into the clip), with keyframes,
 * animation presets and transitions applied. Null when core cannot know its size.
 */
export function clipBox(project: Project, clip: VisualClip, t: number): Box | null {
  const tt = Math.min(Math.max(t, clip.start), Math.max(clip.start, clipEnd(clip) - 1e-4));
  const node = evaluateClip(project, clip, tt);
  const size = intrinsicSize(project, clip, node);
  if (!size) return null;
  return nodeBox(node, size.w, size.h);
}

function pointInQuad(p: Point, q: Quad): boolean {
  // A box without area (a clip scaled to 0) contains nothing.
  const area = q.reduce((s, a, i) => { const b = q[(i + 1) % 4]; return s + a.x * b.y - b.x * a.y; }, 0) / 2;
  if (Math.abs(area) < 1e-6) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (Math.abs(cross) < 1e-6) continue;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

export type Edge = 'top' | 'bottom' | 'left' | 'right';

/**
 * How a box relates to an area (a viewport or the frame): whether it covers all of it,
 * which edges of the area it leaves uncovered, and the fraction of the box that lies
 * outside `frame` (default: the area).
 */
export function coverage(box: Box, area: Rect, frame: Rect = area): { covers: boolean; uncovered: Edge[]; outside: number } {
  const tol = 0.5;
  const ax2 = area.x + area.width;
  const ay2 = area.y + area.height;
  const inset = (p: Point): Point => ({ x: Math.min(Math.max(p.x, area.x + tol), ax2 - tol), y: Math.min(Math.max(p.y, area.y + tol), ay2 - tol) });
  const corners = [{ x: area.x, y: area.y }, { x: ax2, y: area.y }, { x: ax2, y: ay2 }, { x: area.x, y: ay2 }].map(inset);
  const covers = corners.every((c) => pointInQuad(c, box.corners));
  const uncovered: Edge[] = [];
  if (!covers) {
    const midpoints: [Edge, Point][] = [
      ['top', { x: area.x + area.width / 2, y: area.y }],
      ['bottom', { x: area.x + area.width / 2, y: ay2 }],
      ['left', { x: area.x, y: area.y + area.height / 2 }],
      ['right', { x: ax2, y: area.y + area.height / 2 }],
    ];
    const b = box.bounds;
    for (const [edge, m] of midpoints) {
      const p = inset(m);
      const reachesEdge = edge === 'top' ? b.y <= area.y + tol : edge === 'bottom' ? b.y + b.height >= ay2 - tol : edge === 'left' ? b.x <= area.x + tol : b.x + b.width >= ax2 - tol;
      if (!reachesEdge || !pointInQuad(p, box.corners)) uncovered.push(edge);
    }
  }
  const b = box.bounds;
  const area0 = b.width * b.height;
  const ix = Math.max(0, Math.min(b.x + b.width, frame.x + frame.width) - Math.max(b.x, frame.x));
  const iy = Math.max(0, Math.min(b.y + b.height, frame.y + frame.height) - Math.max(b.y, frame.y));
  const outside = area0 > 0 ? 1 - (ix * iy) / area0 : 0;
  return { covers, uncovered, outside: Math.max(0, outside) };
}
