import { describe, expect, it } from 'vitest';
import { applyOps, findClip, type Project } from '../src/index.ts';
import { fixtureAnalysis, fixtureProject, fixtureTranscript } from './fixtures.ts';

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
const clipsOf = (p: Project, trackId: string) => p.tracks.find((t) => t.id === trackId)!.clips;
const spans = (p: Project, trackId: string) => clipsOf(p, trackId).map((c) => [c.id, +c.start.toFixed(4), +c.duration.toFixed(4)]);

describe('applyOps basics', () => {
  it('does not mutate the input and bumps revision', () => {
    const p = fixtureProject();
    const before = JSON.stringify(p);
    const r = ok(p, [{ op: 'project.update', name: 'New' }]);
    expect(JSON.stringify(p)).toBe(before);
    expect(r.project.name).toBe('New');
    expect(r.project.revision).toBe(1);
  });

  it('is atomic: a failing op leaves nothing applied and names the op', () => {
    const p = fixtureProject();
    const e = err(p, [
      { op: 'project.update', name: 'X' },
      { op: 'clip.remove', id: 'c_a' },
      { op: 'clip.move', id: 'c_missing', start: 1 },
    ]);
    expect(e.opIndex).toBe(2);
    expect(e.code).toBe('NOT_FOUND');
    expect(e.hint).toBeTruthy();
  });

  it('never produces a project that fails the project schema', () => {
    const e = err(fixtureProject(), [{ op: 'project.update', settings: { width: 20000 } }]);
    expect(e.code).toBe('INVALID');
    expect(e.path).toBe('settings.width');
    expect(e.hint).toBeTruthy();
    ok(fixtureProject(), [{ op: 'project.update', settings: { width: 1080, height: 1350 } }]);
  });

  it('only accepts media ids that are safe to use in file names', () => {
    const asset = { kind: 'image', path: 'media/x.png', name: 'x.png', probe: { duration: 0, width: 10, height: 10, hasVideo: true } };
    for (const id of ['../../x', 'm_a/b', 'M_A', '']) {
      const e = err(fixtureProject(), [{ op: 'media.add', asset: { ...asset, id } }]);
      expect(e.code, id).toBe('INVALID');
      expect(e.path).toBe('asset.id');
    }
    ok(fixtureProject(), [{ op: 'media.add', asset: { ...asset, id: 'm_logo-2' } }]);
  });

  it('rejects unknown ops with a list of valid ones', () => {
    const e = err(fixtureProject(), [{ op: 'clip.explode', id: 'c_a' }]);
    expect(e.code).toBe('INVALID_OP');
    expect(e.hint).toMatch(/clip\.add/);
  });
});

