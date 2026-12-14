/**
 * Face detection as an analysis step (MediaPipe in the engine's headless Chromium).
 * vitest.config.ts sets LYNK_FACES=0 so other tests skip detection; these tests ask for it explicitly.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateContext } from '@lynkmotion/core';
import { closeRenderers, detectFaces, faceSampleRate, getRenderSession, ProjectStore, withRenderSession } from '../src/index.ts';
import { faceVideo, tempDir } from './fixtures.ts';

afterAll(async () => { await closeRenderers(); });

async function storeWithFace() {
  const store = await ProjectStore.init(tempDir('lynk-faces-'), { name: 'F', width: 1080, height: 1920, fps: 30 });
  const asset = await store.importMedia(faceVideo(), { analyze: false });
  return { store, asset };
}

describe('face detection', () => {
  it('detects one face in the portrait video at every sample', async () => {
    const { store, asset } = await storeWithFace();
    const faces = await detectFaces(store, asset);
    expect(faces.model).toMatch(/full/);
    expect(faces.sampleRate).toBe(4);
    expect(faces.frames.length).toBeGreaterThanOrEqual(7);
    for (const f of faces.frames) {
      expect(f.faces).toHaveLength(1);
      const b = f.faces[0];
      expect(b.score).toBeGreaterThan(0.5);
      expect(b.x).toBeGreaterThan(0);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.x + b.w).toBeLessThan(1280);
      expect(b.y + b.h).toBeLessThan(720);
      // The face sits in the middle of the frame, in the upper half.
      expect(Math.abs(b.x + b.w / 2 - 640)).toBeLessThan(80);
      expect(b.y + b.h / 2).toBeLessThan(360);
    }
    store.close();
  });

  it('detection does not wait behind render work on the same project (and does not hold it up)', async () => {
    const { store, asset } = await storeWithFace();
    let release!: () => void;
    const held = withRenderSession(store, () => new Promise<void>((r) => { release = r; }));
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('detection waited for the render queue')), 30_000));
    try {
      const faces = await Promise.race([detectFaces(store, asset), timeout]);
      expect(faces.frames.length).toBeGreaterThan(0);
    } finally {
      release();
      await held;
      store.close();
    }
  }, 60_000);

  it('samples long media less often', () => {
    expect(faceSampleRate(30)).toBe(4);
    expect(faceSampleRate(300)).toBe(2);
    expect(faceSampleRate(3600)).toBe(1);
  });

  it('analyze stores faces and context prints them', async () => {
    const { store, asset } = await storeWithFace();
    const a = await store.analyze(asset.id, { faces: true });
    expect(a.faces?.frames.length).toBeGreaterThan(0);
    const ctx = generateContext(store.project, { analysis: store.analysis }, { catalogue: false });
    expect(ctx).toMatch(/faces 0:00–0:0\d 1× at x \d+–\d+ \(of 1280\)/);
    store.close();
  });

  it('detection works with no network', async () => {
    const { store, asset } = await storeWithFace();
    const session = await getRenderSession(store);
    const blocked: string[] = [];
    await session.page.context().route('**', (route) => {
      const host = new URL(route.request().url()).hostname;
      if (host === '127.0.0.1' || host === 'localhost') return route.continue();
      blocked.push(route.request().url());
      return route.abort();
    });
    const faces = await detectFaces(store, asset);
    expect(blocked).toEqual([]);
    expect(faces.frames.every((f) => f.faces.length === 1)).toBe(true);
    store.close();
  });

  it('a missing Chromium path skips detection with a warning and keeps the analysis', async () => {
    const dir = tempDir('lynk-faces-nochrome-');
    const cli = resolve(__dirname, '../../../apps/cli/bin/lynk.mjs');
    const env = { ...process.env, LYNK_FACES: '1', LYNK_CHROMIUM_PATH: '/nonexistent/chrome' };
    execFileSync(process.execPath, [cli, 'init', dir], { env, timeout: 60_000 });
    execFileSync(process.execPath, [cli, 'import', dir, faceVideo()], { env, timeout: 90_000 });
    const store = await ProjectStore.open(dir);
    const a = store.analysis[store.project.media[0].id];
    expect(a.faces).toBeUndefined();
    expect(a.warnings?.join(' ')).toMatch(/[Ff]ace detection/);
    expect(a.probe.width).toBe(1280);
    store.close();
  });
});
