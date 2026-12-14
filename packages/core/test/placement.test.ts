import { describe, expect, it } from 'vitest';
import { applyOps, clipBox, findClip, ProjectSchema, type Project, type VideoClip } from '../src/index.ts';

/** 1080×1920 project: a landscape (1920×1080) video clip c_v on t_v, plus clips on t_o. */
function project(clip: Record<string, unknown> = {}, others: Record<string, unknown>[] = []): Project {
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_p', name: 'P',
    settings: { width: 1080, height: 1920, fps: 30 },
    media: [{ id: 'm_l', kind: 'video', path: 'media/l.mp4', name: 'l.mp4', probe: { duration: 10, width: 1920, height: 1080, fps: 30, hasVideo: true } }],
    tracks: [
      { id: 't_v', kind: 'visual', name: 'V1', clips: [{ id: 'c_v', type: 'video', mediaId: 'm_l', start: 0, duration: 4, ...clip }] },
      { id: 't_o', kind: 'visual', name: 'V2', clips: others },
    ],
  });
}
function ok(p: Project, ops: unknown[]) {
  const r = applyOps(p, ops as any);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r;
}
function err(p: Project, ops: unknown[]) {
  const r = applyOps(p, ops as any);
  if (r.ok) throw new Error('expected failure');
  return r.error;
}
const clip = (p: Project, id = 'c_v') => findClip(p, id)!.clip as VideoClip;
const bounds = (p: Project, id = 'c_v', t = 0) => clipBox(p, clip(p, id), t)!.bounds;
function near(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
  for (const k of ['x', 'y', 'width', 'height'] as const) expect(Math.abs(a[k] - b[k]), k).toBeLessThan(0.5);
}

describe('clip.place', () => {
  it('place fill sets cover and clears position', () => {
    const p = project({ fit: 'contain', transform: { x: 100, y: 200, scale: 0.5, scaleX: 2 } });
    const c = clip(ok(p, [{ op: 'clip.place', id: 'c_v', to: 'fill' }]).project);
    expect(c.fit).toBe('cover');
    expect(c.transform.x).toBeUndefined();
    expect(c.transform.y).toBeUndefined();
    expect([c.transform.scale, c.transform.scaleX, c.transform.scaleY]).toEqual([1, 1, 1]);
  });

  it('place region top-right size 0.33 margin 0.04 on 1920x1080 in 1080x1920', () => {
    const r = ok(project({ fit: 'cover' }), [{ op: 'clip.place', id: 'c_v', to: { region: 'top-right', size: 0.33, margin: 0.04 } }]);
    expect(clip(r.project).fit).toBe('contain');
    near(bounds(r.project), { x: 1080 - 43.2 - 356.4, y: 43.2, width: 356.4, height: 200.475 });
  });

  it('place box with align left', () => {
    const r = ok(project(), [{ op: 'clip.place', id: 'c_v', to: { box: { x: 100, y: 200, width: 600, height: 600 }, align: 'left' } }]);
    near(bounds(r.project), { x: 100, y: 331.25, width: 600, height: 337.5 });
  });

  it('place with at on keyframed clip writes keyframes', () => {
    const p = project({ fit: 'contain', keyframes: { scale: [{ t: 0, value: 1 }, { t: 2, value: 1.5 }] } });
    const r = ok(p, [{ op: 'clip.place', id: 'c_v', to: { box: { x: 0, y: 0, width: 540, height: 960 } }, at: 1 }]);
    const c = clip(r.project);
    expect(c.keyframes.scale!.map((k) => [k.t, k.value])).toEqual([[0, 1], [1, 0.5], [2, 1.5]]);
    expect(c.keyframes.x!.map((k) => [k.t, k.value])).toEqual([[1, 270]]);
    expect(c.keyframes.y!.map((k) => [k.t, k.value])).toEqual([[1, 480]]);
    expect(c.transform.x).toBeUndefined();
    near(bounds(r.project, 'c_v', 1), { x: 0, y: 480 - 151.875, width: 540, height: 303.75 });
  });

  it('place without at on a keyframed clip writes keyframes at 0 and warns', () => {
    const p = project({ fit: 'contain', keyframes: { scale: [{ t: 0, value: 1 }, { t: 2, value: 1.5 }] } });
    const r = ok(p, [{ op: 'clip.place', id: 'c_v', to: { region: 'center', size: 0.5 } }]);
    const c = clip(r.project);
    expect(c.keyframes.scale!.map((k) => [k.t, k.value])).toEqual([[0, 0.5], [2, 1.5]]);
    expect(c.keyframes.x).toBeUndefined();
    expect(c.transform.x).toBeCloseTo(540, 6);
    expect(r.warnings.join(' ')).toMatch(/keyframes/);
  });

  it('place fit with at fails AT_NOT_ALLOWED', () => {
    const e = err(project({ fit: 'cover' }), [{ op: 'clip.place', id: 'c_v', to: 'fit', at: 1 }]);
    expect(e.code).toBe('AT_NOT_ALLOWED');
    expect(e.hint).toBe('fit changes apply to the whole clip; use clip.reframe or keyframe.set for animated framing');
  });

  it('place on text fails UNSUPPORTED_CLIP', () => {
    const p = project({}, [{ id: 'c_t', type: 'text', text: 'Hi', start: 0, duration: 2 }]);
    expect(err(p, [{ op: 'clip.place', id: 'c_t', to: 'fill' }]).code).toBe('UNSUPPORTED_CLIP');
  });
});

describe('clip.align', () => {
  it('align right to frame puts bounds.x+width at 1080', () => {
    const r = ok(project({ fit: 'contain', transform: { scale: 0.5 } }), [{ op: 'clip.align', id: 'c_v', to: 'frame', edge: 'right' }]);
    const b = bounds(r.project);
    expect(b.x + b.width).toBeCloseTo(1080, 6);
    expect(b.width).toBeCloseTo(540, 6);
  });

  it("align to another clip's top edge", () => {
    const other = { id: 'c_o', type: 'video', mediaId: 'm_l', start: 0, duration: 4, fit: 'contain', transform: { scale: 0.25, y: 300 } };
    const p = project({ fit: 'contain', transform: { scale: 0.5 } }, [other]);
    const r = ok(p, [{ op: 'clip.align', id: 'c_v', to: 'c_o', edge: 'top' }]);
    expect(bounds(r.project).y).toBeCloseTo(300 - 75.9375, 1);
    expect(bounds(r.project).y).toBeCloseTo(bounds(r.project, 'c_o').y, 1);
  });

  it('align on text fails UNSUPPORTED_CLIP', () => {
    const p = project({}, [{ id: 'c_t', type: 'text', text: 'Hi', start: 0, duration: 2 }]);
    expect(err(p, [{ op: 'clip.align', id: 'c_t', to: 'frame', edge: 'left' }]).code).toBe('UNSUPPORTED_CLIP');
  });
});
