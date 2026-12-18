import { describe, expect, it } from 'vitest';
import { audioEnvelopes, type Envelope, type Project } from '@lynkmotion/core';
import { slotGains } from '../src/preview/slotGains.ts';

const probe = { hasAudio: true, duration: 10 };
const media = (id: string) => ({ id, kind: 'audio', path: `${id}.wav`, probe });
const clip = (o: Record<string, unknown>) => ({ type: 'audio', mediaId: 'm', start: 0, duration: 10, in: 0, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0, muted: false, ...o });
const project = (clips: unknown[], track: Record<string, unknown> = {}) =>
  ({ media: [media('m')], tracks: [{ id: 't', kind: 'audio', muted: false, clips, ...track }] }) as unknown as Project;

describe('slotGains', () => {
  it('passes volumes above 100% through (no clamp)', () => {
    const g = slotGains(project([clip({ id: 'a', volume: 2 })]), new Map(), 1);
    expect(g.get('a')).toBe(2);
  });

  it('applies the envelope: -12 dB inside a ducked region, 1 outside', () => {
    const env: Envelope = { staticDb: 0, duck: [{ t: 0, db: 0 }, { t: 1, db: -12 }, { t: 5, db: -12 }, { t: 6, db: 0 }] };
    const p = project([clip({ id: 'a' })]);
    expect(slotGains(p, new Map([['a', env]]), 3).get('a')).toBeCloseTo(0.251, 3);
    expect(slotGains(p, new Map([['a', env]]), 8).get('a')).toBeCloseTo(1, 6);
  });

  it('is 0 for muted clips and muted tracks, and absent outside the clip', () => {
    expect(slotGains(project([clip({ id: 'a', muted: true })]), new Map(), 1).get('a')).toBe(0);
    expect(slotGains(project([clip({ id: 'a' })], { muted: true }), new Map(), 1).get('a')).toBe(0);
    expect(slotGains(project([clip({ id: 'a' })]), new Map(), 11).has('a')).toBe(false);
  });

  it('is 0 when the media has no audio', () => {
    const p = project([clip({ id: 'a' })]);
    (p.media[0] as { probe: unknown }).probe = { hasAudio: false, duration: 10 };
    expect(slotGains(p, new Map(), 1).get('a')).toBe(0);
  });

  it('hears a clip exactly when evaluateFrame shows it: from 1e-6 s before its start to 1e-6 s before its end', () => {
    const p = project([clip({ id: 'a', start: 0, duration: 0.2 }), clip({ id: 'b', start: 0.2, duration: 0.2 })]);
    const g = slotGains(p, new Map(), 0.2 - 5e-7);
    expect([...g.keys()]).toEqual(['b']);
    expect([...slotGains(p, new Map(), 0.4 - 5e-7).keys()]).toEqual([]);
  });

  it('works with real envelopes: a project with no speech never ducks', () => {
    const p = project([clip({ id: 'a', duckUnderSpeech: -12 })]);
    const env = audioEnvelopes(p, { transcripts: {}, analysis: {} });
    expect(slotGains(p, env, 3).get('a')).toBe(1);
  });
});
