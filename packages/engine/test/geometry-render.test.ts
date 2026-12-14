/**
 * The compositor draws media where core's geometry says it is. Each case renders a still
 * and checks pixels whose colour follows from the geometry alone: a source image split into
 * red (top-left), green (top-right), blue (bottom-left) and yellow (bottom-right) quadrants.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeRenderers, ProjectStore, renderStill } from '../src/index.ts';
import { tempDir } from './fixtures.ts';

const W = 108;
const H = 192;
const GREY = [128, 128, 128];
const RED = [255, 0, 0];
const GREEN = [0, 128, 0];
const YELLOW = [255, 255, 0];
const MAGENTA = [255, 0, 255];

let dir: string;
let image: string;
let video: string;

function quadrants(w: number, h: number) {
  const hw = w / 2, hh = h / 2;
  return `color=red:s=${w}x${h},drawbox=x=${hw}:y=0:w=${hw}:h=${hh}:color=green:t=fill,drawbox=x=0:y=${hh}:w=${hw}:h=${hh}:color=blue:t=fill,drawbox=x=${hw}:y=${hh}:w=${hw}:h=${hh}:color=yellow:t=fill`;
}

beforeAll(() => {
  dir = tempDir('lynk-geom-');
  image = join(dir, 'quad.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', quadrants(192, 108), '-frames:v', '1', image]);
  video = join(dir, 'quad.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `${quadrants(1920, 1080)},format=yuv420p`, '-t', '1', '-r', '30', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', video]);
});

afterAll(async () => { await closeRenderers(); });

/** Render a still of one clip (fields merged into an image or video clip) and return a pixel reader. */
async function render(clip: Record<string, unknown>, kind: 'image' | 'video' = 'image') {
  const s = await ProjectStore.init(join(dir, `p-${Math.random().toString(36).slice(2)}`), { name: 'Geometry', width: W, height: H });
  const m = await s.importMedia(kind === 'image' ? image : video, { analyze: kind === 'video' });
  const r = await s.apply([
    { op: 'project.update', settings: { background: '#808080' } },
    { op: 'clip.add', trackId: s.project.tracks[0].id, clip: { type: kind, mediaId: m.id, start: 0, duration: 1, ...clip } },
  ]);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  const png = await renderStill(s, 0.5, { width: W });
  s.close();
  const file = join(dir, `still-${Math.random().toString(36).slice(2)}.png`);
  writeFileSync(file, png);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  return (x: number, y: number) => [...raw.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
}

function near(px: number[], want: number[], tol = 40) {
  expect(px.every((v, i) => Math.abs(v - want[i]) <= tol), `pixel ${px} is not ${want}`).toBe(true);
}

describe('geometry: the same boxes as today', () => {
  it('cover', async () => {
    const at = await render({ fit: 'cover' });
    near(at(20, 50), RED);
    near(at(90, 150), YELLOW);
  });

  it('contain', async () => {
    const at = await render({ fit: 'contain' });
    near(at(54, 20), GREY);
    near(at(20, 80), RED);
    near(at(90, 120), YELLOW);
  });

  it('crop the left half, then cover', async () => {
    const at = await render({ fit: 'cover', crop: { left: 0.5 } });
    near(at(54, 30), GREEN);
    near(at(54, 170), YELLOW);
  });

  it('left anchor at x 0, half size', async () => {
    const at = await render({ fit: 'contain', transform: { x: 0, anchorX: 0, scale: 0.5 } });
    near(at(10, 85), RED);
    near(at(80, 96), GREY);
  });

  it('rotated 90 degrees', async () => {
    const at = await render({ fit: 'contain', transform: { rotation: 90 } });
    near(at(80, 50), RED);
    near(at(30, 140), YELLOW);
    near(at(10, 96), GREY);
  });
});

describe('geometry: viewport, background and fit none', () => {
  it('a viewport on the top half', async () => {
    const at = await render({ fit: 'cover', viewport: { x: 0, y: 0, width: W, height: 96 } });
    near(at(30, 20), RED);
    near(at(54, 150), GREY);
  });

  it('a colour background behind a fitted clip', async () => {
    const at = await render({ fit: 'contain', background: { type: 'color', color: '#ff00ff' } });
    near(at(54, 20), MAGENTA);
    near(at(20, 80), RED);
  });

  it('a blurred background behind a fitted clip', async () => {
    const at = await render({ fit: 'contain', background: { type: 'blur' } });
    const px = at(54, 20);
    expect(px.some((v, i) => Math.abs(v - GREY[i]) > 30), `pixel ${px} is still the project background`).toBe(true);
    near(at(20, 80), RED);
  });

  it('fit none draws a video at its display size, not its decoded size', async () => {
    const at = await render({ fit: 'none' }, 'video');
    near(at(10, 10), RED);
  });
});

describe('background during transitions', () => {
  /** Two fitted images on colour backgrounds (magenta, then cyan), the second coming in with `transition`; a still at 1.1 s. */
  async function cut(transition: Record<string, unknown>) {
    const s = await ProjectStore.init(join(dir, `t-${Math.random().toString(36).slice(2)}`), { name: 'Transition', width: W, height: H });
    const m = await s.importMedia(image, { analyze: false });
    const track = s.project.tracks[0].id;
    const r = await s.apply([
      { op: 'clip.add', trackId: track, clip: { type: 'image', mediaId: m.id, start: 0, duration: 1, fit: 'contain', background: { type: 'color', color: '#ff00ff' } } },
      { op: 'clip.add', trackId: track, clip: { type: 'image', mediaId: m.id, start: 1, duration: 1, fit: 'contain', background: { type: 'color', color: '#00ffff' }, transitionIn: { duration: 1, ...transition } } },
    ]);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const png = await renderStill(s, 1.1, { width: W });
    s.close();
    const file = join(dir, `t-${Math.random().toString(36).slice(2)}.png`);
    writeFileSync(file, png);
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    return (x: number, y: number) => [...raw.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
  }

  it('a wipe reveals the incoming background with the picture', async () => {
    const at = await cut({ type: 'wipe', direction: 'right' });
    near(at(90, 20), MAGENTA);
  });

  it('a slide moves the incoming background with the picture', async () => {
    const at = await cut({ type: 'slide', direction: 'left' });
    near(at(54, 20), MAGENTA);
    near(at(54, 180), MAGENTA);
  });
});
