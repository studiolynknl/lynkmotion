/** Beat detection on the 8 kHz mono PCM the analysis decodes: tempo and beat times of music. */
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { beatsOf, detectBeats } from '../src/index.ts';
import { tempDir, wavOf } from './fixtures.ts';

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

  /**
   * 20 s of a kick drum (a sine falling from 105 Hz to 45 Hz, dying away over 0.1 s or so) at 0.05 on
   * every beat at 120 BPM, over a held A minor triad at `pad`, all scaled by `gain`.
   */
  function kickUnderPad(pad: number, gain: number) {
    const x = new Float64Array(20 * RATE);
    for (let i = 0; i < x.length; i++) {
      const t = i / RATE;
      x[i] = (pad / 3) * (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t));
    }
    const beats: number[] = [];
    for (let t = 0.25; t < 19.6; t += 0.5) {
      beats.push(t);
      for (let k = 0; k < 0.4 * RATE; k++) {
        const s = k / RATE;
        x[Math.round(t * RATE) + k] += 0.05 * Math.exp(-s / 0.12) * Math.sin(2 * Math.PI * (45 * s + 60 * 0.03 * (1 - Math.exp(-s / 0.03))));
      }
    }
    return { pcm: Int16Array.from(x, (v) => Math.round(v * gain * 32767)), beats };
  }

  // the floor that keeps steady tones out must let a soft but real pulse through, however loud the track
  for (const [pad, what] of [[0, 'alone'], [0.3, 'under a held chord']] as const) {
    for (const db of [0, -20, -30]) {
      it(`finds the beats of a kick drum ${what}, with the track lowered by ${-db} dB`, () => {
        const { pcm, beats } = kickUnderPad(pad, 10 ** (db / 20));
        const r = detectBeats(pcm, RATE);
        expect(r).not.toBeNull();
        expect(Math.abs(r!.bpm - 120)).toBeLessThanOrEqual(2);
        expect(matched(beats, r!.beats)).toBeGreaterThanOrEqual(0.9);
      });
    }
  }

  it('finds no beats in near-silence or a fade-out: dither, a tone a few steps high, a tick of one step, a chord dying away', () => {
    // a quiet track is lifted before its onsets are read; 16-bit rounding must not be lifted into a pulse
    const rand = random(3);
    const cases: Record<string, (i: number) => number> = {
      dither: () => Math.round(rand() + rand() - 1),
      'tone of 1.5 steps': (i) => Math.round(1.5 * Math.sin((2 * Math.PI * 220 * i) / RATE)),
      'tone of 30 steps': (i) => Math.round(30 * Math.sin((2 * Math.PI * 110 * i) / RATE)),
      'tick every 0.5 s': (i) => (i % (RATE / 2) === 0 ? 1 : 0),
      'chord fading out': (i) => Math.round(0.3 * 32767 * (1 - i / (10 * RATE)) * Math.sin((2 * Math.PI * 220 * i) / RATE) * Math.sin((2 * Math.PI * 329.63 * i) / RATE)),
    };
    const found = Object.entries(cases).filter(([, at]) => detectBeats(Int16Array.from({ length: 10 * RATE }, (_, i) => at(i)), RATE)).map(([name]) => name);
    expect(found).toEqual([]);
  });

  it('finds no beats in white noise', () => {
    const rand = random(7);
    const pcm = new Int16Array(10 * RATE);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round((rand() * 2 - 1) * 8000);
    expect(detectBeats(pcm, RATE)).toBeNull();
  });

  /** Steady tones from quiet to near full scale, from a low bass note to a high whistle. */
  const LEVELS = [0.02, 0.125, 0.5, 0.9];
  const FREQUENCIES = [80, 110, 220, 440, 1000, 2000];

  it('finds no beats in a steady tone, at any level or pitch', () => {
    const found: string[] = [];
    for (const level of LEVELS) {
      for (const hz of FREQUENCIES) {
        const pcm = new Int16Array(8 * RATE);
        for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(level * 32767 * Math.sin((2 * Math.PI * hz * i) / RATE));
        const r = detectBeats(pcm, RATE);
        if (r) found.push(`${hz} Hz at ${level}: ${r.beats.length} beats at ${r.bpm} BPM`);
      }
    }
    expect(found).toEqual([]);
  });

  it("finds no beats in a steady tone after FFmpeg's AAC encoder, the way music is imported", async () => {
    // the encoder adds a faint ripple that repeats with its frames: it must not read as a pulse
    const dir = tempDir();
    const tones = LEVELS.flatMap((level) => FREQUENCIES.map((hz) => ({ level, hz, file: join(dir, `${hz}-${level}.m4a`) })));
    for (const t of tones) writeFileSync(t.file.replace(/m4a$/, 'wav'), wavOf(48000, 8, (s) => t.level * Math.sin(2 * Math.PI * t.hz * s)));
    // stereo at the encoder's default bitrate, like the test music; one FFmpeg per level, side by side
    await Promise.all(LEVELS.map((level) => {
      const some = tones.filter((t) => t.level === level);
      const args = ['-v', 'error', '-nostdin', '-y', ...some.flatMap((t) => ['-i', t.file.replace(/m4a$/, 'wav')])];
      some.forEach((t, i) => args.push('-map', `${i}:a`, '-ac', '2', '-c:a', 'aac', t.file));
      return promisify(execFile)(process.env.LYNK_FFMPEG || 'ffmpeg', args, { timeout: 60_000 });
    }));
    const found: string[] = [];
    await Promise.all(tones.map(async (t) => {
      const r = await beatsOf(t.file);
      if (r.beats?.length) found.push(`${t.hz} Hz at ${t.level}: ${r.beats.length} beats at ${r.bpm} BPM`);
    }));
    expect(found).toEqual([]);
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
