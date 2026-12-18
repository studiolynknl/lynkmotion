import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '@lynkmotion/core';
import { silenceNotice } from '../src/lib/silenceNotice.ts';
import { en, nl } from '../src/strings/index.ts';

const project = ProjectSchema.parse({
  format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_n', name: 'N', settings: { width: 1080, height: 1920, fps: 30 },
  media: [
    { id: 'm_b', kind: 'video', path: 'media/b.mp4', name: 'Strand.mp4', probe: { duration: 20, width: 1080, height: 1920, hasVideo: true, hasAudio: true } },
    { id: 'm_c', kind: 'video', path: 'media/c.mp4', name: 'Bos.mp4', probe: { duration: 20, width: 1080, height: 1920, hasVideo: true, hasAudio: true } },
    { id: 'm_vo', kind: 'audio', path: 'media/vo.wav', name: 'Inspreektekst.wav', probe: { duration: 20, hasAudio: true } },
  ],
  tracks: [],
});

describe('silenceNotice: the Stiltes weghalen toast in her language, from the structured report', () => {
  it('names the clips that still have sound there by their media names, once each', () => {
    const report = { blocked: [
      { clipId: 'c_b', mediaId: 'm_b', reason: 'has sound there' as const },
      { clipId: 'c_b2', mediaId: 'm_b', reason: 'has sound there' as const },
      { clipId: 'c_c', mediaId: 'm_c', reason: 'has sound there' as const },
    ], music: [] };
    expect(silenceNotice(report, project, nl, 'nl')).toBe('Niet overal geknipt: onder Strand.mp4 en Bos.mp4 klinkt nog geluid.');
    expect(silenceNotice(report, project, en, 'en')).toBe('Not cut everywhere: there is still sound under Strand.mp4 and Bos.mp4.');
  });

  it('names clips that are not analysed yet', () => {
    const report = { blocked: [{ clipId: 'c_vo', mediaId: 'm_vo', reason: 'not analysed yet' as const }], music: [] };
    expect(silenceNotice(report, project, nl, 'nl')).toBe('Niet overal geknipt: het geluid van Inspreektekst.wav is nog niet geanalyseerd.');
  });

  it('names an untranscribed clip that was cut as music, and says how to undo it', () => {
    const report = { blocked: [], music: [{ clipId: 'c_vo', mediaId: 'm_vo' }] };
    const text = silenceNotice(report, project, nl, 'nl')!;
    expect(text).toMatch(/^Telt als muziek \(niet uitgeschreven\): Inspreektekst\.wav\./);
    expect(text).toContain('Ongedaan maken');
    expect(text).not.toMatch(/[A-Za-z]+ (has|counts|sound there)/);
    expect(silenceNotice(report, project, en, 'en')).toMatch(/^Counts as music \(not transcribed\): Inspreektekst\.wav\./);
  });

  it('says nothing when nothing was kept or cut as music', () => {
    expect(silenceNotice({ blocked: [], music: [] }, project, nl, 'nl')).toBeNull();
    expect(silenceNotice(undefined, project, nl, 'nl')).toBeNull();
  });
});
