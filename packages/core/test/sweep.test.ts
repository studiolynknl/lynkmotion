import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyOps, parseTime, ProjectSchema, timelineSilences, timelineWords, toTimecode, type Project } from '../src/index.ts';
import { fixtureProject, fixtureTranscript } from './fixtures.ts';

afterEach(() => { vi.restoreAllMocks(); });

function ok(project: Project, ops: unknown[], ctx = {}) {
  const r = applyOps(project, ops as any, ctx);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r;
}
function err(project: Project, ops: unknown[], ctx = {}) {
  const r = applyOps(project, ops as any, ctx);
  if (r.ok) throw new Error('expected failure');
  return r.error;
}

describe('prototype safety (core-1, core-12)', () => {
  it('does not pollute Object.prototype through clip.update set', () => {
    const op = JSON.parse('{"op":"clip.update","id":"c_t","set":{"style":{"__proto__":{"polluted1":"yes"}}}}');
    const e1 = err(fixtureProject(), [op]);
    expect(e1.code).toBe('INVALID');
    expect(e1.path).toBe('set.style.__proto__');
    const op2 = JSON.parse('{"op":"clip.update","id":"c_t","set":{"__proto__":{"polluted2":"yes"}}}');
    applyOps(fixtureProject(), [op2]);
    expect(({} as any).polluted1).toBeUndefined();
    expect(({} as any).polluted2).toBeUndefined();
  });

  it('reports inherited names as unknown keys, not a TypeError', () => {
    for (const k of ['constructor', 'toString']) {
      const set = JSON.parse(`{"${k}":{"a":1}}`);
      const e = err(fixtureProject(), [{ op: 'clip.update', id: 'c_t', set }]);
      expect(e.code, k).toBe('INVALID');
    }
  });
});

describe('invalid times fail as BAD_TIME (core-3)', () => {
  it('clip.add duration', () => {
    const e = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { type: 'text', text: 'hi', start: 0, duration: '3 seconds' } }]);
    expect(e.code).toBe('BAD_TIME');
    expect(e.opIndex).toBe(0);
    expect(e.path).toBeTruthy();
  });
  it('clip.update set.start', () => {
    const e = err(fixtureProject(), [{ op: 'clip.update', id: 'c_t', set: { start: 'abc' } }]);
    expect(e.code).toBe('BAD_TIME');
    expect(e.opIndex).toBe(0);
    expect(e.path).toBe('set.start');
  });
});

describe('timecode round trip (core-8)', () => {
  it('parseTime reads HH:MM:SS:FF as a frame count at 29.97', () => {
    for (const t of [0, 1.5, 600, 3600, 5000.2]) {
      const tc = toTimecode(t, 29.97);
      expect(toTimecode(parseTime(tc, 29.97), 29.97)).toBe(tc);
    }
  });
});

const T = fixtureProject;
const lock = (p: Project, trackId: string) => { p.tracks.find((t) => t.id === trackId)!.locked = true; return p; };
const trs = { m_v: fixtureTranscript() };

describe('ops respect track locks (core-5)', () => {
  it('timeline.insertGap with explicit trackIds', () => {
    expect(err(lock(T(), 't_over'), [{ op: 'timeline.insertGap', at: 0, duration: 2, trackIds: ['t_over'] }]).code).toBe('LOCKED_TRACK');
  });
  it('animation.remove and keyframe.remove', () => {
    const p = ok(T(), [{ op: 'animation.add', clipId: 'c_t', animation: { preset: 'fadeIn', duration: 0.3 } }, { op: 'keyframe.set', clipId: 'c_t', property: 'opacity', t: 0, value: 1 }]).project;
    lock(p, 't_over');
    expect(err(p, [{ op: 'animation.remove', clipId: 'c_t' }]).code).toBe('LOCKED_TRACK');
    expect(err(p, [{ op: 'keyframe.remove', clipId: 'c_t', property: 'opacity' }]).code).toBe('LOCKED_TRACK');
  });
  it('track.remove force on a locked track with clips', () => {
    expect(err(lock(T(), 't_over'), [{ op: 'track.remove', id: 't_over', force: true }]).code).toBe('LOCKED_TRACK');
  });
  it('captions.setStyle', () => {
    const p = ok(T(), [{ op: 'captions.generate' }], { transcripts: trs }).project;
    const cap = p.tracks.find((t) => t.name === 'Captions')!;
    lock(p, cap.id);
    expect(err(p, [{ op: 'captions.setStyle', clipId: cap.clips[0].id, style: { color: '#ff0000' } }]).code).toBe('LOCKED_TRACK');
  });
  it('clip.duplicate onto a locked target track', () => {
    expect(err(lock(T(), 't_over'), [{ op: 'clip.duplicate', id: 'c_a', trackId: 't_over', start: 10 }]).code).toBe('LOCKED_TRACK');
  });
  it('media.remove force touching a locked track', () => {
    expect(err(lock(T(), 't_main'), [{ op: 'media.remove', id: 'm_v', force: true }]).code).toBe('LOCKED_TRACK');
  });
});

