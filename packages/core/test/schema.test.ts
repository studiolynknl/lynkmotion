import { describe, expect, it } from 'vitest';
import { ProgressSchema, ProjectSchema, createProject, projectDuration, validateProject } from '../src/index.ts';

const example = {
  format: 'lynkmotion.project', version: 1, revision: 12,
  id: 'prj_abcdefgh', name: 'Product launch reel',
  settings: { width: 1080, height: 1920, fps: 30, background: '#000000' },
  media: [{ id: 'm_talk', kind: 'video', path: 'media/talk.mp4', name: 'talk.mp4',
    probe: { duration: 42.1, width: 1080, height: 1920, fps: 29.97, hasAudio: true, hasVideo: true } }],
  tracks: [
    { id: 't_main', kind: 'visual', name: 'Main', clips: [
      { id: 'c_1', type: 'video', mediaId: 'm_talk', start: 0, duration: 6.5, in: 1.2 } ] },
    { id: 't_text', kind: 'visual', name: 'Titles', clips: [
      { id: 'c_title', type: 'text', start: 0.2, duration: 2.5, text: '3 tips for better reels',
        style: { preset: 'bold-title' },
        animations: [{ preset: 'popIn', duration: 0.4 }, { preset: 'fadeOut', duration: 0.3 }] } ] },
    { id: 't_audio', kind: 'audio', name: 'Music', clips: [] },
  ],
  markers: [],
};

describe('project schema', () => {
  it('parses the spec example and fills defaults', () => {
    const p = ProjectSchema.parse(example);
    const video = p.tracks[0].clips[0];
    expect(video.type).toBe('video');
    if (video.type !== 'video') throw new Error();
    expect(video.speed).toBe(1);
    expect(video.volume).toBe(1);
    expect(video.opacity).toBe(1);
    expect(video.fit).toBe('cover');
  });

  it('old markers without kind still validate', () => {
    const p = ProjectSchema.parse({ ...example, markers: [{ id: 'mk_1', t: 2, label: 'beat' }] });
    expect(p.markers[0].kind).toBe('marker');
    expect(validateProject({ ...example, markers: [{ id: 'mk_1', t: 2, kind: 'other' }] }).ok).toBe(false);
  });

  it('reports the path of an invalid field', () => {
    const bad = structuredClone(example);
    (bad.tracks[0].clips[0] as any).duration = -1;
    const r = validateProject(bad);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].path).toBe('tracks.0.clips.0.duration');
  });

  it('creates a default 9:16 project with three tracks', () => {
    const p = createProject({ name: 'X' });
    expect(p.settings).toMatchObject({ width: 1080, height: 1920, fps: 30 });
    expect(p.tracks.map((t) => t.kind)).toEqual(['visual', 'visual', 'audio']);
    expect(ProjectSchema.parse(p)).toBeTruthy();
  });

  it('computes duration as the end of the last clip', () => {
    expect(projectDuration(ProjectSchema.parse(example))).toBeCloseTo(6.5);
  });
});

describe('progress', () => {
  const p = { steps: ['Cut'], current: 0, source: 'mcp' };
  it('caps etaSeconds at one day', () => {
    expect(ProgressSchema.safeParse({ ...p, etaSeconds: 86_400 }).success).toBe(true);
    expect(ProgressSchema.safeParse({ ...p, etaSeconds: 86_401 }).success).toBe(false);
    expect(ProgressSchema.safeParse({ ...p, etaSeconds: 1e12 }).success).toBe(false);
  });
});

describe('0.3.1 audio fields', () => {
  it('a 0.3.0 project re-serialises byte-identical (new fields stay absent)', () => {
    const once = JSON.stringify(ProjectSchema.parse(example), null, 2);
    const twice = JSON.stringify(ProjectSchema.parse(JSON.parse(once)), null, 2);
    expect(twice).toBe(once);
    expect(once).not.toMatch(/duckUnderSpeech|normalize|denoise/);
  });
  it('accepts the new fields on audio clips', () => {
    const p = ProjectSchema.parse({ ...example, tracks: [{ id: 't_a', kind: 'audio', name: 'M', clips: [
      { id: 'c_m', type: 'audio', mediaId: 'm_talk', start: 0, duration: 3, duckUnderSpeech: -12, normalize: true, denoise: false }] }] });
    expect(p.tracks[0].clips[0]).toMatchObject({ duckUnderSpeech: -12, normalize: true, denoise: false });
  });
});
