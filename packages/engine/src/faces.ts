/**
 * Face detection as an analysis step: frames sampled from the proxy (or the image), detected by
 * MediaPipe in faces.html. It runs after the rest of the analysis is out (the store starts it), on a
 * page of its own that stays open for the project, served by the studio's routes when the studio runs.
 * It does not take a turn in the project's render queue, so exports and stills never wait for it, and
 * it closes with the project's render session.
 * On macOS and Windows the page runs on the GPU (see faceChromiumArgs), elsewhere on SwiftShader.
 * It only writes analysis data; reframing happens through ops (`clip.reframe`, `layout.apply`).
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { sourceDisplaySize, type Analysis, type MediaAsset } from '@lynkmotion/core';
import { assertOpen, cleanEvalError, closeWithSession, faceGpuFailedNow, getFaceBrowser, getRenderSession, renderPages, untilClosed, whileConnected } from './browser.ts';
import { ffmpeg } from './ffmpeg.ts';
import type { RenderRoutes } from './http/render-routes.ts';
import type { ProjectStore } from './store.ts';

export const FACE_SAMPLE_RATE = 2;

/** Detection frames per second for media of `duration` seconds: 2 up to 10 minutes, 1 beyond (a podcast hour is 3600 frames). */
export function faceSampleRate(duration: number): number {
  return duration <= 600 ? FACE_SAMPLE_RATE : 1;
}
const BATCH = 32;

/**
 * Time limits for face detection, so a detector that stops answering can never hold an edit or the
 * next job for good. A batch of 32 frames takes about 3 s on SwiftShader on a 4-core Linux box; the
 * batch limit (60 s + 2 s a frame, 124 s for a full batch) leaves a slow machine 40 times that.
 * `faces()` waits for a job at most 2 minutes + 0.5 s a sampled frame (3 minutes for a 60 s clip,
 * 32 minutes for an hour at 1 fps), about 5 times a SwiftShader run here. Tests lower them.
 */
export const faceLimits = { batchBaseMs: 60_000, batchPerFrameMs: 2_000, waitBaseMs: 120_000, waitPerFrameMs: 500 };

/** How long an edit waits for the faces of `asset` before it goes on without them. */
export function facesWaitMs(asset: Pick<MediaAsset, 'kind' | 'probe'> | undefined): number {
  const frames = asset?.kind === 'video' ? Math.ceil((asset.probe.duration ?? 0) * faceSampleRate(asset.probe.duration ?? 0)) : 1;
  return faceLimits.waitBaseMs + frames * faceLimits.waitPerFrameMs;
}

type PageFace = { x: number; y: number; w: number; h: number; score: number };
type FacesWindow = { lynkFaces: { model: string; detect(j: string[]): Promise<PageFace[][]> }; lynkFacesReady?: boolean; lynkFacesError?: string };

/**
 * Proxies the face step's FFmpeg is reading. On Windows nothing can replace or move a file FFmpeg has
 * open, so a new proxy waits for these reads before it takes the old one's place.
 */
const proxyReads = new Map<string, Set<Promise<unknown>>>();

/** Note that `reading` reads the proxy at `path` until it settles. */
export function noteProxyRead(path: string, reading: Promise<unknown>) {
  let set = proxyReads.get(path);
  if (!set) proxyReads.set(path, (set = new Set()));
  set.add(reading);
  const done = () => {
    set.delete(reading);
    if (!set.size && proxyReads.get(path) === set) proxyReads.delete(path);
  };
  reading.then(done, done);
}

/** Resolves once nothing noted with noteProxyRead reads the proxy at `path`. */
export async function proxyReadsDone(path: string): Promise<void> {
  for (let set = proxyReads.get(path); set?.size; set = proxyReads.get(path)) await Promise.allSettled([...set]);
}

/** One open faces page per project, and its jobs one at a time. */
const pages = new WeakMap<ProjectStore, Promise<Page>>();
const queues = new WeakMap<ProjectStore, Promise<unknown>>();

async function loadFacesPage(page: Page, baseUrl: string) {
  await page.goto(`${baseUrl}/faces.html`);
  await page.waitForFunction('window.lynkFacesReady === true || typeof window.lynkFacesError === "string"', null, { timeout: 60_000 });
  const error = await page.evaluate(() => (window as unknown as FacesWindow).lynkFacesError);
  if (error) throw new Error(`the face detector did not start: ${error}`);
}

