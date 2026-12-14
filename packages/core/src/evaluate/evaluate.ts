import { ease, interpolateKeyframes } from '../animation-math.ts';
import { clipEnd } from '../project.ts';
import type { AnimatableProperty, CaptionWord, CaptionsClip, Project, VisualClip } from '../types.ts';
import { applyPresets } from './animate.ts';
import type { Direction, RenderNode } from './types.ts';

const EPS = 1e-6;

function prop(clip: VisualClip, name: AnimatableProperty, lt: number, fallback: number): number {
  const kfs = clip.keyframes?.[name];
  if (kfs && kfs.length) return interpolateKeyframes(kfs, lt) ?? fallback;
  return fallback;
}

/** Default centre x: the middle of the clip's viewport (the frame unless it has one). */
/** Move a node as a whole (a transition), so its background goes along. */
function moveBy(node: RenderNode, dx: number, dy: number) {
  node.x += dx;
  node.y += dy;
  node.move = { x: (node.move?.x ?? 0) + dx, y: (node.move?.y ?? 0) + dy };
}

export function defaultX(project: Project, clip: VisualClip): number {
  if (clip.viewport) return clip.viewport.x + clip.viewport.width / 2;
  return project.settings.width / 2;
}

/** Default centre y: the middle of the viewport; captions sit lower in a full frame. */
export function defaultY(project: Project, clip: VisualClip): number {
  if (clip.viewport) return clip.viewport.y + clip.viewport.height / 2;
  const { width, height } = project.settings;
  if (clip.type === 'captions') return height * (height >= width ? 0.7 : 0.84);
  return height / 2;
}

/** Caption page + active word at clip-local time. */
export function captionState(clip: CaptionsClip, lt: number): { words: CaptionWord[]; activeIndex: number } {
  const words = clip.words;
  let i = -1;
  for (let k = 0; k < words.length; k++) {
    if (words[k].start <= lt + EPS) i = k;
    else break;
  }
  if (i < 0) return { words: [], activeIndex: -1 };
  const page = words[i].page;
  const pageWords = words.filter((w) => w.page === page);
  const lastEnd = pageWords[pageWords.length - 1].end;
  const next = words.find((w) => w.page > page);
  const holdUntil = Math.min(next ? next.start : Infinity, lastEnd + 0.6);
  if (lt > holdUntil + EPS && !(next && lt >= next.start)) return { words: [], activeIndex: -1 };
  const activeIndex = pageWords.indexOf(words[i]);
  return { words: pageWords, activeIndex };
}

function baseNode(project: Project, clip: VisualClip, trackIndex: number, trackId: string, t: number): RenderNode {
  const lt = t - clip.start;
  const { width, height } = project.settings;
  const tr = clip.transform;
  const mods = applyPresets(clip.animations ?? [], lt, clip.duration, project.settings, clip.id);
  const scale = prop(clip, 'scale', lt, tr.scale) * mods.scale;
  const f = clip.filters;
  const node: RenderNode = {
    clip,
    trackIndex,
    trackId,
    localTime: lt,
    x: prop(clip, 'x', lt, tr.x ?? defaultX(project, clip)) + mods.dx,
    y: prop(clip, 'y', lt, tr.y ?? defaultY(project, clip)) + mods.dy,
    scaleX: scale * prop(clip, 'scaleX', lt, tr.scaleX),
    scaleY: scale * prop(clip, 'scaleY', lt, tr.scaleY),
    rotation: prop(clip, 'rotation', lt, tr.rotation) + mods.rotation,
    anchorX: tr.anchorX,
    anchorY: tr.anchorY,
    opacity: Math.max(0, Math.min(1, prop(clip, 'opacity', lt, clip.opacity) * mods.opacity)),
    filters: {
      blur: prop(clip, 'blur', lt, f?.blur ?? 0) + mods.blur,
      brightness: prop(clip, 'brightness', lt, f?.brightness ?? 1),
      contrast: prop(clip, 'contrast', lt, f?.contrast ?? 1),
      saturate: prop(clip, 'saturate', lt, f?.saturate ?? 1),
      grayscale: f?.grayscale ?? 0,
      hueRotate: f?.hueRotate ?? 0,
    },
    blendMode: clip.blendMode ?? 'normal',
  };
  if (clip.viewport) node.viewport = clip.viewport;
  if (mods.wipe) node.wipe = mods.wipe;
  if (mods.moveX || mods.moveY) node.move = { x: mods.moveX, y: mods.moveY };
  if (mods.textReveal && clip.type === 'text') node.textReveal = mods.textReveal;
  if (clip.type === 'video') {
    const media = project.media.find((m) => m.id === clip.mediaId);
    const maxT = media && media.probe.duration > 0 ? Math.max(0, media.probe.duration - 1 / Math.max(1, media.probe.fps ?? project.settings.fps)) : Infinity;
    node.sourceTime = Math.min(maxT, Math.max(0, clip.in + lt * clip.speed));
  }
  if (clip.type === 'shape') {
    node.width = prop(clip, 'width', lt, clip.width);
    node.height = prop(clip, 'height', lt, clip.height);
    if (clip.shape === 'progress') node.progress = Math.min(1, Math.max(0, lt / clip.duration));
  }
  if (clip.type === 'captions') node.captions = { ...captionState(clip, lt), localTime: lt };
  return node;
}

