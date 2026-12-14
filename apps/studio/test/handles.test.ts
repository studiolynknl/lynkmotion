import { describe, expect, it } from 'vitest';
import { cropDrag, dragTransform, gestureOps, handlePoints, panClamp, snap, type CropStart, type DragStart } from '../src/lib/handles.ts';

/** A 100×100 box centred on (500, 500), anchor in the middle, no scale or rotation. */
const start = (over: Partial<DragStart> = {}): DragStart => ({ x: 500, y: 500, scale: 1, scaleX: 1, scaleY: 1, rotation: 0, anchorX: 0.5, anchorY: 0.5, w: 100, h: 100, ...over });
const none = { shift: false, alt: false };

describe('handles', () => {
  it('handlePoints puts corners, edge midpoints and a rotate handle above the top edge', () => {
    const pts = handlePoints([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }, { x: 0, y: 50 }], 30);
    expect(pts.se).toEqual({ x: 100, y: 50 });
    expect(pts.e).toEqual({ x: 100, y: 25 });
    expect(pts.rotate).toEqual({ x: 50, y: -30 });
  });

  it('se corner drag doubles scale', () => {
    const v = dragTransform(start(), 'se', { x: 550, y: 550 }, { x: 600, y: 600 }, none);
    expect(v.scale).toBeCloseTo(2, 6);
    expect(v.x).toBeUndefined();
  });

  it('se with shift scales x only when dragged horizontally', () => {
    const v = dragTransform(start(), 'se', { x: 550, y: 550 }, { x: 600, y: 550 }, { shift: true, alt: false });
    expect(v.scaleX).toBeCloseTo(2, 6);
    expect(v.scaleY).toBeCloseTo(1, 6);
    expect(v.scale).toBeUndefined();
  });

  it('e edge drag changes scaleX only', () => {
    const v = dragTransform(start(), 'e', { x: 550, y: 500 }, { x: 575, y: 530 }, none);
    expect(v.scaleX).toBeCloseTo(1.5, 6);
    expect(v.scaleY).toBeUndefined();
    expect(v.scale).toBeUndefined();
  });

  it('alt keeps opposite corner fixed', () => {
    const v = dragTransform(start(), 'se', { x: 550, y: 550 }, { x: 600, y: 600 }, { shift: false, alt: true });
    expect(v.scale).toBeCloseTo(1.5, 6);
    expect(v.x).toBeCloseTo(525, 6);
    expect(v.y).toBeCloseTo(525, 6);
  });

  it('alt on a rotated box keeps the opposite edge fixed in the frame', () => {
    const s = start({ rotation: 90 });
    // Rotated 90°: the local right (e) edge points down. Its opposite (w) edge sits at y = 450.
    const v = dragTransform(s, 'e', { x: 500, y: 550 }, { x: 500, y: 600 }, { shift: false, alt: true });
    expect(v.scaleX).toBeCloseTo(1.5, 6);
    expect(v.y! - 0.5 * 100 * 1.5).toBeCloseTo(450, 6);
    expect(v.x).toBeCloseTo(500, 6);
  });

  it('rotate handle 90 degrees', () => {
    const v = dragTransform(start(), 'rotate', { x: 500, y: 400 }, { x: 600, y: 500 }, none);
    expect(v.rotation).toBeCloseTo(90, 6);
  });

  it('shift snaps rotation to 15', () => {
    const v = dragTransform(start({ rotation: 0 }), 'rotate', { x: 500, y: 400 }, { x: 540, y: 410 }, { shift: true, alt: false });
    expect(v.rotation! % 15).toBeCloseTo(0, 6);
    expect(v.rotation).toBe(30);
  });

  it('move adds the pointer delta', () => {
    expect(dragTransform(start(), 'move', { x: 10, y: 10 }, { x: 25, y: 5 }, none)).toEqual({ x: 515, y: 495 });
  });

  it('snap pulls left edge to 0 within threshold', () => {
    const r = snap({ x: 4, y: 300, width: 100, height: 100 }, { x: [0, 540, 1080], y: [0, 960, 1920] }, 6);
    expect(r).toEqual({ dx: -4, dy: 0, guides: { x: 0 } });
  });

  it('snap leaves boxes further away alone', () => {
    expect(snap({ x: 20, y: 300, width: 100, height: 100 }, { x: [0], y: [0] }, 6)).toEqual({ dx: 0, dy: 0, guides: {} });
  });

  it('gestureOps writes keyframe.set for keyframed x and clip.update for scale', () => {
    const clip = { id: 'c1', keyframes: { x: [{ t: 0, value: 1, easing: 'linear' }] } };
    expect(gestureOps(clip, { x: 10, scale: 2 }, 1.5)).toEqual([
      { op: 'keyframe.set', clipId: 'c1', property: 'x', t: 1.5, value: 10 },
      { op: 'clip.update', id: 'c1', set: { transform: { scale: 2 } } },
    ]);
  });

  it('panClamp stops at the right edge', () => {
    // A 1620-wide box over a 1080-wide viewport can move 270 px right at most.
    const box = { x: -270, y: 0, width: 1620, height: 1920 };
    const vp = { x: 0, y: 0, width: 1080, height: 1920 };
    expect(panClamp(box, vp, 600, 0)).toEqual({ dx: 270, dy: 0 });
    expect(panClamp(box, vp, -100, 50)).toEqual({ dx: -100, dy: 0 });
  });

  it('cropDrag left 25% keeps the right edge fixed', () => {
    // 1920×1080 source, fit contain in a 1080×1920 frame: drawn 1080×607.5, centred.
    const s: CropStart = {
      ...start({ x: 540, y: 960, w: 1080, h: 607.5 }),
      crop: { left: 0, right: 0, top: 0, bottom: 0 }, fit: 'contain', source: { width: 1920, height: 1080 },
      viewport: { x: 0, y: 0, width: 1080, height: 1920 },
    };
    const r = cropDrag(s, 'w', { x: 0, y: 960 }, { x: 270, y: 960 });
    expect(r.crop.left).toBeCloseTo(0.25, 6);
    expect(r.scale).toBeCloseTo(0.75, 6);
    expect(r.x).toBeCloseTo(675, 6);
    expect(r.y).toBeCloseTo(960, 6);
    // Right edge: x + half the drawn width (1440 source px × 0.75 contain × 0.75 scale / 2).
    expect(r.x + (1440 * 0.75 * 0.75) / 2).toBeCloseTo(1080, 6);
  });
});