describe('transition.set respects track locks', () => {
  it('fails on a clip on a locked track', () => {
    expect(err(lock(T(), 't_main'), [{ op: 'transition.set', clipId: 'c_b', transition: { type: 'fadeBlack', duration: 0.5 } }]).code).toBe('LOCKED_TRACK');
  });
});

describe('captions.editWord keeps words ordered (core-4)', () => {
  const captions = () => {
    const p = ok(T(), [{ op: 'captions.generate' }], { transcripts: trs }).project;
    const clip = p.tracks.find((t) => t.name === 'Captions')!.clips[0] as any;
    return { p, clip };
  };
  it('clamps into the clip and keeps end >= start', () => {
    const { p, clip } = captions();
    const r = ok(p, [{ op: 'captions.editWord', clipId: clip.id, index: clip.words.length - 1, start: clip.duration + 50, end: 1 }]);
    const w = (r.project.tracks.find((t) => t.name === 'Captions')!.clips[0] as any).words.at(-1);
    expect(w.start).toBeLessThanOrEqual(clip.duration);
    expect(w.end).toBeGreaterThanOrEqual(w.start);
    expect(w.end).toBeLessThanOrEqual(clip.duration);
  });
  it('rejects a start that would pass the next word', () => {
    const { p, clip } = captions();
    const e = err(p, [{ op: 'captions.editWord', clipId: clip.id, index: 0, start: 5 }]);
    expect(e.code).toBe('BAD_TIME');
    expect(e.path).toBe('start');
  });
  it('rejects a start before the previous word', () => {
    const { p, clip } = captions();
    expect(err(p, [{ op: 'captions.editWord', clipId: clip.id, index: 2, start: 0 }]).code).toBe('BAD_TIME');
  });
  it('still accepts a start between its neighbours', () => {
    const { p, clip } = captions();
    const s = (clip.words[0].start + clip.words[1].start) / 2;
    ok(p, [{ op: 'captions.editWord', clipId: clip.id, index: 0, start: s - 0.001 }]);
  });
});

describe('timeline.removeWords on sub-frame words (core-6)', () => {
  const tr = (words: { id: string; start: number; end: number }[]) => ({ m_v: { ...fixtureTranscript(), words: [{ id: 'a', text: 'hello', start: 0.1, end: 0.4 }, ...words.map((w) => ({ ...w, text: 'um' })), { id: 'z', text: 'bye', start: 3, end: 3.4 }] } });
  it('cuts one frame for a word shorter than a frame', () => {
    const p = ok(T(), [{ op: 'timeline.removeWords', wordIds: ['u'] }], { transcripts: tr([{ id: 'u', start: 0.505, end: 0.515 }]) });
    expect(p.project.tracks[0].clips[0].duration).toBeLessThan(5);
    expect(p.warnings).toEqual([]);
  });
  it('warns when a requested word produced no cut', () => {
    const p = ok(T(), [{ op: 'timeline.removeWords', wordIds: ['u'] }], { transcripts: tr([{ id: 'u', start: 0.5, end: 0.5 }]) });
    expect(p.project.tracks[0].clips.map((c) => c.duration)).toEqual([5, 5]);
    expect(p.warnings.join(' ')).toContain('for u:');
  });
});

