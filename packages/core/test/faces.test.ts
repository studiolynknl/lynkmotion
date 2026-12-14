import { describe, expect, it } from 'vitest';
import {
  applyOps, clipBox, clipViewport, coverage, faceSegments, findClip, followPath, interpolateKeyframes, nearestFace,
  ProjectSchema, reduceKeyframes, type Analysis, type Project, type VideoClip,
} from '../src/index.ts';

const box = (cx: number, cy: number, w: number, score = 0.9) => ({ x: cx - w / 2, y: cy - w / 2, w, h: w, score });

/**
 * 1920×1080 source, faces sampled at 4 fps over 6 s:
 * - 0–3 s: face A (w 200) moving right, centre x = 400 + 250·t; from 2 s a larger face B (w 400) at x 1600.
 * - scene cut at 3 s; 3–4 s: faces C at x 300 and D at x 1500.
 * - 4–5.5 s: no faces (a 1.5 s gap); 5.5–6 s: face E at x 200.
 */
function analysis(): Analysis {
  const frames = [];
  for (let i = 0; i < 24; i++) {
    const t = i * 0.25;
    const faces = [];
    if (t < 3) {
      faces.push(box(400 + 250 * t, 540, 200));
      if (t >= 2) faces.push(box(1600, 500, 400));
    } else if (t < 4) faces.push(box(300, 540, 200), box(1500, 540, 200));
    else if (t >= 5.5) faces.push(box(200, 540, 200));
    frames.push({ t, faces });
  }
  return {
    format: 'lynkmotion.analysis', version: 1, mediaId: 'm_l',
    probe: { duration: 6, width: 1920, height: 1080, fps: 30, hasVideo: true, hasAudio: false, rotation: 0 },
    silences: [], scenes: [3],
    faces: { model: 'test', sampleRate: 4, frames },
  } as Analysis;
}
/** Two faces side by side for the whole 2 s. */
function twoFaces(): Analysis {
  const a = analysis();
  a.scenes = [];
  a.faces!.frames = Array.from({ length: 8 }, (_, i) => ({ t: i * 0.25, faces: [box(500, 540, 200), box(1400, 540, 200)] }));
  return a;
}

function project(clip: Record<string, unknown> = {}): Project {
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_f', name: 'F',
    settings: { width: 1080, height: 1920, fps: 30 },
    media: [{ id: 'm_l', kind: 'video', path: 'media/l.mp4', name: 'l.mp4', probe: { duration: 6, width: 1920, height: 1080, fps: 30, hasVideo: true } }],
    tracks: [{ id: 't_v', kind: 'visual', name: 'V1', clips: [{ id: 'c_v', type: 'video', mediaId: 'm_l', start: 0, duration: 6, fit: 'cover', ...clip }] }],
  });
}
const clipOf = (p: Project) => findClip(p, 'c_v')!.clip as VideoClip;
const xAt = (path: { t: number; x: number }[], t: number) => path.find((p) => Math.abs(p.t - t) < 1e-9)!.x;
const centre = { x: 960, y: 540 };

describe('faces', () => {
  it('faceSegments splits at scenes', () => {
    const segs = faceSegments(analysis());
    expect(segs.map((s) => [s.start, s.end])).toEqual([[0, 3], [3, 6]]);
    expect(segs[0].faces).toHaveLength(2);
    expect(segs[1].faces.map((f) => f.x + f.w / 2).sort((a, b) => a - b)).toEqual([200, 300, 1500]);
  });

  it('nearestFace picks by centre distance', () => {
    const f = nearestFace(twoFaces().faces!.frames[0], { x: 1300, y: 500 });
    expect(f!.x + f!.w / 2).toBe(1400);
  });

  it('followPath sticks to the first face when a larger second face appears', () => {
    const path = followPath(analysis(), { in: 0, out: 6 }, { x: 400, y: 540 }, { smooth: 0 });
    expect(xAt(path, 2)).toBeCloseTo(900, 6);
    expect(xAt(path, 2.75)).toBeCloseTo(1087.5, 6);
  });

  it('pick chooses the right-hand face', () => {
    const path = followPath(twoFaces(), { in: 0, out: 2 }, centre, { pick: { x: 1500, y: 540 }, smooth: 0 });
    expect(path.every((p) => p.x === 1400)).toBe(true);
  });

  it('after a cut follow takes the face nearest the last point', () => {
    const path = followPath(analysis(), { in: 0, out: 6 }, { x: 400, y: 540 }, { smooth: 0 });
    const cut = path.find((p) => p.t === 3)!;
    expect(cut.cut).toBe(true);
    expect(cut.x).toBe(1500);
    expect(path.filter((p) => p.cut)).toHaveLength(1);
  });

  it('gap holds last point', () => {
    const path = followPath(analysis(), { in: 0, out: 6 }, { x: 400, y: 540 }, { smooth: 0 });
    for (const t of [4, 4.5, 5, 5.25]) expect(xAt(path, t)).toBe(1500);
    expect(xAt(path, 5.5)).toBe(200);
  });

  it('smoothing never crosses a cut', () => {
    const path = followPath(analysis(), { in: 0, out: 6 }, { x: 400, y: 540 }, { smooth: 1 });
    expect(xAt(path, 3)).toBe(1500);
    expect(xAt(path, 1)).toBeCloseTo(650, 6);
  });

  it('reduceKeyframes keeps path within 4px and keeps cut pairs', () => {
    const pts = Array.from({ length: 41 }, (_, i) => {
      const t = i * 0.1;
      return { t, value: t < 2 ? 300 * Math.sin(t) : 900 + 50 * t, cut: i === 20 };
    });
    const red = reduceKeyframes(pts, 4);
    expect(red.length).toBeLessThan(pts.length / 2);
    expect(red.some((p) => p.t === pts[20].t)).toBe(true);
    expect(red.some((p) => p.t === pts[19].t)).toBe(true);
    for (const p of pts.slice(0, 20)) {
      const seg = red.filter((r) => r.t <= pts[19].t + 1e-9);
      expect(Math.abs(interpolateKeyframes(seg.map((r) => ({ t: r.t, value: r.value, easing: 'linear' as const })), p.t)! - p.value)).toBeLessThan(4);
    }
    for (const p of pts.slice(20)) {
      const seg = red.filter((r) => r.t >= pts[20].t - 1e-9);
      expect(Math.abs(interpolateKeyframes(seg.map((r) => ({ t: r.t, value: r.value, easing: 'linear' as const })), p.t)! - p.value)).toBeLessThan(4);
    }
  });
});

