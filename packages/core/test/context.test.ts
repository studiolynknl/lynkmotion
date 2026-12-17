import { describe, expect, it } from 'vitest';
import { clipMarks, coverage, generateContext, ProjectSchema, type Analysis, type Project } from '../src/index.ts';

function project(): Project {
  const v = (id: string, extra: Record<string, unknown>) => ({ id, type: 'video', mediaId: 'm_l', start: 0, duration: 4, ...extra });
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_c', name: 'C',
    settings: { width: 1080, height: 1920, fps: 30 },
    media: [{ id: 'm_l', kind: 'video', path: 'media/l.mp4', name: 'l.mp4', probe: { duration: 6, width: 1920, height: 1080, fps: 30, hasVideo: true } }],
    tracks: [
      { id: 't_1', kind: 'visual', name: 'V1', clips: [v('c_cover', { fit: 'cover' })] },
      { id: 't_2', kind: 'visual', name: 'V2', clips: [v('c_contain', { fit: 'contain', background: { type: 'blur' } })] },
      { id: 't_3', kind: 'visual', name: 'V3', clips: [v('c_pip', { fit: 'contain', transform: { scale: 0.33, x: 1050, y: 300 } })] },
      { id: 't_4', kind: 'visual', name: 'V4', clips: [v('c_half', { fit: 'cover', viewport: { x: 0, y: 960, width: 1080, height: 960 }, keyframes: { x: [{ t: 0, value: 540 }, { t: 2, value: 600 }] } })] },
    ],
  });
}
function analysis(): Analysis {
  const frames = Array.from({ length: 24 }, (_, i) => ({ t: i * 0.25, faces: i * 0.25 < 3 ? [{ x: 1220, y: 300, w: 260, h: 260, score: 0.9 }] : [] }));
  return {
    format: 'lynkmotion.analysis', version: 1, mediaId: 'm_l',
    probe: { duration: 6, width: 1920, height: 1080, fps: 30, hasVideo: true, hasAudio: false, rotation: 0 },
    silences: [], scenes: [3], faces: { model: 'test', sampleRate: 4, frames },
  } as Analysis;
}
const lineOf = (ctx: string, id: string) => ctx.split('\n').find((l) => l.startsWith(`- ${id} `))!;

describe('context geometry', () => {
  const ctx = generateContext(project(), { analysis: { m_l: analysis() } }, { catalogue: false });

  it('a cover clip line contains its box and covers frame', () => {
    expect(lineOf(ctx, 'c_cover')).toContain('box -1167,0 3413×1920');
    expect(lineOf(ctx, 'c_cover')).toContain('covers frame');
  });

  it('a contain clip contains bars top+bottom and its background', () => {
    expect(lineOf(ctx, 'c_contain')).toContain('bars top+bottom');
    expect(lineOf(ctx, 'c_contain')).toContain('bg blur');
  });

  it('a PiP moved off the edge is partly outside frame', () => {
    expect(lineOf(ctx, 'c_pip')).toMatch(/partly outside frame \(\d+%\)/);
  });

  it('a keyframed half reports its viewport, covers viewport and animated', () => {
    const l = lineOf(ctx, 'c_half');
    expect(l).toContain('viewport 0,960 1080×960');
    expect(l).toContain('covers viewport');
    expect(l).toContain('animated');
  });

  it('analysis warnings are listed under the media line', () => {
    const a = { ...analysis(), warnings: ['Face detection skipped: no Chromium'] };
    expect(generateContext(project(), { analysis: { m_l: a } }, { catalogue: false })).toContain('  - ! Face detection skipped: no Chromium');
  });

  it('the media line lists faces per scene segment', () => {
    expect(ctx).toContain('faces 0:00–0:03 1× at x 1220–1480 (of 1920)');
    expect(ctx).toContain('faces 0:03–0:06 none');
  });
});

describe('context geometry while a clip animates in', () => {
  const base = project();
  base.tracks = [{ ...base.tracks[0], clips: [
    { ...base.tracks[0].clips[0], id: 'c_pop', animations: [{ preset: 'popIn', delay: 0, intensity: 1 }] },
    { ...base.tracks[0].clips[0], id: 'c_zoom', start: 4, transitionIn: { type: 'zoom', duration: 0.5 } },
  ] as never }];
  const ctx = generateContext(base, {}, { catalogue: false });

  it('a filled clip that pops in is described as it settles, not as a 0×0 box', () => {
    const l = lineOf(ctx, 'c_pop');
    expect(l).toContain('box -1167,0 3413×1920');
    expect(l).toContain('covers frame');
  });

  it('a filled clip with a zoom transition covers the frame once the transition ends', () => {
    expect(lineOf(ctx, 'c_zoom')).toContain('covers frame');
  });

  it('a box with no area covers nothing', () => {
    const p = { x: 540, y: 960 };
    expect(coverage({ corners: [p, p, p, p], bounds: { x: 540, y: 960, width: 0, height: 0 } }, { x: 0, y: 0, width: 1080, height: 1920 }).covers).toBe(false);
  });
});