describe('transcript.replace punctuation (core-7)', () => {
  it('carries trailing punctuation onto the replacement, no stray word', () => {
    const base = fixtureTranscript();
    const words = [{ id: 'a', text: 'in', start: 0, end: 0.2 }, { id: 'b', text: 'new', start: 0.3, end: 0.5 }, { id: 'c', text: 'york.', start: 0.6, end: 0.9 }];
    const r = ok(T(), [{ op: 'transcript.replace', mediaId: 'm_v', find: 'new york', replace: 'NYC' }], { transcripts: { m_v: { ...base, words } } });
    expect(r.transcripts.m_v.words.map((w: any) => w.text).filter(Boolean)).toEqual(['in', 'NYC.']);
  });
});

describe('muted clips do not double the spoken words (core-9)', () => {
  const withMuted = (muted: 'clip' | 'track', span = 5) => {
    const p = T();
    p.media.push({ id: 'm_w', kind: 'audio', path: 'media/w.wav', name: 'w.wav', probe: { duration: 20, hasAudio: true } } as any);
    p.tracks.push({ id: 't_cam2', kind: 'audio', name: 'Cam2', muted: muted === 'track', hidden: false, locked: false, clips: [{ id: 'c_w', type: 'audio', mediaId: 'm_w', start: 0, duration: span, in: 0, speed: 1, volume: 1, muted: muted === 'clip', fadeIn: 0, fadeOut: 0 } as any] });
    const words = Array.from({ length: 40 }, (_, i) => ({ id: `x_${i}`, text: `x${i}`, start: i * 0.5 + 0.05, end: i * 0.5 + 0.45 }));
    return { p: ProjectSchema.parse(p), transcripts: { m_v: fixtureTranscript(), m_w: { ...fixtureTranscript(), mediaId: 'm_w', words } } };
  };
  it('prefers words of audible clips', () => {
    for (const kind of ['clip', 'track'] as const) {
      const { p, transcripts } = withMuted(kind);
      const ws = timelineWords(p, transcripts);
      expect(ws.some((w) => w.mediaId === 'm_w'), kind).toBe(false);
      expect(ws.some((w) => w.mediaId === 'm_v')).toBe(true);
    }
  });
  it('falls back to muted words where no audible clip has words', () => {
    const { p, transcripts } = withMuted('clip', 12);
    const ws = timelineWords(p, transcripts);
    const muted = ws.filter((w) => w.mediaId === 'm_w');
    expect(muted.length).toBeGreaterThan(0);
    expect(muted.every((w) => w.start >= 9.5)).toBe(true);
  });
  it('an audible copy wins over a muted copy listed on an earlier track', () => {
    const p = T();
    p.tracks.unshift({ id: 't_backup', kind: 'audio', name: 'Backup', muted: false, hidden: false, locked: false, clips: [{ id: 'c_bk', type: 'audio', mediaId: 'm_v', start: 0, duration: 5, in: 0, speed: 1, volume: 1, muted: true, fadeIn: 0, fadeOut: 0 } as any] } as any);
    p.media.push({ id: 'm_w', kind: 'audio', path: 'media/w.wav', name: 'w.wav', probe: { duration: 20, hasAudio: true } } as any);
    p.tracks.push({ id: 't_vo', kind: 'audio', name: 'VO', muted: false, hidden: false, locked: false, clips: [{ id: 'c_vo', type: 'audio', mediaId: 'm_w', start: 0, duration: 10, in: 0, speed: 1, volume: 1, muted: false, fadeIn: 0, fadeOut: 0 } as any] } as any);
    const words = Array.from({ length: 20 }, (_, i) => ({ id: `x_${i}`, text: `x${i}`, start: i * 0.5 + 0.05, end: i * 0.5 + 0.45 }));
    const ws = timelineWords(ProjectSchema.parse(p), { m_v: fixtureTranscript(), m_w: { ...fixtureTranscript(), mediaId: 'm_w', words } });
    expect(ws.filter((w) => w.mediaId === 'm_v').length).toBe(20);
  });
  it('a muted clip with the only transcript still gives words', () => {
    const { p, transcripts } = withMuted('clip');
    const ws = timelineWords(p, { m_w: transcripts.m_w });
    expect(ws.length).toBeGreaterThan(0);
  });
});

describe('captions.generate on an explicit track (core-10)', () => {
  it('warns which clips were carved out', () => {
    const r = ok(T(), [{ op: 'captions.generate', trackId: 't_over' }], { transcripts: trs });
    expect(r.warnings.join(' ')).toContain('c_t');
  });
  it('does not warn on the default Captions track', () => {
    expect(ok(T(), [{ op: 'captions.generate' }], { transcripts: trs }).warnings).toEqual([]);
  });
});

