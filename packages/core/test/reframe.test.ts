import { describe, expect, it } from 'vitest';
import { applyOps, clipBox, clipViewport, coverage, findClip, ProjectSchema, type Project, type VideoClip } from '../src/index.ts';

/** A cover-fitted video clip c_v (4 s) of a 1920×1080 source in a 1080×1920 project, unless overridden. */
function project(clip: Record<string, unknown> = {}, opts: { settings?: Record<string, unknown>; probe?: Record<string, unknown> } = {}): Project {
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_r', name: 'R',
    settings: { width: 1080, height: 1920, fps: 30, ...opts.settings },
    media: [{ id: 'm_l', kind: 'video', path: 'media/l.mp4', name: 'l.mp4', probe: { duration: 10, width: 1920, height: 1080, fps: 30, hasVideo: true, ...opts.probe } }],
    tracks: [{ id: 't_v', kind: 'visual', name: 'V1', clips: [{ id: 'c_v', type: 'video', mediaId: 'm_l', start: 0, duration: 4, fit: 'cover', ...clip }] }],
  });
}
function ok(p: Project, ops: unknown[]) {
  const r = applyOps(p, ops as any);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.project;
}
function err(p: Project, ops: unknown[]) {
  const r = applyOps(p, ops as any);
  if (r.ok) throw new Error('expected failure');
  return r.error;
}
const clip = (p: Project) => findClip(p, 'c_v')!.clip as VideoClip;
const box = (p: Project, t = 0) => clipBox(p, clip(p), t)!;
const covers = (p: Project, t = 0) => coverage(box(p, t), clipViewport(p, clip(p))).covers;

describe('clip.reframe focus', () => {
  it('focus centre keeps clip centred', () => {
    const p = ok(project(), [{ op: 'clip.reframe', id: 'c_v', focus: { x: 960, y: 540 } }]);
    expect(clip(p).transform.x).toBeCloseTo(540, 2);
    expect(clip(p).transform.y).toBeCloseTo(960, 2);
    expect(covers(p)).toBe(true);
  });

  it('focus near the right source edge clamps so bounds.x+width === 1080', () => {
    const p = ok(project(), [{ op: 'clip.reframe', id: 'c_v', focus: { x: 1900, y: 540 } }]);
    const b = box(p).bounds;
    expect(b.x + b.width).toBeCloseTo(1080, 1);
    expect(covers(p)).toBe(true);
  });

  it('zoom 1.5 scales and still covers', () => {
    const p = ok(project(), [{ op: 'clip.reframe', id: 'c_v', focus: { x: 1800, y: 100 }, zoom: 1.5 }]);
    expect(clip(p).transform.scale).toBe(1.5);
    expect(box(p).bounds.width).toBeCloseTo(5120, 1);
    expect(covers(p)).toBe(true);
  });

  it('focus at 2s writes x keyframe at 2', () => {
    const p = ok(project(), [{ op: 'clip.reframe', id: 'c_v', focus: { x: 600, y: 540 }, at: 2 }]);
    const c = clip(p);
    expect(c.keyframes.x!.map((k) => k.t)).toEqual([2]);
    expect(c.keyframes.x![0].value).toBeCloseTo(540 - (600 - 960) * (1920 / 1080), 1);
    expect(c.transform.x).toBeUndefined();
    expect(covers(p, 2)).toBe(true);
  });

  it('focus on rotated media (probe rotation 90, display 1080x1920 in 1920x1080 project) uses display coordinates', () => {
    const src = project({}, { settings: { width: 1920, height: 1080 }, probe: { width: 1080, height: 1920, rotation: 90 } });
    const p = ok(src, [{ op: 'clip.reframe', id: 'c_v', focus: { x: 540, y: 1000 } }]);
    expect(clip(p).transform.x).toBeCloseTo(960, 1);
    expect(clip(p).transform.y).toBeCloseTo(540 - (1000 * (16 / 9) - 1706.667), 1);
    expect(covers(p)).toBe(true);
  });

  it('reframe on contain clip fails NOT_FILLED', () => {
    const e = err(project({ fit: 'contain' }), [{ op: 'clip.reframe', id: 'c_v', focus: { x: 960, y: 540 } }]);
    expect(e.code).toBe('NOT_FILLED');
    expect(e.hint).toContain('"op":"clip.place"');
  });

  it('reframe on a rotated clip fails ROTATED', () => {
    const e = err(project({ transform: { rotation: 10 } }), [{ op: 'clip.reframe', id: 'c_v', focus: { x: 960, y: 540 } }]);
    expect(e.code).toBe('ROTATED');
  });

  it('reframe needs exactly one of focus or follow', () => {
    expect(err(project(), [{ op: 'clip.reframe', id: 'c_v' }]).code).toBe('INVALID');
    expect(err(project(), [{ op: 'clip.reframe', id: 'c_v', focus: { x: 1, y: 1 }, follow: 'face' }]).code).toBe('INVALID');
  });

  it('reframe inside a stacked viewport clamps to the viewport', () => {
    const vp = { x: 0, y: 0, width: 1080, height: 960 };
    const p = ok(project({ viewport: vp }), [{ op: 'clip.reframe', id: 'c_v', focus: { x: 1900, y: 540 } }]);
    const b = box(p).bounds;
    expect(b.x + b.width).toBeCloseTo(1080, 1);
    expect(b.height).toBeCloseTo(960, 1);
    expect(covers(p)).toBe(true);
  });
});
