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
    const report = { cut: 1, blocked: [
      { clipId: 'c_b', mediaId: 'm_b', reason: 'has sound there' as const },
      { clipId: 'c_b2', mediaId: 'm_b', reason: 'has sound there' as const },
      { clipId: 'c_c', mediaId: 'm_c', reason: 'has sound there' as const },
    ], music: [] };
    expect(silenceNotice(report, project, nl, 'nl')).toBe('Niet overal geknipt: onder Strand.mp4 en Bos.mp4 klinkt nog geluid.');
    expect(silenceNotice(report, project, en, 'en')).toBe('Not cut everywhere: there is still sound under Strand.mp4 and Bos.mp4.');
  });

  it('names clips that are not analysed yet', () => {
    const report = { cut: 1, blocked: [{ clipId: 'c_vo', mediaId: 'm_vo', reason: 'not analysed yet' as const }], music: [] };
    expect(silenceNotice(report, project, nl, 'nl')).toBe('Niet overal geknipt: het geluid van Inspreektekst.wav is nog niet geanalyseerd.');
  });

  it('leaves clips cut as music to the agents: background music would toast on every cut', () => {
    expect(silenceNotice({ cut: 1, blocked: [], music: [{ clipId: 'c_vo', mediaId: 'm_vo' }] }, project, nl, 'nl')).toBeNull();
    const both = { cut: 1, blocked: [{ clipId: 'c_b', mediaId: 'm_b', reason: 'has sound there' as const }], music: [{ clipId: 'c_vo', mediaId: 'm_vo' }] };
    expect(silenceNotice(both, project, nl, 'nl')).toBe('Niet overal geknipt: onder Strand.mp4 klinkt nog geluid.');
  });

  it('says no silences were found when nothing was cut and nothing blocked', () => {
    expect(silenceNotice({ cut: 0, blocked: [], music: [] }, project, nl, 'nl')).toBe('Geen stiltes gevonden om weg te halen.');
    expect(silenceNotice({ cut: 0, blocked: [], music: [{ clipId: 'c_vo', mediaId: 'm_vo' }] }, project, en, 'en')).toBe('No silences found to remove.');
  });

  it('says nothing when silences were cut and none were kept', () => {
    expect(silenceNotice({ cut: 2, blocked: [], music: [{ clipId: 'c_vo', mediaId: 'm_vo' }] }, project, nl, 'nl')).toBeNull();
    expect(silenceNotice(undefined, project, nl, 'nl')).toBeNull();
  });
});