describe('clip.add', () => {
  it('appends to the end of the track when start is omitted and fills media duration', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.add', trackId: 't_main', clip: { type: 'video', mediaId: 'm_v', in: 15 } }]);
    const c = clipsOf(r.project, 't_main')[2];
    expect(c.start).toBe(10);
    expect(c.duration).toBe(5);
    expect(r.created).toEqual([c.id]);
  });

  it('rejects misspelled fields instead of silently dropping them', () => {
    const op = err(fixtureProject(), [{ op: 'clip.move', id: 'c_a', at: 3 }]);
    expect(op.code).toBe('INVALID');
    expect(op.path).toBe('at');
    expect(op.message).toContain('"at"');
    expect(op.hint).toContain('start');
    const clip = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { type: 'text', text: 'Hi', start: 20, duration: 1, style: { fontsize: 90 } } }]);
    expect(clip.code).toBe('INVALID');
    expect(clip.path).toBe('clip.style.fontsize');
    expect(clip.hint).toContain('fontSize');
    const nested = err(fixtureProject(), [{ op: 'clip.update', id: 'c_a', set: { transform: { sclae: 2 } } }]);
    expect(nested.path).toBe('set.transform.sclae');
    expect(nested.hint).toContain('scale');
    const anim = err(fixtureProject(), [{ op: 'animation.add', clipId: 'c_a', animation: { preset: 'fadeIn', duraton: 1 } }]);
    expect(anim.path).toBe('animation.duraton');
    // fields that exist still work, including nested ones and nulls that delete
    ok(fixtureProject(), [{ op: 'clip.update', id: 'c_a', set: { transform: { scale: 2 }, opacity: null } }]);
  });

  it('rejects unknown style presets and built-in scenes instead of silently ignoring them', () => {
    const text = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { type: 'text', text: 'Hi', start: 20, duration: 1, style: { preset: 'bold-titel' } } }]);
    expect(text.code).toBe('INVALID');
    expect(text.path).toBe('clip.style.preset');
    expect(text.hint).toContain('bold-title');
    // caption presets are accepted on text clips too (the style lookup checks both tables)
    ok(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { type: 'text', text: 'Hi', start: 20, duration: 1, style: { preset: 'bold-pop' } } }]);
    const later = err(fixtureProject(), [
      { op: 'clip.add', trackId: 't_over', clip: { id: 'c_newtext', type: 'text', text: 'Hi', start: 20, duration: 1 } },
      { op: 'clip.update', id: 'c_newtext', set: { style: { preset: 'nope' } } },
    ]);
    expect(later.opIndex).toBe(1);
    expect(later.code).toBe('INVALID');
    const scene = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { type: 'three', scene: 'builtin:particle', start: 20, duration: 1 } }]);
    expect(scene.code).toBe('NOT_FOUND');
    expect(scene.hint).toContain('builtin:particles');
  });

  it('rejects overlap by default with a helpful hint', () => {
    const e = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_main', clip: { type: 'video', mediaId: 'm_v', start: 4, duration: 2 } }]);
    expect(e.code).toBe('CLIP_OVERLAP');
    expect(e.hint).toMatch(/overwrite|ripple/);
  });

  it('overwrite mode carves the range out of existing clips', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.add', trackId: 't_main', mode: 'overwrite', clip: { id: 'c_new', type: 'image', mediaId: 'm_img', start: 4, duration: 2 } }]);
    const s = spans(r.project, 't_main');
    expect(s[0]).toEqual(['c_a', 0, 4]);
    expect(s[1]).toEqual(['c_new', 4, 2]);
    expect(s[2][1]).toBe(6);
    expect(s[2][2]).toBe(4);
    const right = clipsOf(r.project, 't_main')[2];
    if (right.type !== 'video') throw new Error();
    expect(right.in).toBeCloseTo(11);
  });

  it('ripple mode pushes later clips', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.add', trackId: 't_main', mode: 'ripple', clip: { id: 'c_new', type: 'image', mediaId: 'm_img', start: 5, duration: 2 } }]);
    expect(spans(r.project, 't_main')).toEqual([['c_a', 0, 5], ['c_new', 5, 2], ['c_b', 7, 5]]);
  });

  it('rejects source overrun', () => {
    const e = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_main', clip: { type: 'video', mediaId: 'm_v', start: 10, in: 18, duration: 5 } }]);
    expect(e.code).toBe('SOURCE_RANGE');
  });

  it('rejects clip kinds on the wrong track kind', () => {
    const e = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_audio', clip: { type: 'text', text: 'x', duration: 1 } }]);
    expect(e.code).toBe('WRONG_TRACK_KIND');
  });

  it('snaps times to the frame grid', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { id: 'c_x', type: 'text', text: 'x', start: 4.012, duration: 1.0101 } }]);
    const c = findClip(r.project, 'c_x')!.clip;
    expect(c.start * 30).toBeCloseTo(Math.round(c.start * 30), 6);
    expect((c.start + c.duration) * 30).toBeCloseTo(Math.round((c.start + c.duration) * 30), 6);
  });

  it('reports schema errors with the field path', () => {
    const e = err(fixtureProject(), [{ op: 'clip.add', trackId: 't_over', clip: { type: 'text', text: 'x', duration: 1, opacity: 4 } }]);
    expect(e.code).toBe('INVALID');
    expect(e.path).toMatch(/opacity/);
  });
});

describe('clip editing', () => {
  it('moves a clip across tracks', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.move', id: 'c_t', start: 6 }]);
    expect(findClip(r.project, 'c_t')!.clip.start).toBe(6);
  });

  it('trims the left edge and advances the source in-point', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.trim', id: 'c_b', start: 6 }]);
    const c = findClip(r.project, 'c_b')!.clip;
    if (c.type !== 'video') throw new Error();
    expect([c.start, c.duration, c.in]).toEqual([6, 4, 11]);
  });

  it('splits a clip into two continuous halves', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.split', id: 'c_a', at: 2 }]);
    const [a, b] = clipsOf(r.project, 't_main');
    if (a.type !== 'video' || b.type !== 'video') throw new Error();
    expect([a.start, a.duration, a.in]).toEqual([0, 2, 0]);
    expect([b.start, b.duration, b.in]).toEqual([2, 3, 2]);
    expect(r.created).toEqual([b.id]);
  });

  it('ripple-removes a clip', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.remove', id: 'c_a', ripple: true }]);
    expect(spans(r.project, 't_main')).toEqual([['c_b', 0, 5]]);
  });

  it('updates nested fields with a deep merge and validates the result', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.update', id: 'c_t', set: { style: { color: '#ff0000' }, transform: { y: 300 } } }]);
    const c = findClip(r.project, 'c_t')!.clip;
    if (c.type !== 'text') throw new Error();
    expect(c.style.color).toBe('#ff0000');
    expect(c.transform.y).toBe(300);
    expect(c.transform.scale).toBe(1);
    expect(err(fixtureProject(), [{ op: 'clip.update', id: 'c_t', set: { type: 'video' } }]).code).toBe('INVALID');
  });

  it('refuses edits on locked tracks', () => {
    const r = ok(fixtureProject(), [{ op: 'track.update', id: 't_main', locked: true }]);
    expect(err(r.project, [{ op: 'clip.remove', id: 'c_a' }]).code).toBe('LOCKED_TRACK');
  });

  it('duplicates right after the original, rippling', () => {
    const r = ok(fixtureProject(), [{ op: 'clip.duplicate', id: 'c_a' }]);
    const s = spans(r.project, 't_main');
    expect(s.map((x) => x[1])).toEqual([0, 5, 10]);
    expect(s[1][0]).toBe(r.created[0]);
  });
});

