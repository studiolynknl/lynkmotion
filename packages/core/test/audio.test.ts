import { describe, expect, it } from 'vitest';
import {
  ProjectSchema, audioEnvelopes, clipGain, dbAt, duckBreakpoints, normalizeGainDb, speechRegions,
  type Analysis, type Project, type Transcript,
} from '../src/index.ts';

const probe = { duration: 20, width: 1080, height: 1920, fps: 30, hasVideo: true, hasAudio: true, rotation: 0 };
function make(clips: Record<string, unknown>[] = [], videoExtra: Record<string, unknown> = {}): Project {
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_a', name: 'A',
    settings: { width: 1080, height: 1920, fps: 30 },
    media: [
      { id: 'm_v', kind: 'video', path: 'media/v.mp4', name: 'v.mp4', probe },
      { id: 'm_a', kind: 'audio', path: 'media/a.mp3', name: 'a.mp3', probe: { ...probe, hasVideo: false } },
    ],
    tracks: [
      { id: 't_v', kind: 'visual', name: 'V', clips: [{ id: 'c_v', type: 'video', mediaId: 'm_v', start: 0, duration: 10, ...videoExtra }] },
      { id: 't_a', kind: 'audio', name: 'A', clips: [{ id: 'c_m', type: 'audio', mediaId: 'm_a', start: 0, duration: 10, ...clips[0] }] },
    ],
  });
}
const word = (id: string, start: number, end: number) => ({ id, text: id, start, end });
const transcript = (words: ReturnType<typeof word>[]) => ({ words }) as unknown as Transcript;
const noData = { transcripts: {}, analysis: {} };

describe('normalizeGainDb', () => {
  it('moves toward -14 LUFS, clamped to ±12 dB', () => {
    expect(normalizeGainDb(-20)).toBe(6);
    expect(normalizeGainDb(-30)).toBe(12);
    expect(normalizeGainDb(-5)).toBe(-9);
  });
  it('is 0 for unknown or silent loudness', () => {
    expect(normalizeGainDb(undefined)).toBe(0);
    expect(normalizeGainDb(-Infinity)).toBe(0);
    expect(normalizeGainDb(NaN)).toBe(0);
  });
});

describe('duckBreakpoints', () => {
  it('ramps down before speech and back up after', () => {
    const bp = duckBreakpoints([{ start: 2, end: 3 }], -12, { start: 0, end: 10 });
    const at = (t: number) => dbAt(bp, t);
    expect(at(1.8)).toBeCloseTo(0);
    expect(at(1.925)).toBeCloseTo(-6);
    expect(at(2.5)).toBeCloseTo(-12);
    expect(at(3.2)).toBeCloseTo(-6);
    expect(at(3.5)).toBeCloseTo(0);
  });
  it('dbAt is 0 with no points', () => expect(dbAt([], 5)).toBe(0));
});

describe('speechRegions', () => {
  it('merges words closer than the gap and skips the clip itself', () => {
    const p = make([{}]);
    const data = { transcripts: { m_v: transcript([word('w1', 1, 1.5), word('w2', 1.8, 2.2), word('w3', 5, 5.5)]) }, analysis: {} };
    expect(speechRegions(p, data, 'c_m')).toEqual([{ start: 1, end: 2.2 }, { start: 5, end: 5.5 }]);
    expect(speechRegions(p, data, 'c_v')).toEqual([]);
  });
  it('ignores muted clips', () => {
    const p = make([{}], { muted: true });
    const data = { transcripts: { m_v: transcript([word('w1', 1, 1.5)]) }, analysis: {} };
    expect(speechRegions(p, data, 'c_m')).toEqual([]);
  });
  it('uses non-silent ranges of analysed video without a transcript', () => {
    const p = make([{}]);
    const analysis = { m_v: { probe, silences: [{ start: 2, end: 6 }], scenes: [] } as unknown as Analysis };
    expect(speechRegions(p, { transcripts: {}, analysis }, 'c_m')).toEqual([{ start: 0, end: 2 }, { start: 6, end: 10 }]);
  });
  it('is empty without transcripts or analysis: no ducking, gain 1', () => {
    const p = make([{ duckUnderSpeech: -12 }]);
    expect(speechRegions(p, noData, 'c_m')).toEqual([]);
    const env = audioEnvelopes(p, noData).get('c_m')!;
    expect(dbAt(env.duck, 3)).toBe(0);
    const clip = p.tracks[1].clips[0];
    if (clip.type !== 'audio') throw new Error();
    expect(clipGain(clip, env, 3)).toBe(1);
  });
});

describe('audioEnvelopes and clipGain', () => {
  it('only covers clips that asked for it; normalize without loudness is 0 dB', () => {
    const p = make([{ normalize: true }]);
    const envs = audioEnvelopes(p, noData);
    expect([...envs.keys()]).toEqual(['c_m']);
    expect(envs.get('c_m')!.staticDb).toBe(0);
  });
  it('applies static and duck dB to the linear gain', () => {
    const p = make([{ normalize: true, duckUnderSpeech: -12 }]);
    const data = {
      transcripts: { m_v: transcript([word('w1', 2, 3)]) },
      analysis: { m_a: { probe, silences: [], scenes: [], loudness: { integrated: -20 } } as unknown as Analysis },
    };
    const env = audioEnvelopes(p, data).get('c_m')!;
    const clip = p.tracks[1].clips[0];
    if (clip.type !== 'audio') throw new Error();
    expect(clipGain(clip, env, 8)).toBeCloseTo(10 ** (6 / 20));
    expect(clipGain(clip, env, 2.5)).toBeCloseTo(10 ** (-6 / 20));
  });
  it('has no upper cap and applies fades on local time', () => {
    const p = make([{ volume: 2, fadeIn: 2 }]);
    const clip = p.tracks[1].clips[0];
    if (clip.type !== 'audio') throw new Error();
    expect(clipGain(clip, undefined, 5)).toBe(2);
    expect(clipGain(clip, undefined, 1)).toBeCloseTo(1);
  });
});
