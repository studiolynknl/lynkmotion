import { describe, expect, it } from 'vitest';
import { applyOps, BG_BLUR, BG_DIM, clipBox, clipViewport, coverage, ProjectSchema, type Analysis, type Project, type VideoClip } from '../src/index.ts';

/** 1080×1920 project; 1920×1080 media m_l (10 s) cut into three clips on t_v, plus a music track. */
function project(): Project {
  const v = (id: string, start: number, inPt: number) => ({ id, type: 'video', mediaId: 'm_l', start, duration: 2, in: inPt });
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_l', name: 'L',
    settings: { width: 1080, height: 1920, fps: 30 },
    media: [{ id: 'm_l', kind: 'video', path: 'media/l.mp4', name: 'l.mp4', probe: { duration: 10, width: 1920, height: 1080, fps: 30, hasVideo: true, hasAudio: true } }],
    tracks: [
      { id: 't_v', kind: 'visual', name: 'V1', clips: [v('c_1', 0, 0), v('c_2', 2, 3), v('c_3', 4, 6)] },
      { id: 't_t', kind: 'visual', name: 'Titles', clips: [] },
    ],
  });
}
const box = (cx: number, cy: number, w: number) => ({ x: cx - w / 2, y: cy - w / 2, w, h: w, score: 0.9 });
function analysis(): Analysis {
  return {
    format: 'lynkmotion.analysis', version: 1, mediaId: 'm_l',
    probe: { duration: 10, width: 1920, height: 1080, fps: 30, hasVideo: true, hasAudio: true, rotation: 0 },
    silences: [{ start: 0.5, end: 1.5 }, { start: 7, end: 7.8 }], scenes: [],
    faces: { model: 'test', sampleRate: 4, frames: Array.from({ length: 40 }, (_, i) => ({ t: i * 0.25, faces: [box(1500, 500, 300), box(400, 600, 250), box(960, 300, 60)] })) },
  } as Analysis;
}
function ok(p: Project, ops: unknown[]) {
  const r = applyOps(p, ops as any, { analysis: { m_l: analysis() } });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r;
}
const videos = (p: Project, trackId: string) => p.tracks.find((t) => t.id === trackId)!.clips as VideoClip[];

describe('layout.apply', () => {
  it('fit-blur on three cut clips sets contain and background blur on each', () => {
    const r = ok(project(), [{ op: 'layout.apply', track: 't_v', layout: 'fit-blur' }]);
    for (const c of videos(r.project, 't_v')) {
      expect(c.fit).toBe('contain');
      expect(c.background).toEqual({ type: 'blur', amount: BG_BLUR, dim: BG_DIM });
    }
    expect(r.created).toEqual(['c_1', 'c_2', 'c_3']);
  });

  it('fit-color uses the given colour', () => {
    const r = ok(project(), [{ op: 'layout.apply', ids: ['c_2'], layout: 'fit-color', color: '#ffffff' }]);
    const [c1, c2] = videos(r.project, 't_v');
    expect(c2.background).toEqual({ type: 'color', color: '#ffffff' });
    expect(c2.fit).toBe('contain');
    expect(c1.background).toBeUndefined();
  });

  it('fill resets framing and drops viewport and background', () => {
    const p = ok(project(), [{ op: 'layout.apply', track: 't_v', layout: 'fit-blur' }, { op: 'clip.update', id: 'c_1', set: { transform: { x: 10 } } }]).project;
    const c = videos(ok(p, [{ op: 'layout.apply', ids: ['c_1'], layout: 'fill' }]).project, 't_v')[0];
    expect(c.fit).toBe('cover');
    expect(c.background).toBeUndefined();
    expect(c.transform.x).toBeUndefined();
  });

  it('stacked creates one track with aligned copies', () => {
    const r = ok(project(), [{ op: 'layout.apply', track: 't_v', layout: 'stacked' }]);
    const p = r.project;
    expect(p.tracks.map((t) => t.name)).toEqual(['V1', 'Stacked', 'Titles']);
    const top = videos(p, 't_v');
    const bottom = p.tracks[1].clips as VideoClip[];
    expect(bottom).toHaveLength(3);
    top.forEach((c, i) => {
      const d = bottom[i];
      expect([d.start, d.duration, d.in, d.mediaId]).toEqual([c.start, c.duration, c.in, c.mediaId]);
      expect(c.viewport).toEqual({ x: 0, y: 0, width: 1080, height: 960 });
      expect(d.viewport).toEqual({ x: 0, y: 960, width: 1080, height: 960 });
      expect([c.fit, d.fit]).toEqual(['cover', 'cover']);
      expect(d.muted).toBe(true);
      for (const x of [c, d]) expect(coverage(clipBox(p, x, x.start)!, clipViewport(p, x)).covers).toBe(true);
    });
    expect(r.created).toEqual(['c_1', 'c_2', 'c_3', p.tracks[1].id, ...bottom.map((c) => c.id)]);
  });

  it('stacked then timeline.removeSilences keeps every pair aligned (same start and duration)', () => {
    const p = ok(project(), [{ op: 'layout.apply', track: 't_v', layout: 'stacked' }, { op: 'timeline.removeSilences', padding: 0 }]).project;
    const top = videos(p, 't_v');
    const bottom = p.tracks[1].clips as VideoClip[];
    expect(top.length).toBeGreaterThan(3);
    expect(bottom.map((c) => [c.start, c.duration, c.in])).toEqual(top.map((c) => [c.start, c.duration, c.in]));
  });

  it('stacked faces focuses top on the left face', () => {
    const p = ok(project(), [{ op: 'layout.apply', ids: ['c_1'], layout: 'stacked', focus: 'faces' }]).project;
    const top = videos(p, 't_v')[0];
    const bottom = p.tracks[1].clips[0] as VideoClip;
    // Cover of 1920×1080 into 1080×960: scale 8/9 → 1706.67 wide. Left face centre x 400, right face x 1500.
    const x = (src: number) => Math.min(853.333, Math.max(1080 - 853.333, 540 - (src * 8) / 9 + 853.333));
    expect(top.transform.x).toBeCloseTo(x(400), 1);
    expect(bottom.transform.x).toBeCloseTo(x(1500), 1);
  });

  it('stacked with explicit focus points', () => {
    const p = ok(project(), [{ op: 'layout.apply', ids: ['c_1'], layout: 'stacked', focus: [{ x: 960, y: 540 }, { x: 1200, y: 540 }] }]).project;
    expect(videos(p, 't_v')[0].transform.x).toBeCloseTo(540, 1);
    expect((p.tracks[1].clips[0] as VideoClip).transform.x).toBeCloseTo(540 - (1200 - 960) * (8 / 9), 1);
  });

  it('ids and track together fail INVALID', () => {
    const r = applyOps(project(), [{ op: 'layout.apply', ids: ['c_1'], track: 't_v', layout: 'fill' }] as any);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID');
  });
});