function directionOffset(d: Direction | undefined, amount: number, w: number, h: number): [number, number] {
  switch (d ?? 'left') {
    case 'left': return [amount * w, 0];
    case 'right': return [-amount * w, 0];
    case 'up': return [0, amount * h];
    case 'down': return [0, -amount * h];
  }
}

/**
 * Everything visible at timeline time t, in draw order (bottom track first).
 * Pure: depends only on the project and t.
 */
export function evaluateFrame(project: Project, t: number): RenderNode[] {
  const out: RenderNode[] = [];
  const { width: W, height: H } = project.settings;
  project.tracks.forEach((track, ti) => {
    if (track.kind !== 'visual' || track.hidden) return;
    const clips = track.clips as VisualClip[];
    for (let ci = 0; ci < clips.length; ci++) {
      const clip = clips[ci];
      if (!(t >= clip.start - EPS && t < clipEnd(clip) - EPS)) continue;
      const node = baseNode(project, clip, ti, track.id, t);
      const tr = clip.transitionIn;
      if (tr && t < clip.start + tr.duration) {
        const p = Math.min(1, Math.max(0, (t - clip.start) / tr.duration));
        const e = ease('easeInOut', p);
        const prev = clips.find((c) => Math.abs(clipEnd(c) - clip.start) < 1 / (2 * project.settings.fps));
        const prevNode = prev ? baseNode(project, prev, ti, track.id, t) : undefined;
        if (prevNode && prevNode.clip.type !== 'video') {
          // non-video clips do not continue past their end; freeze their last state
          Object.assign(prevNode, baseNode(project, prev!, ti, track.id, clipEnd(prev!) - 1 / project.settings.fps), { localTime: t - prev!.start });
        }
        switch (tr.type) {
          case 'crossfade':
            if (prevNode) out.push(prevNode);
            node.opacity *= e;
            out.push(node);
            break;
          case 'fadeBlack':
          case 'fadeWhite': {
            const color = tr.type === 'fadeBlack' ? '#000000' : '#ffffff';
            if (p < 0.5) {
              if (prevNode) out.push(prevNode);
              out.push({ ...node, solid: { color, alpha: ease('easeInOut', p * 2) } });
            } else {
              out.push(node);
              out.push({ ...node, solid: { color, alpha: 1 - ease('easeInOut', (p - 0.5) * 2) } });
            }
            break;
          }
          case 'slide': {
            if (prevNode) out.push(prevNode);
            const [ox, oy] = directionOffset(tr.direction, 1 - e, W, H);
            moveBy(node, ox, oy);
            out.push(node);
            break;
          }
          case 'push': {
            const [ox, oy] = directionOffset(tr.direction, 1 - e, W, H);
            const [px, py] = directionOffset(tr.direction, -e, W, H);
            if (prevNode) { moveBy(prevNode, px, py); out.push(prevNode); }
            moveBy(node, ox, oy);
            out.push(node);
            break;
          }
          case 'wipe':
            if (prevNode) out.push(prevNode);
            node.wipe = { progress: e, direction: tr.direction ?? 'right' };
            out.push(node);
            break;
          case 'zoom':
            if (prevNode) {
              prevNode.scaleX *= 1 + 0.4 * e; prevNode.scaleY *= 1 + 0.4 * e;
              prevNode.opacity *= 1 - e;
              out.push(prevNode);
            }
            node.scaleX *= 0.8 + 0.2 * e; node.scaleY *= 0.8 + 0.2 * e;
            node.opacity *= e;
            out.push(node);
            break;
        }
        continue;
      }
      out.push(node);
    }
  });
  return out;
}

/**
 * One clip's evaluated state at timeline time t, as `evaluateFrame` draws it (transitions
 * included). Clips on hidden tracks or outside their range get their own transform at t.
 */
export function evaluateClip(project: Project, clip: VisualClip, t: number): RenderNode {
  const found = evaluateFrame(project, t).filter((n) => n.clip.id === clip.id && !n.solid);
  if (found.length) return found[found.length - 1];
  const ti = project.tracks.findIndex((tr) => tr.clips.some((c) => c.id === clip.id));
  return baseNode(project, clip, ti, ti >= 0 ? project.tracks[ti].id : '', t);
}