describe('notes in the context', () => {
  const withMarkers = (markers: unknown[]) => generateContext(ProjectSchema.parse({ ...project(), markers }), {}, { catalogue: false });
  it('context lists notes under Notes from the person', () => {
    const ctx = withMarkers([
      { id: 'mk_1', t: 1, label: 'beat' },
      { id: 'mk_2', t: 2.5, label: 'Maak deze titel iets groter', kind: 'note' },
    ]);
    const notes = ctx.indexOf('## Notes from the person');
    const markers = ctx.indexOf('## Markers');
    expect(notes).toBeGreaterThan(-1);
    expect(notes).toBeLessThan(markers);
    expect(ctx.slice(notes, markers)).toContain('- mk_2 2.50 Maak deze titel iets groter');
    expect(ctx.slice(markers)).not.toContain('mk_2');
    expect(ctx.slice(markers)).toContain('- mk_1');
  });
  it('has no notes section without notes', () => {
    expect(withMarkers([{ id: 'mk_1', t: 1, label: 'beat' }])).not.toContain('Notes from the person');
  });
});

describe('scene cuts, beats and audio settings in the context', () => {
  const base = (clips: unknown[], extraTracks: unknown[] = []) => ProjectSchema.parse({
    ...project(),
    media: [
      { id: 'm_l', kind: 'video', path: 'media/l.mp4', name: 'l.mp4', probe: { duration: 40, width: 1920, height: 1080, fps: 30, hasVideo: true } },
      { id: 'm_a', kind: 'audio', path: 'media/a.mp3', name: 'a.mp3', probe: { duration: 60, hasAudio: true } },
    ],
    tracks: [{ id: 't_1', kind: 'visual', name: 'V', clips }, ...extraTracks],
  });
  const vid = (extra: Record<string, unknown> = {}) => ({ id: 'c_v', type: 'video', mediaId: 'm_l', start: 10, in: 2, speed: 2, duration: 5, ...extra });
  const an = (extra: Record<string, unknown>): Analysis => ({ ...analysis(), mediaId: 'm_l', ...extra } as Analysis);
  const ctx = (p: Project, a: Record<string, Analysis>) => generateContext(p, { analysis: a }, { catalogue: false });

  it('maps scenes inside the source range to timeline time, leaving out the cut at clip.in', () => {
    const out = ctx(base([vid()]), { m_l: an({ scenes: [2, 4, 8, 12, 30] }) });
    expect(out).toContain('  - scene cuts: 11.00, 13.00');
    expect(out).not.toContain('scene cuts: 10.00');
    expect(out).not.toContain('13.00, 16');
  });

  it('lists at most 20 scene cuts and counts the rest', () => {
    const scenes = Array.from({ length: 25 }, (_, i) => 2.1 + i * 0.3);
    const out = ctx(base([vid({ duration: 20 })]), { m_l: an({ scenes }) });
    const line = out.split('\n').find((l) => l.startsWith('  - scene cuts:'))!;
    expect(line.split(',').length).toBe(21);
    expect(line).toContain('… (and 5 more)');
  });

  it('lists beats with the bpm for an audio clip, at most 64', () => {
    const beats = Array.from({ length: 100 }, (_, i) => i * 0.5);
    const a = { ...an({ beats, bpm: 120, scenes: [] }), mediaId: 'm_a' } as Analysis;
    const p = base([], [{ id: 't_2', kind: 'audio', name: 'M', clips: [{ id: 'c_a', type: 'audio', mediaId: 'm_a', start: 0, in: 0, duration: 40 }] }]);
    const line = ctx(p, { m_a: a }).split('\n').find((l) => l.startsWith('  - beats'))!;
    expect(line).toMatch(/^ {2}- beats \(120 bpm\): 0\.50, 1\.00, /);
    expect(line).toContain('… (and 15 more)');
  });

  it('has no marks lines without marks', () => {
    expect(ctx(base([vid()]), { m_l: an({ scenes: [] }) })).not.toContain('scene cuts:');
  });

  it('writes the audio settings only when one is on', () => {
    const p = (extra: Record<string, unknown>) => ctx(base([vid(extra)]), {});
    expect(p({})).not.toContain('noise removal');
    expect(p({ duckUnderSpeech: null })).not.toContain('duck');
    expect(p({ duckUnderSpeech: -12, normalize: true, denoise: true })).toContain('  - duck −12 dB · even level · noise removal');
    expect(p({ normalize: true })).toContain('  - even level\n');
  });
});

describe('clipMarks', () => {
  const clip = { start: 10, in: 2, speed: 2, duration: 5 } as never;
  const a = (o: Record<string, unknown>) => ({ scenes: [], ...o }) as unknown as Analysis;
  it('keeps marks strictly inside the visible source range', () => {
    expect(clipMarks(clip, a({ scenes: [2, 4, 8, 12] }), 'scenes')).toEqual([11, 13]);
  });
  it('is empty without analysis or beats', () => {
    expect(clipMarks(clip, undefined, 'beats')).toEqual([]);
    expect(clipMarks(clip, a({}), 'beats')).toEqual([]);
  });
});
