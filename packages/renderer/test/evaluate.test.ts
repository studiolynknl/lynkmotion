import { describe, expect, it } from 'vitest';
import { ProjectSchema, type Project } from '@lynkmotion/core';
import { evaluateFrame } from '../src/evaluate.ts';

function project(tracks: unknown[], media: unknown[] = []): Project {
  return ProjectSchema.parse({ format: 'lynkmotion.project', version: 1, id: 'prj_t', settings: { width: 1000, height: 2000, fps: 30 }, media, tracks });
}
const text = (extra: Record<string, unknown> = {}) => ({ id: 'c_t', type: 'text', start: 1, duration: 2, text: 'Hi there friend', ...extra });
const vid = { id: 'm_v', kind: 'video', path: 'v.mp4', name: 'v', probe: { duration: 10, width: 1000, height: 2000, hasVideo: true, hasAudio: true } };

describe('evaluateFrame', () => {
  it('returns only clips active at t, bottom track first', () => {
    const p = project([
      { id: 't1', kind: 'visual', clips: [{ id: 'c_v', type: 'video', mediaId: 'm_v', start: 0, duration: 5 }] },
      { id: 't2', kind: 'visual', clips: [text()] },
    ], [vid]);
    expect(evaluateFrame(p, 0.5).map((n) => n.clip.id)).toEqual(['c_v']);
    expect(evaluateFrame(p, 1.5).map((n) => n.clip.id)).toEqual(['c_v', 'c_t']);
    expect(evaluateFrame(p, 3).map((n) => n.clip.id)).toEqual(['c_v']);
  });

  it('defaults to the frame centre and computes video source time', () => {
    const p = project([{ id: 't1', kind: 'visual', clips: [{ id: 'c_v', type: 'video', mediaId: 'm_v', start: 1, duration: 3, in: 2, speed: 2 }] }], [vid]);
    const [n] = evaluateFrame(p, 2);
    expect([n.x, n.y]).toEqual([500, 1000]);
    expect(n.sourceTime).toBeCloseTo(4);
  });

  it('popIn scales from 0 to 1', () => {
    const p = project([{ id: 't', kind: 'visual', clips: [text({ animations: [{ preset: 'popIn', duration: 0.5 }] })] }]);
    expect(evaluateFrame(p, 1)[0].scaleX).toBeCloseTo(0, 3);
    expect(evaluateFrame(p, 1.5)[0].scaleX).toBeCloseTo(1, 3);
    expect(evaluateFrame(p, 2)[0].scaleX).toBeCloseTo(1, 3);
  });

  it('fadeOut ends at opacity 0 at the clip end', () => {
    const p = project([{ id: 't', kind: 'visual', clips: [text({ animations: [{ preset: 'fadeOut', duration: 0.5 }] })] }]);
    expect(evaluateFrame(p, 2.25)[0].opacity).toBe(1);
    expect(evaluateFrame(p, 2.75)[0].opacity).toBeCloseTo(0.5, 1);
    expect(evaluateFrame(p, 2.999)[0].opacity).toBeLessThan(0.01);
  });

  it('interpolates keyframes with easing', () => {
    const p = project([{ id: 't', kind: 'visual', clips: [text({ keyframes: { x: [{ t: 0, value: 0, easing: 'linear' }, { t: 1, value: 100 }] } })] }]);
    expect(evaluateFrame(p, 1.5)[0].x).toBeCloseTo(50);
    expect(evaluateFrame(p, 2.5)[0].x).toBeCloseTo(100);
  });

  it('crossfade draws the previous clip underneath with the next fading in', () => {
    const p = project([{ id: 't1', kind: 'visual', clips: [
      { id: 'c_a', type: 'video', mediaId: 'm_v', start: 0, duration: 2 },
      { id: 'c_b', type: 'video', mediaId: 'm_v', start: 2, duration: 2, in: 5, transitionIn: { type: 'crossfade', duration: 1 } },
    ] }], [vid]);
    const nodes = evaluateFrame(p, 2.5);
    expect(nodes.map((n) => n.clip.id)).toEqual(['c_a', 'c_b']);
    expect(nodes[0].sourceTime).toBeCloseTo(2.5);
    expect(nodes[1].opacity).toBeGreaterThan(0.2);
    expect(nodes[1].opacity).toBeLessThan(0.8);
  });

  it('captions expose the current page and active word', () => {
    const words = [
      { text: 'one', start: 0, end: 0.4, page: 0 }, { text: 'two', start: 0.5, end: 0.9, page: 0 },
      { text: 'three', start: 1.0, end: 1.4, page: 1 },
    ];
    const p = project([{ id: 't', kind: 'visual', clips: [{ id: 'c_c', type: 'captions', start: 0, duration: 3, words, style: { mode: 'karaoke' } }] }]);
    const a = evaluateFrame(p, 0.6)[0].captions!;
    expect(a.words.map((w) => w.text)).toEqual(['one', 'two']);
    expect(a.activeIndex).toBe(1);
    const b = evaluateFrame(p, 1.2)[0].captions!;
    expect(b.words.map((w) => w.text)).toEqual(['three']);
    expect(evaluateFrame(p, 1.95)[0].captions!.words).toHaveLength(1); // held 0.6s after the last word
    expect(evaluateFrame(p, 2.5)[0].captions!.words).toHaveLength(0);
  });

  it('typewriter reveals characters progressively', () => {
    const p = project([{ id: 't', kind: 'visual', clips: [text({ animations: [{ preset: 'typewriter', duration: 1 }] })] }]);
    expect(evaluateFrame(p, 1.5)[0].textReveal).toMatchObject({ preset: 'typewriter' });
    expect(evaluateFrame(p, 1.5)[0].textReveal!.progress).toBeCloseTo(0.5);
  });

  it('skips hidden tracks', () => {
    const p = project([{ id: 't', kind: 'visual', hidden: true, clips: [text()] }]);
    expect(evaluateFrame(p, 1.5)).toEqual([]);
  });
});
