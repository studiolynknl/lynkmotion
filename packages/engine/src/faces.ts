/**
 * Face detection as an analysis step: frames sampled at 4 fps from the proxy (or the image),
 * detected by MediaPipe in faces.html inside the engine's headless Chromium session.
 * It only writes analysis data; reframing happens through ops (`clip.reframe`, `layout.apply`).
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceDisplaySize, type Analysis, type MediaAsset } from '@lynkmotion/core';
import { cleanEvalError, withRenderSession } from './browser.ts';
import { ffmpeg } from './ffmpeg.ts';
import type { ProjectStore } from './store.ts';

export const FACE_SAMPLE_RATE = 4;
const BATCH = 32;

type PageFace = { x: number; y: number; w: number; h: number; score: number };
type FacesWindow = { lynkFaces: { model: string; detect(j: string[]): Promise<PageFace[][]> }; lynkFacesReady?: boolean; lynkFacesError?: string };

export async function detectFaces(store: ProjectStore, asset: MediaAsset): Promise<NonNullable<Analysis['faces']>> {
  if (asset.kind !== 'video' && asset.kind !== 'image') throw new Error(`Media ${asset.id} is ${asset.kind}; faces are detected in video and images.`);
  const { width, height } = sourceDisplaySize(asset);
  const proxy = store.paths.proxy(asset.id);
  const src = asset.kind === 'video' && existsSync(proxy) ? proxy : store.mediaPath(asset);
  const dir = await mkdtemp(join(tmpdir(), 'lynk-faces-'));
  try {
    const scale = "scale='min(640,iw)':-2";
    if (asset.kind === 'video') await ffmpeg(['-y', '-i', src, '-an', '-vf', `fps=${FACE_SAMPLE_RATE},${scale}`, '-q:v', '4', join(dir, '%06d.jpg')]);
    else await ffmpeg(['-y', '-i', src, '-frames:v', '1', '-vf', scale, '-q:v', '4', join(dir, '000001.jpg')]);
    const files = (await readdir(dir)).filter((f) => f.endsWith('.jpg')).sort();
    if (!files.length) throw new Error(`no frames could be extracted from ${asset.name}`);
    return await withRenderSession(store, async (s) => {
      const page = await s.page.context().newPage();
      try {
        await page.goto(`${s.baseUrl}/faces.html`);
        await page.waitForFunction('window.lynkFacesReady === true || typeof window.lynkFacesError === "string"', null, { timeout: 60_000 });
        const error = await page.evaluate(() => (window as unknown as FacesWindow).lynkFacesError);
        if (error) throw new Error(`the face detector did not start: ${error}`);
        const model = await page.evaluate(() => (window as unknown as FacesWindow).lynkFaces.model);
        const frames: NonNullable<Analysis['faces']>['frames'] = [];
        for (let i = 0; i < files.length; i += BATCH) {
          const batch = await Promise.all(files.slice(i, i + BATCH).map(async (f) => (await readFile(join(dir, f))).toString('base64')));
          let found: PageFace[][];
          try {
            found = await page.evaluate((jpegs) => (window as unknown as FacesWindow).lynkFaces.detect(jpegs), batch);
          } catch (e) {
            throw cleanEvalError(e);
          }
          found.forEach((faces, k) => {
            frames.push({
              t: Math.round(((i + k) / FACE_SAMPLE_RATE) * 1000) / 1000,
              faces: faces.map((f) => ({
                x: Math.round(f.x * width), y: Math.round(f.y * height), w: Math.round(f.w * width), h: Math.round(f.h * height),
                score: Math.round(f.score * 1000) / 1000,
              })),
            });
          });
        }
        return { model, sampleRate: asset.kind === 'video' ? FACE_SAMPLE_RATE : 1, frames };
      } finally {
        await page.close();
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
