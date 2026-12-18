import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema, type Project } from '@lynkmotion/core';
import { PreviewEngine } from '../src/preview/engine.ts';

/** Just enough of a media element for the engine: no decoding, play and pause flip `paused`. */
class FakeMedia {
  paused = true;
  currentTime = 0;
  readyState = 4;
  playbackRate = 1;
  muted = false;
  volume = 1;
  preload = '';
  crossOrigin: string | null = null;
  playsInline = false;
  src = '';
  loads = 0;
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute(name: string) { if (name === 'src') this.src = ''; }
  load() { this.loads++; }
  addEventListener() {}
  removeEventListener() {}
}
class FakeVideo extends FakeMedia {}
class FakeAudio extends FakeMedia {}

let made: FakeMedia[] = [];

beforeEach(() => {
  made = [];
  vi.stubGlobal('HTMLVideoElement', FakeVideo);
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      const el = tag === 'video' ? new FakeVideo() : new FakeAudio();
      made.push(el);
      return el;
    },
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

/** One source cut into 0.2 s clips that do not continue each other in the source (as a removed range leaves them). */
function cuts(n: number): Project {
  let start = 0;
  const clips = Array.from({ length: n }, (_, i) => {
    const c = { id: `c${i}`, type: 'video', mediaId: 'm_long', start, duration: 0.2, in: i * 0.5 };
    start += 0.2; // float-accumulated, as the cut op leaves them
    return c;
  });
  return ProjectSchema.parse({
    format: 'lynkmotion.project', version: 1, revision: 1, id: 'prj_t', name: 'Cuts',
    settings: { width: 1080, height: 1920, fps: 30, background: '#000000' },
    media: [{ id: 'm_long', kind: 'video', path: 'long.mp4', name: 'long.mp4', probe: { duration: 120, width: 1080, height: 1920, hasVideo: true, hasAudio: true } }],
    tracks: [{ id: 't_main', kind: 'visual', clips }],
  });
}

async function engineFor(project: Project) {
  const ctx = new Proxy({}, { get: () => () => undefined }) as unknown as CanvasRenderingContext2D;
  const engine = new PreviewEngine({ getContext: () => ctx } as unknown as HTMLCanvasElement);
  // the drawing itself is not under test
  (engine.compositor as unknown as { render: () => void }).render = () => undefined;
  await engine.setProject(project, {}, []);
  return engine;
}

describe('PreviewEngine', () => {
  it('a clip heard exactly when it is shown: just before a cut there is no third element', async () => {
    const project = cuts(6);
    const engine = await engineFor(project);
    const S = project.tracks[0].clips[2].start;
    // playing clip 1, clip 2 cued in the spare element
    await engine.render(S - 0.05, true);
    expect(made.length).toBe(2);
    // within the 1e-6 s before clip 2's start the frame already shows clip 2: clip 1 must not still be heard
    for (const t of [S - 9e-7, S - 5e-7, S - 1e-7]) await engine.render(t, true);
    await engine.render(S + 0.01, true);
    expect(made.filter((m) => m instanceof FakeVideo).length).toBe(2);
    engine.dispose();
  });

  it('dispose releases every media element', async () => {
    const engine = await engineFor(cuts(4));
    await engine.render(0.15, true);
    expect(made.length).toBe(2);
    engine.dispose();
    for (const m of made) {
      expect(m.paused).toBe(true);
      expect(m.src).toBe('');
      expect(m.loads).toBeGreaterThan(0);
    }
  });
});