async function openFacesPage(store: ProjectStore, host?: { routes: RenderRoutes; baseUrl: string }): Promise<Page> {
  const s = await getRenderSession(store, host);
  const { browser, gpu } = await getFaceBrowser();
  // closed while the browser started: close what was launched for it (a page in a closed context never opens)
  await assertOpen(store);
  if (gpu) {
    const context = await browser.newContext();
    // a context of its own in the GPU browser: closed with the project
    closeWithSession(store, () => context.close());
    const page = await Promise.race([context.newPage(), untilClosed(store)]);
    try {
      // MediaPipe needs WebGL; without it the GPU is no use here
      const webgl = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'));
      if (!webgl) throw new Error('no WebGL context');
      await loadFacesPage(page, s.baseUrl);
      return page;
    } catch (e) {
      await context.close().catch(() => undefined);
      // closed while it loaded: that is no GPU failure, so the GPU (and the face browser other projects use) stays
      await assertOpen(store);
      await faceGpuFailedNow((e as Error).message.split('\n')[0]);
      return openFacesPage(store, host);
    }
  }
  // the session's first page, opened again if its Chromium went away
  const [first] = await Promise.race([renderPages(s, 1), untilClosed(store)]);
  const page = await Promise.race([whileConnected(first.context().browser()!, first.context().newPage()), untilClosed(store)]);
  closeWithSession(store, () => page.close());
  try {
    await loadFacesPage(page, s.baseUrl);
  } catch (e) {
    await page.close().catch(() => undefined);
    throw e;
  }
  return page;
}

/** The project's faces page, opened on first use and reused after (exported for tests). */
export async function facesPage(store: ProjectStore, host?: { routes: RenderRoutes; baseUrl: string }): Promise<Page> {
  let p = pages.get(store);
  if (p) {
    const page = await p.catch(() => null);
    if (page && !page.isClosed()) return page;
  }
  p = openFacesPage(store, host);
  pages.set(store, p);
  return p;
}

/**
 * Faces in a video (sampled, see faceSampleRate) or an image. `host` is the studio server's routes,
 * so no second server is started for the page; without it the render session starts its own.
 */
export function detectFaces(store: ProjectStore, asset: MediaAsset, host?: { routes: RenderRoutes; baseUrl: string }, signal?: AbortSignal): Promise<NonNullable<Analysis['faces']>> {
  const run = (queues.get(store) ?? Promise.resolve()).then(() => detect(store, asset, host, signal), () => detect(store, asset, host, signal));
  queues.set(store, run.catch(() => undefined));
  return run;
}

async function detect(store: ProjectStore, asset: MediaAsset, host?: { routes: RenderRoutes; baseUrl: string }, signal?: AbortSignal): Promise<NonNullable<Analysis['faces']>> {
  if (asset.kind !== 'video' && asset.kind !== 'image') throw new Error(`Media ${asset.id} is ${asset.kind}; faces are detected in video and images.`);
  const { width, height } = sourceDisplaySize(asset);
  const proxy = store.paths.proxy(asset.id);
  const src = asset.kind === 'video' && existsSync(proxy) ? proxy : store.mediaPath(asset);
  const rate = asset.kind === 'video' ? faceSampleRate(asset.probe.duration ?? 0) : 1;
  const dir = await mkdtemp(join(tmpdir(), 'lynk-faces-'));
  try {
    const scale = "scale='min(640,iw)':-2";
    // `signal` (the project closing) stops the sampling: the promise rejects once FFmpeg has exited
    if (asset.kind === 'video') {
      const sampling = ffmpeg(['-y', '-i', src, '-an', '-vf', `fps=${rate},${scale}`, '-q:v', '4', join(dir, '%06d.jpg')], { signal });
      if (src === proxy) noteProxyRead(proxy, sampling);
      await sampling;
    }
    else await ffmpeg(['-y', '-i', src, '-frames:v', '1', '-vf', scale, '-q:v', '4', join(dir, '000001.jpg')], { signal });
    const files = (await readdir(dir)).filter((f) => f.endsWith('.jpg')).sort();
    if (!files.length) throw new Error(`no frames could be extracted from ${asset.name}`);
    const page = await facesPage(store, host);
    const model = await page.evaluate(() => (window as unknown as FacesWindow).lynkFaces.model);
    const frames: NonNullable<Analysis['faces']>['frames'] = [];
    for (let i = 0; i < files.length; i += BATCH) {
      const batch = await Promise.all(files.slice(i, i + BATCH).map(async (f) => (await readFile(join(dir, f))).toString('base64')));
      let found: PageFace[][];
      const limit = faceLimits.batchBaseMs + batch.length * faceLimits.batchPerFrameMs;
      let timer: NodeJS.Timeout | undefined;
      try {
        found = await Promise.race([
          page.evaluate((jpegs) => (window as unknown as FacesWindow).lynkFaces.detect(jpegs), batch).catch((e: unknown) => { throw cleanEvalError(e); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the face detector did not answer within ${Math.round(limit / 1000)} s`)), limit); }),
        ]);
      } catch (e) {
        // the page may still be stuck in that call: the next job opens a new one
        if (pages.get(store)) pages.delete(store);
        void page.close().catch(() => undefined);
        throw e;
      } finally {
        clearTimeout(timer);
      }
      found.forEach((faces, k) => {
        frames.push({
          t: Math.round(((i + k) / rate) * 1000) / 1000,
          faces: faces.map((f) => ({
            x: Math.round(f.x * width), y: Math.round(f.y * height), w: Math.round(f.w * width), h: Math.round(f.h * height),
            score: Math.round(f.score * 1000) / 1000,
          })),
        });
      });
    }
    return { model, sampleRate: rate, frames };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
