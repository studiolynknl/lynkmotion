import { describe, expect, it } from 'vitest';
import {
  clipBox, coverage, mediaSize, ProjectSchema, sourceDisplaySize,
  type ImageClip, type MediaAsset, type Project, type VideoClip,
} from '../src/index.ts';

/** 1080×1920 project with one landscape (1920×1080) video clip, 4 s long. */
function project(clip: Record<string, unknown> = {}, probe: Record<string, unknown> = {}): Project {
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_g', name: 'G',
    settings: { width: 1080, height: 1920, fps: 30 },
    media: [{ id: 'm_l', kind: 'video', path: 'media/l.mp4', name: 'l.mp4', probe: { duration: 10, width: 1920, height: 1080, fps: 30, hasVideo: true, ...probe } }],
    tracks: [{ id: 't_v', kind: 'visual', name: 'V', clips: [{ id: 'c_v', type: 'video', mediaId: 'm_l', start: 0, duration: 4, ...clip }] }],
  });
}
const clipOf = (p: Project) => p.tracks[0].clips[0] as VideoClip;
const mediaOf = (p: Project) => p.media[0] as MediaAsset;

describe('geometry', () => {
  it('sourceDisplaySize uses probe display dims for a rotated phone video', () => {
    const p = project({}, { width: 1080, height: 1920, rotation: 90 });
    expect(sourceDisplaySize(mediaOf(p))).toEqual({ width: 1080, height: 1920 });
  });

  it('mediaSize cover of 1920x1080 into a 1080x1920 frame', () => {
    const p = project({ fit: 'cover' });
    const s = mediaSize(p, clipOf(p), mediaOf(p));
    expect(s.w).toBeCloseTo(3413.333, 2);
    expect(s.h).toBeCloseTo(1920, 6);
  });

  it('mediaSize contain into a half-frame viewport', () => {
    const p = project({ fit: 'contain', viewport: { x: 0, y: 0, width: 1080, height: 960 } });
    const s = mediaSize(p, clipOf(p), mediaOf(p));
    expect(s.w).toBeCloseTo(1080, 6);
    expect(s.h).toBeCloseTo(607.5, 6);
  });

  it('mediaSize with crop left 0.25 and cover', () => {
    const p = project({ fit: 'cover', crop: { left: 0.25 } });
    const s = mediaSize(p, clipOf(p), mediaOf(p));
    expect(s.w).toBeCloseTo(2560, 6);
    expect(s.h).toBeCloseTo(1920, 6);
    expect(s.crop).toEqual({ sx: 480, sy: 0, sw: 1440, sh: 1080 });
  });

  it('mediaSize fit none uses the display size', () => {
    const p = project({ fit: 'none' });
    const s = mediaSize(p, clipOf(p), mediaOf(p));
    expect([s.w, s.h]).toEqual([1920, 1080]);
  });

  it('a centred cover clip covers the frame', () => {
    const p = project({ fit: 'cover' });
    const b = clipBox(p, clipOf(p), 1)!;
    expect(b.bounds.x).toBeCloseTo(540 - 3413.333 / 2, 2);
    const c = coverage(b, { x: 0, y: 0, width: 1080, height: 1920 });
    expect(c.covers).toBe(true);
    expect(c.uncovered).toEqual([]);
  });

  it('a contain clip has bars top and bottom', () => {
    const p = project({ fit: 'contain' });
    const c = coverage(clipBox(p, clipOf(p), 1)!, { x: 0, y: 0, width: 1080, height: 1920 });
    expect(c.covers).toBe(false);
    expect(c.uncovered).toEqual(['top', 'bottom']);
    expect(c.outside).toBeCloseTo(0, 6);
  });

  it('clipBox follows keyframes', () => {
    const p = project({ fit: 'cover', keyframes: { x: [{ t: 0, value: 540 }, { t: 1, value: -1000 }] } });
    const b = clipBox(p, clipOf(p), 1)!;
    expect(b.bounds.x).toBeCloseTo(-2706.667, 2);
    const c = coverage(b, { x: 0, y: 0, width: 1080, height: 1920 });
    expect(c.uncovered).toEqual(['right']);
    expect(c.outside).toBeGreaterThan(0.5);
  });

  it('clipBox includes animation presets', () => {
    const still = project({ fit: 'cover' });
    const moving = project({ fit: 'cover', animations: [{ preset: 'kenBurns' }] });
    const a = clipBox(still, clipOf(still), 2)!;
    const b = clipBox(moving, clipOf(moving), 2)!;
    expect(b.bounds.width).not.toBeCloseTo(a.bounds.width, 1);
  });

  it('the default position is the viewport centre', () => {
    const p = project({ fit: 'cover', viewport: { x: 0, y: 960, width: 1080, height: 960 } });
    const b = clipBox(p, clipOf(p), 1)!;
    expect(b.bounds.x + b.bounds.width / 2).toBeCloseTo(540, 6);
    expect(b.bounds.y + b.bounds.height / 2).toBeCloseTo(1440, 6);
    expect(coverage(b, { x: 0, y: 960, width: 1080, height: 960 }).covers).toBe(true);
  });

  it('rotation turns the corners', () => {
    const p = ProjectSchema.parse({
      format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_r', name: 'R',
      settings: { width: 1000, height: 1000, fps: 30 },
      media: [{ id: 'm_i', kind: 'image', path: 'media/i.png', name: 'i.png', probe: { duration: 0, width: 200, height: 100, hasVideo: true } }],
      tracks: [{ id: 't', kind: 'visual', name: 'T', clips: [{ id: 'c_i', type: 'image', mediaId: 'm_i', start: 0, duration: 2, fit: 'none', transform: { rotation: 90 } }] }],
    });
    const b = clipBox(p, p.tracks[0].clips[0] as ImageClip, 0.5)!;
    expect(b.bounds.width).toBeCloseTo(100, 6);
    expect(b.bounds.height).toBeCloseTo(200, 6);
  });

  it('text clips have no box in core', () => {
    const p = ProjectSchema.parse({
      format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_t', name: 'T',
      settings: { width: 1080, height: 1920, fps: 30 },
      tracks: [{ id: 't', kind: 'visual', name: 'T', clips: [{ id: 'c_t', type: 'text', start: 0, duration: 2, text: 'Hi' }] }],
    });
    expect(clipBox(p, p.tracks[0].clips[0] as never, 0.5)).toBeNull();
  });
});