describe('timeline ops', () => {
  it('ripple closes the gaps on a track, from a given time on', () => {
    const p = ok(fixtureProject(), [
      { op: 'clip.move', id: 'c_b', start: 8 },
      { op: 'clip.add', trackId: 't_main', clip: { id: 'c_c', type: 'video', mediaId: 'm_v', in: 0, start: 15, duration: 2 } },
    ]).project;
    const all = ok(p, [{ op: 'timeline.ripple', trackId: 't_main' }]);
    expect(spans(all.project, 't_main')).toEqual([['c_a', 0, 5], ['c_b', 5, 5], ['c_c', 10, 2]]);
    const later = ok(p, [{ op: 'timeline.ripple', trackId: 't_main', from: 9 }]);
    expect(spans(later.project, 't_main')).toEqual([['c_a', 0, 5], ['c_b', 8, 5], ['c_c', 13, 2]]);
    const locked = err(p, [{ op: 'track.update', id: 't_main', locked: true }, { op: 'timeline.ripple', trackId: 't_main' }]);
    expect(locked.code).toBe('LOCKED_TRACK');
  });

  it('removeRange ripples all unlocked tracks and splits straddlers', () => {
    const r = ok(fixtureProject(), [{ op: 'timeline.removeRange', start: 2, end: 6 }]);
    expect(spans(r.project, 't_main').map((s) => s.slice(1))).toEqual([[0, 2], [2, 4]]);
    const b = clipsOf(r.project, 't_main')[1];
    if (b.type !== 'video') throw new Error();
    expect(b.in).toBeCloseTo(11);
    expect(spans(r.project, 't_over')).toEqual([['c_t', 1, 1]]);
  });

  it('removeSilences cuts mapped silences with padding', () => {
    const ctx = { analysis: { m_v: fixtureAnalysis() } };
    const r = ok(fixtureProject(), [{ op: 'timeline.removeSilences', minDuration: 0.5, padding: 0.1 }], ctx);
    // c_a (src 0-5): silence 2-3 → cut 2.1-2.9 (0.8s). c_b (src 10-15 at tl 5): silence 13-14 → tl 8.1-8.9; 11-11.3 too short.
    const total = clipsOf(r.project, 't_main').reduce((s, c) => s + c.duration, 0);
    expect(total).toBeCloseTo(10 - 1.6, 5);
  });

  it('removeWords cuts the timeline range of the given words', () => {
    const ctx = { transcripts: { m_v: fixtureTranscript() } };
    // w_2 (src 1.0-1.4) .. w_3 (1.5-1.9) → timeline 1.0 .. 1.9
    const r = ok(fixtureProject(), [{ op: 'timeline.removeWords', wordIds: ['w_2', 'w_3'] }], ctx);
    const a = clipsOf(r.project, 't_main');
    expect(a[0].duration).toBeCloseTo(1);
    expect(a[1].start).toBeCloseTo(1);
    if (a[1].type !== 'video') throw new Error();
    expect(a[1].in).toBeCloseTo(1.9, 1);
  });

  it('removeWords without a transcript explains how to get one', () => {
    const e = err(fixtureProject(), [{ op: 'timeline.removeWords', wordIds: ['w_2'] }]);
    expect(e.code).toBe('NOT_FOUND');
    expect(e.hint).toMatch(/transcribe/);
  });
});

