/** Beat detection on the 8 kHz mono PCM the analysis decodes: tempo and beat times of music. */
import { describe, expect, it } from 'vitest';
import { detectBeats } from '../src/index.ts';

const RATE = 8000;

/** A seeded generator, so a failing run can be repeated. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/**
 * `seconds` of 8 kHz audio: 5 ms clicks (a 2 kHz burst) every beat from `first` on, over white noise
 * 30 dB below the clicks. `accent` scales every other click (the offbeats of a pattern), when given.
 */
function clickTrack(bpm: number, seconds: number, opts: { first?: number; noise?: number; offbeats?: number } = {}) {
  const rand = random(bpm * 1000 + seconds);
  const pcm = new Int16Array(Math.round(seconds * RATE));
  const click = 0.8 * 32767;
  const noise = click * (opts.noise ?? 10 ** (-30 / 20));
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round((rand() * 2 - 1) * noise * Math.sqrt(3));
  const period = 60 / bpm;
  const beats: number[] = [];
  const put = (t: number, gain: number) => {
    const start = Math.round(t * RATE);
    for (let k = 0; k < 0.005 * RATE && start + k < pcm.length; k++) {
      pcm[start + k] = Math.max(-32768, Math.min(32767, pcm[start + k] + Math.round(gain * click * Math.sin((2 * Math.PI * 2000 * k) / RATE))));
    }
  };
  for (let t = opts.first ?? 0.25; t < seconds - 0.005; t += period) {
    beats.push(t);
    put(t, 1);
    if (opts.offbeats && t + period / 2 < seconds - 0.005) put(t + period / 2, opts.offbeats);
  }
  return { pcm, beats };
}

/** Share of the true beats with a detected beat within 30 ms. */
function matched(truth: number[], found: number[]) {
  return truth.filter((t) => found.some((b) => Math.abs(b - t) <= 0.03)).length / truth.length;
}

describe('detectBeats', () => {
  for (const bpm of [90, 120, 128]) {
    it(`finds the tempo and the beats of a click track at ${bpm} BPM`, () => {
      const { pcm, beats } = clickTrack(bpm, 20);
      const r = detectBeats(pcm, RATE);
      expect(r).not.toBeNull();
      expect(Math.abs(r!.bpm - bpm)).toBeLessThanOrEqual(2);
      expect(matched(beats, r!.beats)).toBeGreaterThanOrEqual(0.9);
      for (const b of r!.beats) {
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThanOrEqual(20);
      }
    });
  }

  it('rounds beat times to milliseconds and the tempo to one decimal, in ascending order', () => {
    const r = detectBeats(clickTrack(128, 20).pcm, RATE)!;
    for (const b of r.beats) expect(b).toBe(Math.round(b * 1000) / 1000);
    expect(r.bpm).toBe(Math.round(r.bpm * 10) / 10);
    expect([...r.beats].sort((a, b) => a - b)).toEqual(r.beats);
  });

  it('keeps the quarter-note tempo when softer offbeats sit between the beats', () => {
    const { pcm, beats } = clickTrack(100, 20, { offbeats: 0.4 });
    const r = detectBeats(pcm, RATE)!;
    expect(Math.abs(r.bpm - 100)).toBeLessThanOrEqual(2);
    expect(matched(beats, r.beats)).toBeGreaterThanOrEqual(0.9);
  });

  it('finds no beats in white noise', () => {
    const rand = random(7);
    const pcm = new Int16Array(10 * RATE);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round((rand() * 2 - 1) * 8000);
    expect(detectBeats(pcm, RATE)).toBeNull();
  });

  it('finds no beats in silence or in audio under 4 s', () => {
    expect(detectBeats(new Int16Array(10 * RATE), RATE)).toBeNull();
    expect(detectBeats(clickTrack(120, 3.9).pcm, RATE)).toBeNull();
  });

  it('takes under 1.5 s for 3 minutes of audio', () => {
    const { pcm, beats } = clickTrack(120, 180);
    const started = performance.now();
    const r = detectBeats(pcm, RATE);
    const took = performance.now() - started;
    expect(took).toBeLessThan(1500);
    expect(matched(beats, r!.beats)).toBeGreaterThanOrEqual(0.9);
  });
});
