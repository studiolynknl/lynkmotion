import { ProjectSchema, type Analysis, type Project, type Transcript } from '../src/index.ts';

export function fixtureProject(): Project {
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 0, id: 'prj_test', name: 'Test',
    settings: { width: 1080, height: 1920, fps: 30 },
    media: [
      { id: 'm_v', kind: 'video', path: 'media/v.mp4', name: 'v.mp4', probe: { duration: 20, width: 1080, height: 1920, fps: 30, hasVideo: true, hasAudio: true } },
      { id: 'm_img', kind: 'image', path: 'media/logo.png', name: 'logo.png', probe: { duration: 0, width: 400, height: 400, hasVideo: true } },
      { id: 'm_music', kind: 'audio', path: 'media/music.mp3', name: 'music.mp3', probe: { duration: 60, hasAudio: true } },
    ],
    tracks: [
      { id: 't_main', kind: 'visual', name: 'Main', clips: [
        { id: 'c_a', type: 'video', mediaId: 'm_v', start: 0, duration: 5, in: 0 },
        { id: 'c_b', type: 'video', mediaId: 'm_v', start: 5, duration: 5, in: 10 },
      ] },
      { id: 't_over', kind: 'visual', name: 'Overlay', clips: [
        { id: 'c_t', type: 'text', start: 1, duration: 2, text: 'Hello' },
      ] },
      { id: 't_audio', kind: 'audio', name: 'Music', clips: [] },
    ],
  });
}

/** Words every 0.5s in source time: "w0".."w39" covering 0..20s of m_v. */
export function fixtureTranscript(): Transcript {
  const words = Array.from({ length: 40 }, (_, i) => ({ id: `w_${i}`, text: `word${i}${i % 8 === 7 ? '.' : ''}`, start: i * 0.5, end: i * 0.5 + 0.4 }));
  return { format: 'lynkmotion.transcript', version: 1, mediaId: 'm_v', provider: 'test', words };
}

export function fixtureAnalysis(): Analysis {
  return {
    format: 'lynkmotion.analysis', version: 1, mediaId: 'm_v',
    probe: { duration: 20, hasVideo: true, hasAudio: true, rotation: 0 },
    silences: [{ start: 2, end: 3 }, { start: 11, end: 11.3 }, { start: 13, end: 14 }],
    scenes: [],
  };
}