describe('clip.reframe with faces', () => {
  const ok = (p: Project, ops: unknown[], a = analysis()) => {
    const r = applyOps(p, ops as any, { analysis: { m_l: a } });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return r.project;
  };

  it('reframe follow writes x keyframes and covers at every keyframe', () => {
    const p = ok(project(), [{ op: 'clip.reframe', id: 'c_v', follow: 'face', smooth: 0 }]);
    const c = clipOf(p);
    const xs = c.keyframes.x!;
    expect(xs.length).toBeGreaterThan(3);
    expect(xs.length).toBeLessThan(24);
    for (const k of xs) expect(coverage(clipBox(p, c, k.t)!, clipViewport(p, c)).covers).toBe(true);
    // At 1 s the clip shows face A (x 650) in the centre: x = 540 − (650·16/9 − 1706.67).
    expect(interpolateKeyframes(xs, 1)!).toBeCloseTo(540 - (650 * (16 / 9) - 1706.667), 0);
    // The scene cut is a jump: two keyframes one frame apart.
    const cutKfs = xs.filter((k) => k.t > 2.9 && k.t <= 3 + 1e-9);
    expect(cutKfs.map((k) => +k.t.toFixed(4))).toEqual([+(3 - 1 / 30).toFixed(4), 3]);
  });

  it('reframe follow jumps at the scene cut, not at the next face sample', () => {
    // The cut lies between two samples (2.75 and 3.0 s): the new shot must not keep the old framing.
    const a = analysis();
    a.scenes = [2.9];
    const r = applyOps(project(), [{ op: 'clip.reframe', id: 'c_v', follow: 'face', smooth: 0 }] as any, { analysis: { m_l: a } });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const xs = clipOf(r.project).keyframes.x!;
    const cut = xs.filter((k) => k.t > 2.8 && k.t <= 3 + 1e-9).map((k) => +k.t.toFixed(4));
    expect(cut.slice(0, 2)).toEqual([+(2.9 - 1 / 30).toFixed(4), 2.9]);
    // From the cut on, the framing is the one for the new shot.
    expect(interpolateKeyframes(xs, 2.9)!).toBeCloseTo(interpolateKeyframes(xs, 3)!, 0);
  });

  it('reframe follow replaces existing x keyframes', () => {
    const p = ok(project({ keyframes: { x: [{ t: 0.5, value: 123 }] } }), [{ op: 'clip.reframe', id: 'c_v', follow: 'face' }]);
    expect(clipOf(p).keyframes.x!.some((k) => k.value === 123)).toBe(false);
  });

  it('reframe focus face uses nearest face at at', () => {
    const p = ok(project(), [{ op: 'clip.reframe', id: 'c_v', focus: 'face', at: 1 }]);
    const x = clipOf(p).keyframes.x!;
    expect(x.map((k) => k.t)).toEqual([1]);
    expect(x[0].value).toBeCloseTo(540 - (650 * (16 / 9) - 1706.667), 0);
  });

  it('reframe follow without faces fails NO_FACES with hint lynk analyze --faces', () => {
    const a = analysis();
    delete (a as any).faces;
    const r = applyOps(project(), [{ op: 'clip.reframe', id: 'c_v', follow: 'face' }] as any, { analysis: { m_l: a } });
    if (r.ok) throw new Error('expected failure');
    expect(r.error.code).toBe('NO_FACES');
    expect(r.error.hint).toMatch(/lynk analyze m_l --faces/);
  });
});