describe('timeline.removeSilences cuts only where nobody talks (core-2)', () => {
  /** 20 s b-roll video (m_b) on V1 and a 20 s voice-over (m_vo) on A1; `extra` adds tracks. */
  const P = (extra: unknown[] = [], vo: Record<string, unknown> = {}, voTrack: Record<string, unknown> = {}) => ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_s', name: 'S',
    settings: { width: 1080, height: 1920, fps: 30 },
    media: [
      { id: 'm_b', kind: 'video', path: 'media/b.mp4', name: 'b.mp4', probe: { duration: 20, width: 1080, height: 1920, hasVideo: true, hasAudio: true } },
      { id: 'm_vo', kind: 'audio', path: 'media/vo.wav', name: 'vo.wav', probe: { duration: 20, hasAudio: true } },
      { id: 'm_music', kind: 'audio', path: 'media/music.mp3', name: 'music.mp3', probe: { duration: 60, hasAudio: true } },
    ],
    tracks: [
      { id: 't_v', kind: 'visual', name: 'V1', clips: [{ id: 'c_b', type: 'video', mediaId: 'm_b', start: 0, duration: 20 }] },
      { id: 't_a', kind: 'audio', name: 'A1', ...voTrack, clips: [{ id: 'c_vo', type: 'audio', mediaId: 'm_vo', start: 0, duration: 20, ...vo }] },
      ...extra,
    ],
  });
  const an = (mediaId: string, silences: { start: number; end: number }[]) => ({
    format: 'lynkmotion.analysis', version: 1, mediaId, probe: { duration: 60, hasVideo: false, hasAudio: true, rotation: 0 }, silences, scenes: [],
  }) as any;
  /** The voice-over is speech because its transcript has words; music has none. */
  const transcripts = { m_vo: { format: 'lynkmotion.transcript', version: 1, mediaId: 'm_vo', provider: 'test', words: [{ id: 'w_0', text: 'Hallo', start: 0.5, end: 1 }] } } as any;
  const music = (clip: Record<string, unknown> = {}, track: Record<string, unknown> = {}) => ({ id: 't_m', kind: 'audio', name: 'Music', ...track, clips: [{ id: 'c_m', type: 'audio', mediaId: 'm_music', start: 0, duration: 20, ...clip }] });
  const total = (p: Project, trackId: string) => p.tracks.find((t) => t.id === trackId)!.clips.reduce((s, c) => s + c.duration, 0);
  const cut = (p: Project, ops: Record<string, unknown> = {}, analysis: Record<string, unknown> = {}) => ok(p, [{ op: 'timeline.removeSilences', padding: 0, ...ops }], { analysis, transcripts });

  it('music never blocks: un-ducked, ducked or unanalysed music under analysed speech, the speech silences are cut', () => {
    const base = { m_b: an('m_b', [{ start: 0, end: 20 }]), m_vo: an('m_vo', [{ start: 4, end: 6 }]) };
    for (const [clip, withAnalysis] of [[{}, true], [{ duckUnderSpeech: -12 }, true], [{}, false], [{}, true, { locked: true }]] as const) {
      const analysis = withAnalysis ? { ...base, m_music: an('m_music', []) } : base;
      const r = cut(P([music(clip)]), {}, analysis);
      expect(total(r.project, 't_a'), JSON.stringify(clip)).toBeCloseTo(18, 5);
      // never named as a blocker (un-ducked music that was cut is named as music, see below)
      expect(r.warnings.join(' ')).not.toContain('c_m (');
      expect(timelineSilences(P([music(clip)]), { analysis, transcripts })).toEqual([{ start: 4, end: 6 }]);
    }
  });

  it('keeps an unanalysed voice-over under analysed silent b-roll, and says why', () => {
    const analysis = { m_b: an('m_b', [{ start: 0, end: 20 }]) };
    const r = cut(P(), { padding: 0.12 }, analysis);
    expect(total(r.project, 't_a')).toBeCloseTo(20, 5);
    expect(total(r.project, 't_v')).toBeCloseTo(20, 5);
    expect(r.warnings.join(' ')).toContain('c_vo (not analysed yet)');
    expect(r.silences?.blocked).toEqual([{ clipId: 'c_vo', mediaId: 'm_vo', reason: 'not analysed yet' }]);
    expect(timelineSilences(P(), { analysis, transcripts })).toEqual([]);
  });

  it('names an untranscribed voice-over that was cut as music', () => {
    // the verifier's original setup: the voice-over is neither transcribed nor analysed, the b-roll is silent
    const analysis = { m_b: an('m_b', [{ start: 0, end: 20 }]) };
    const said = 'c_vo counts as music because it has no transcript; if it is speech, transcribe it and run removeSilences again (undo restores this cut).';
    const r = ok(P(), [{ op: 'timeline.removeSilences', padding: 0 }], { analysis });
    expect(r.warnings).toContain(said);
    expect(r.silences).toEqual({ cut: 1, blocked: [], music: [{ clipId: 'c_vo', mediaId: 'm_vo' }] });
    // not when it is ducked, transcribed, or on a locked track (then it is not cut)
    for (const [p, trs] of [[P([], { duckUnderSpeech: -12 }), {}], [P(), transcripts], [P([], {}, { locked: true }), {}]] as const) {
      const w = ok(p, [{ op: 'timeline.removeSilences', padding: 0 }], { analysis, transcripts: trs }).warnings.join(' ');
      expect(w).not.toContain('counts as music');
    }
    // nor when it is not audible: muted, on a muted track, or at volume 0 (it is cut all the same)
    for (const p of [P([], { muted: true }), P([], {}, { muted: true }), P([], { volume: 0 })]) {
      const m = ok(p, [{ op: 'timeline.removeSilences', padding: 0 }], { analysis });
      expect(m.warnings.join(' ')).not.toContain('counts as music');
      expect(m.silences?.music).toEqual([]);
    }
  });

  it('a locked voice-over still votes: silent unlocked b-roll is not cut where the voice-over speaks', () => {
    const analysis = { m_b: an('m_b', [{ start: 0, end: 20 }]), m_vo: an('m_vo', [{ start: 4, end: 6 }]) };
    const r = cut(P([], {}, { locked: true }), {}, analysis);
    expect(total(r.project, 't_v')).toBeCloseTo(18, 5);
    expect(total(r.project, 't_a')).toBeCloseTo(20, 5);
    // the voice-over has words: where it blocks, someone talks, which needs no warning
    expect(r.warnings).toEqual([]);
  });

  it('cuts nothing with only music on the timeline', () => {
    const only = (clip: Record<string, unknown>) => ProjectSchema.parse({ ...P(), tracks: [music(clip)] });
    const analysis = { m_music: an('m_music', [{ start: 10, end: 20 }]) };
    for (const clip of [{}, { duckUnderSpeech: -12 }]) {
      const r = cut(only(clip), {}, analysis);
      expect(total(r.project, 't_m')).toBeCloseTo(20, 5);
      expect(r.warnings.join(' ')).toContain('no audible clip counts as speech');
      // nothing cut and nothing blocked: the studio says "Geen stiltes gevonden"
      expect(r.silences).toEqual({ cut: 0, blocked: [], music: [] });
      expect(timelineSilences(only(clip), { analysis, transcripts })).toEqual([]);
    }
  });

  it('cuts the overlap of two analysed clips\' silences and names the clip that blocked the rest', () => {
    const analysis = { m_b: an('m_b', [{ start: 2, end: 8 }]), m_vo: an('m_vo', [{ start: 5, end: 12 }]) };
    const r = cut(P(), {}, analysis);
    expect(total(r.project, 't_a')).toBeCloseTo(17, 5);
    const vo = r.project.tracks.find((t) => t.id === 't_a')!.clips as any[];
    expect(vo.map((c) => [c.start, c.in])).toEqual([[0, 0], [5, 8]]);
    expect(timelineSilences(P(), { analysis, transcripts })).toEqual([{ start: 5, end: 8 }]);
    // padding keeps air on the sides that border sound inside a clip
    expect(total(cut(P(), { padding: 0.1 }, analysis).project, 't_a')).toBeCloseTo(17.2, 5);
  });

  it('warns about a partly blocked cut even when other silences were cut', () => {
    // b-roll with sound (ambience) from 9 to 13 blocks the voice-over's silence at 10-12, not the one at 2-4
    const analysis = { m_b: an('m_b', [{ start: 0, end: 9 }, { start: 13, end: 20 }]), m_vo: an('m_vo', [{ start: 2, end: 4 }, { start: 10, end: 12 }]) };
    const r = cut(P(), {}, analysis);
    expect(total(r.project, 't_a')).toBeCloseTo(18, 5);
    const w = r.warnings.join(' ');
    expect(w).toContain('c_b (has sound there)');
    expect(w).not.toContain('c_vo');
    // the same, structured, for the studio
    expect(r.silences).toEqual({ cut: 1, blocked: [{ clipId: 'c_b', mediaId: 'm_b', reason: 'has sound there' }], music: [] });
  });

  it('mediaIds limits the cuts to those media, and another clip still blocks them', () => {
    const analysis = { m_b: an('m_b', [{ start: 0, end: 9 }, { start: 13, end: 20 }]), m_vo: an('m_vo', [{ start: 2, end: 4 }, { start: 10, end: 12 }]) };
    // the b-roll's own silences, cut only where the voice-over is silent too
    const r = cut(P(), { mediaIds: ['m_b'] }, analysis);
    expect(total(r.project, 't_v')).toBeCloseTo(18, 5);
    const vo = cut(P(), { mediaIds: ['m_vo'] }, analysis);
    expect(total(vo.project, 't_a')).toBeCloseTo(18, 5);
    expect(vo.warnings.join(' ')).toContain('c_b (has sound there)');
  });

  it('maps a sped-up clip\'s source silences onto the timeline', () => {
    // the voice-over plays 0-20 s of its source at speed 2 in 10 s; its silence at 4-8 s is 2-4 on the timeline
    const p = P([], { duration: 10, speed: 2 });
    const analysis = { m_b: an('m_b', []), m_vo: an('m_vo', [{ start: 4, end: 8 }]) };
    const muted = ProjectSchema.parse({ ...p, tracks: p.tracks.map((t) => (t.id === 't_v' ? { ...t, muted: true } : t)) });
    const r = cut(muted, {}, analysis);
    const vo = r.project.tracks.find((t) => t.id === 't_a')!.clips as any[];
    expect(vo.map((c) => [c.start, c.in, c.duration])).toEqual([[0, 0, 2], [2, 8, 6]]);
    expect(timelineSilences(muted, { analysis, transcripts })).toEqual([{ start: 2, end: 4 }]);
  });
});