describe('captions, transcript, animation, templates, markers', () => {
  it('captions.generate builds a captions clip on a new top track', () => {
    const ctx = { transcripts: { m_v: fixtureTranscript() } };
    const r = ok(fixtureProject(), [{ op: 'captions.generate', preset: 'bold-pop' }], ctx);
    const top = r.project.tracks[r.project.tracks.length - 1];
    expect(top.name).toBe('Captions');
    const c = top.clips[0];
    if (c.type !== 'captions') throw new Error();
    // c_a: words 0..9 (src 0-5), c_b: words 20..29 (src 10-15)
    expect(c.words.length).toBe(20);
    expect(c.style.mode).toBe('wordPop');
    expect(c.words[10].start + c.start).toBeCloseTo(5, 5);
  });

  it('captions.editWord fixes text and removes empty words', () => {
    const ctx = { transcripts: { m_v: fixtureTranscript() } };
    const r1 = ok(fixtureProject(), [{ op: 'captions.generate' }], ctx);
    const id = r1.created[r1.created.length - 1];
    const r2 = ok(r1.project, [{ op: 'captions.editWord', clipId: id, index: 0, text: 'Hallo' }, { op: 'captions.editWord', clipId: id, index: 1, text: '' }]);
    const c = findClip(r2.project, id)!.clip;
    if (c.type !== 'captions') throw new Error();
    expect(c.words[0].text).toBe('Hallo');
    expect(c.words.length).toBe(19);
  });

  it('transcript.editWord and transcript.replace change transcripts, not the project', () => {
    const ctx = { transcripts: { m_v: fixtureTranscript() } };
    const r = ok(fixtureProject(), [
      { op: 'transcript.editWord', mediaId: 'm_v', wordId: 'w_0', text: 'Lynk' },
      { op: 'transcript.replace', mediaId: 'm_v', find: 'word1', replace: 'Motion' },
    ], ctx);
    expect(r.transcripts.m_v.words[0].text).toBe('Lynk');
    expect(r.transcripts.m_v.words[1].text).toBe('Motion');
    expect(ctx.transcripts.m_v.words[0].text).toBe('word0');
  });

  it('keyframe.set inserts sorted keyframes and replaces same-time ones', () => {
    const r = ok(fixtureProject(), [
      { op: 'keyframe.set', clipId: 'c_t', property: 'opacity', t: 1, value: 0 },
      { op: 'keyframe.set', clipId: 'c_t', property: 'opacity', t: 0, value: 1 },
      { op: 'keyframe.set', clipId: 'c_t', property: 'opacity', t: 1, value: 0.5 },
    ]);
    const c = findClip(r.project, 'c_t')!.clip as any;
    expect(c.keyframes.opacity.map((k: any) => [k.t, k.value])).toEqual([[0, 1], [1, 0.5]]);
  });

  it('animation.add replaces an existing in-preset', () => {
    const r = ok(fixtureProject(), [
      { op: 'animation.add', clipId: 'c_t', animation: { preset: 'fadeIn' } },
      { op: 'animation.add', clipId: 'c_t', animation: { preset: 'popIn' } },
      { op: 'animation.add', clipId: 'c_t', animation: { preset: 'float' } },
    ]);
    const c = findClip(r.project, 'c_t')!.clip as any;
    expect(c.animations.map((a: any) => a.preset)).toEqual(['popIn', 'float']);
  });

  it('template.apply creates a lower third on new tracks', () => {
    const r = ok(fixtureProject(), [{ op: 'template.apply', template: 'lowerThird', start: 1, params: { title: 'Lars', subtitle: 'Founder' } }]);
    expect(r.created.length).toBeGreaterThanOrEqual(2);
    const texts = r.project.tracks.flatMap((t) => t.clips).filter((c) => c.type === 'text').map((c: any) => c.text);
    expect(texts).toContain('Lars');
    expect(texts).toContain('Founder');
  });

  it('markers shift with ripple removal', () => {
    const r1 = ok(fixtureProject(), [{ op: 'marker.add', t: 8, label: 'beat' }]);
    const r2 = ok(r1.project, [{ op: 'timeline.removeRange', start: 0, end: 2 }]);
    expect(r2.project.markers[0].t).toBe(6);
  });

  it('marker.add stores a note', () => {
    const r = ok(fixtureProject(), [
      { op: 'marker.add', t: 3, label: 'Maak deze titel iets groter', kind: 'note' },
      { op: 'marker.add', t: 4, label: 'beat' },
    ]);
    expect(r.project.markers.map((m) => m.kind)).toEqual(['note', 'marker']);
    expect(r.project.markers[0].label).toBe('Maak deze titel iets groter');
  });

  it('track.remove refuses non-empty tracks unless forced', () => {
    expect(err(fixtureProject(), [{ op: 'track.remove', id: 't_main' }]).code).toBe('TRACK_NOT_EMPTY');
    expect(ok(fixtureProject(), [{ op: 'track.remove', id: 't_main', force: true }]).project.tracks.length).toBe(2);
  });
});