describe('project.update with a new fps or size (core-11)', () => {
  const onGrid = (p: Project) => p.tracks.flatMap((t) => t.clips).every((c) => {
    const f = (v: number) => Math.abs(v * p.settings.fps - Math.round(v * p.settings.fps)) < 1e-6;
    return f(c.start) && f(c.duration);
  });

  it('snaps clip starts and durations to the new frame grid', () => {
    const p = ok(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { id: 'c_x', type: 'text', text: 'x', start: 3.1, duration: 0.5 } }]).project;
    const r = ok(p, [{ op: 'project.update', settings: { fps: 25 } }]);
    expect(onGrid(r.project)).toBe(true);
    const x = r.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'c_x')!;
    expect(x.start).toBeCloseTo(3.12, 6);
    expect(x.start + x.duration).toBeCloseTo(3.6, 6);
  });

  it('warns about clips with pixel positions or sizes on a new size, and rescales nothing', () => {
    const p = ok(fixtureProject(), [
      { op: 'clip.update', id: 'c_t', set: { transform: { x: 900 } } },
      { op: 'clip.add', trackId: 't_over', clip: { id: 'c_s', type: 'shape', shape: 'rect', start: 4, duration: 1 } },
    ]).project;
    const r = ok(p, [{ op: 'project.update', settings: { width: 1080, height: 1080 } }]);
    const w = r.warnings.join(' ');
    expect(w).toContain('c_t');
    expect(w).toContain('c_s');
    expect(w).not.toMatch(/\bc_a\b/);
    const t = r.project.tracks.flatMap((x) => x.clips).find((c) => c.id === 'c_t') as any;
    expect(t.transform.x).toBe(900);
  });

  it('keeps a media clip that uses its whole source inside the source on 24 to 60 fps, and its neighbour adjacent', () => {
    const P = (fps: number) => ProjectSchema.parse({
      format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_f', name: 'F', settings: { width: 1080, height: 1920, fps },
      media: [{ id: 'm_v', kind: 'video', path: 'media/v.mp4', name: 'v.mp4', probe: { duration: 10.0217, width: 1080, height: 1920, hasVideo: true, hasAudio: true } }],
      tracks: [{ id: 't_v', kind: 'visual', name: 'V1', clips: [] }],
    });
    const p = ok(P(24), [
      { op: 'clip.add', trackId: 't_v', clip: { id: 'c_v', type: 'video', mediaId: 'm_v' } },
      { op: 'clip.add', trackId: 't_v', clip: { id: 'c_n', type: 'text', text: 'Next', start: 241 / 24, duration: 1 } },
    ]).project;
    const r = ok(p, [{ op: 'project.update', settings: { fps: 60 } }]);
    expect(onGrid(r.project)).toBe(true);
    const [v, n] = r.project.tracks[0].clips as any[];
    expect(v.start + v.duration).toBeCloseTo(601 / 60, 9);
    expect(v.in + v.duration * v.speed).toBeLessThanOrEqual(10.0217);
    expect(n.start).toBeCloseTo(v.start + v.duration, 9);
  });

  it('keeps adjacent clips adjacent when the fps drops, without pushing a one-frame clip into its neighbour', () => {
    const p = ProjectSchema.parse({
      format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_f', name: 'F', settings: { width: 1080, height: 1920, fps: 60 },
      media: [{ id: 'm_v', kind: 'video', path: 'media/v.mp4', name: 'v.mp4', probe: { duration: 20, width: 1080, height: 1920, hasVideo: true, hasAudio: true } }],
      tracks: [{ id: 't_v', kind: 'visual', name: 'V1', clips: [
        { id: 'c1', type: 'video', mediaId: 'm_v', start: 0, duration: 1 / 60, in: 0 },
        { id: 'c2', type: 'video', mediaId: 'm_v', start: 1 / 60, duration: 59 / 60, in: 5 },
        { id: 'c3', type: 'text', text: 'x', start: 1, duration: 1 },
      ] }],
    });
    const r = ok(p, [{ op: 'project.update', settings: { fps: 24 } }]);
    expect(onGrid(r.project)).toBe(true);
    const [c1, c2, c3] = r.project.tracks[0].clips as any[];
    expect([c1.start, c1.duration]).toEqual([0, 1 / 24]);
    expect(c2.start).toBeCloseTo(1 / 24, 9);
    expect(c2.start + c2.duration).toBeCloseTo(1, 9);
    // the head that c1 now covers is trimmed off c2, so c2 still shows the same source at the same time
    expect(c2.in).toBeCloseTo(5 + 1 / 24, 9);
    expect([c3.start, c3.duration]).toEqual([1, 1]);
  });

  it('names every text and captions clip on a new size: preset font sizes are pixels', () => {
    // new ids are random: pin them so the captions id starts with "a" (c_aaaaaaaa), which must not count as c_a
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView>(a: T): T => { new Uint8Array(a.buffer, a.byteOffset, a.byteLength).fill(0); return a; });
    const p = ok(fixtureProject(), [
      { op: 'clip.add', trackId: 't_over', clip: { id: 'c_p', type: 'text', text: 'Preset', start: 4, duration: 1, style: { preset: 'bold-pop' } } },
      { op: 'captions.generate' },
    ], { transcripts: { m_v: fixtureTranscript() } }).project;
    const caps = p.tracks.flatMap((t) => t.clips).find((c) => c.type === 'captions')!;
    expect(caps.id).toBe('c_aaaaaaaa');
    const w = ok(p, [{ op: 'project.update', settings: { width: 720, height: 1280 } }]).warnings.join(' ');
    for (const id of ['c_t', 'c_p', caps.id]) expect(w).toContain(id);
    expect(w).not.toMatch(/\bc_a\b/);
  });

  it('does not warn when the size and fps stay the same', () => {
    const p = ok(fixtureProject(), [{ op: 'clip.update', id: 'c_t', set: { transform: { x: 900 } } }]).project;
    const r = ok(p, [{ op: 'project.update', name: 'Same', settings: { width: 1080, height: 1920, fps: 30 } }]);
    expect(r.warnings).toEqual([]);
    expect(r.project.tracks).toEqual(p.tracks);
  });
});
