/**
 * Face detection as an analysis step (MediaPipe in the engine's headless Chromium).
 * vitest.config.ts sets LYNK_FACES=0 so other tests skip detection; these tests ask for it explicitly.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { generateContext } from '@lynkmotion/core';
import { createServer, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { closeRenderers, closeRenderSession, detectFaces, faceChromiumArgs, faceGpu, faceGpuHasFailed, faceLimits, facesPage, faceSampleRate, getBrowser, getFaceBrowser, getRenderSession, ProjectStore, RenderRoutes, renderPages, renderStill, withRenderSession } from '../src/index.ts';
import { chromiumUnder, faceVideo, running, tempDir, testMedia } from './fixtures.ts';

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
    expect(faces.sampleRate).toBe(2);
    expect(faces.frames.length).toBeGreaterThanOrEqual(3);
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

  it('samples 2 frames per second, and long media less often', () => {
    expect(faceSampleRate(30)).toBe(2);
    expect(faceSampleRate(300)).toBe(2);
    expect(faceSampleRate(3600)).toBe(1);
  });

  it('runs on the GPU on macOS and Windows, on SwiftShader elsewhere and when the GPU fails', () => {
    const angle = (args: string[]) => args.filter((a) => a.startsWith('--use-angle='));
    expect(angle(faceChromiumArgs('darwin'))).toEqual(['--use-angle=metal']);
    expect(angle(faceChromiumArgs('win32'))).toEqual(['--use-angle=d3d11']);
    expect(angle(faceChromiumArgs('linux'))).toEqual(['--use-angle=swiftshader']);
    expect(angle(faceChromiumArgs('darwin', { gpuFailed: true }))).toEqual(['--use-angle=swiftshader']);
    expect(angle(faceChromiumArgs('win32', { gpuFailed: true }))).toEqual(['--use-angle=swiftshader']);
    for (const p of ['darwin', 'win32'] as const) {
      expect(faceChromiumArgs(p)).toContain('--use-gl=angle');
      expect(faceChromiumArgs(p)).not.toContain('--enable-unsafe-swiftshader');
    }
    expect(faceChromiumArgs('linux')).toContain('--enable-unsafe-swiftshader');
  });

  it('a project closed while its GPU faces page loads leaves the GPU on, and the face browser open for other projects', async () => {
    // the GPU path on a machine without one: its own face browser, on SwiftShader flags
    const choose = faceGpu.args;
    faceGpu.args = (failed) => (failed ? faceChromiumArgs('linux') : [...faceChromiumArgs('linux')]);
    await closeRenderers();
    const other = await ProjectStore.init(tempDir('lynk-faces-'), { name: 'A', width: 360, height: 640 });
    const closing = await ProjectStore.init(tempDir('lynk-faces-'), { name: 'B', width: 360, height: 640 });
    // B's faces page never finishes loading, so it is closed in the middle of it
    const routes = new RenderRoutes(closing);
    const held: ServerResponse[] = [];
    let arrived!: () => void;
    const loading = new Promise<void>((r) => { arrived = r; });
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/faces.html')) { held.push(res); arrived(); return; }
      void routes.handle(req, res).then((handled) => { if (!handled) { res.writeHead(404); res.end(); } });
    });
    server.on('upgrade', (req, sock, head) => { if (!routes.handleUpgrade(req, sock, head)) sock.destroy(); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const ready = await facesPage(other);
      const page = facesPage(closing, { routes, baseUrl });
      await loading;
      closing.close();
      await expect(page).rejects.toThrow(/closed/);
      expect(faceGpuHasFailed()).toBe(false);
      expect(ready.isClosed()).toBe(false);
      expect(await ready.evaluate(() => typeof (window as unknown as { lynkFaces?: unknown }).lynkFaces)).toBe('object');
    } finally {
      faceGpu.args = choose;
      for (const res of held) res.destroy();
      server.close();
      routes.dispose();
      other.close();
      await closeRenderers();
    }
  }, 120_000);

  it('closeRenderers returns once the browsers a closing project releases are closed, the face browser too', async () => {
    // the GPU path, as on Windows and macOS: a face browser of its own beside the render browser
    const choose = faceGpu.args;
    faceGpu.args = (failed) => (failed ? faceChromiumArgs('linux') : [...faceChromiumArgs('linux')]);
    await closeRenderers();
    try {
      const { store } = await storeWithFace();
      await facesPage(store);
      const render = await getBrowser();
      const { browser: face, gpu } = await getFaceBrowser();
      expect(gpu).toBe(true);
      // the project closes without being waited for, and the process is about to exit: closeRenderers
      // comes while the project's own release is closing the browsers
      let releasing!: () => void;
      const released = new Promise<void>((r) => { releasing = r; });
      const closeFace = face.close.bind(face);
      face.close = (...args) => { releasing(); return closeFace(...args); };
      void store.close();
      await released;
      await closeRenderers();
      expect(face.isConnected()).toBe(false);
      expect(render.isConnected()).toBe(false);
    } finally {
      faceGpu.args = choose;
    }
  }, 60_000);

  it('publishes the proxy before faces are found', async () => {
    const { store, asset } = await storeWithFace();
    const events: string[] = [];
    store.on('analysis', (e: { status: string }) => events.push(e.status));
    const a = await store.analyze(asset.id, { faces: true });
    // the analysis is out (in memory, on disk, to listeners) and the proxy exists; faces follow
    expect(a.faces).toBeUndefined();
    expect(existsSync(store.paths.proxy(asset.id))).toBe(true);
    expect(JSON.parse(readFileSync(store.paths.analysis(asset.id), 'utf8')).faces).toBeUndefined();
    expect(events).toEqual(['running', 'done']);
    const faces = await store.faces(asset.id);
    expect(faces?.frames.length).toBeGreaterThan(0);
    expect(events).toEqual(['running', 'done', 'faces']);
    expect(store.analysis[asset.id].faces).toEqual(faces);
    expect(JSON.parse(readFileSync(store.paths.analysis(asset.id), 'utf8')).faces).toEqual(faces);
    store.close();
  });

  it('reframe waits for faces that are still being found', async () => {
    const { store, asset } = await storeWithFace();
    await store.analyze(asset.id, { faces: true });
    expect(store.analysis[asset.id].faces).toBeUndefined();
    const track = store.project.tracks[0].id;
    const r = await store.apply([
      { op: 'clip.add', trackId: track, clip: { id: 'c_face', type: 'video', mediaId: asset.id } },
      { op: 'clip.reframe', id: 'c_face', follow: 'face' },
    ], { source: 'test' });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(store.analysis[asset.id].faces?.frames.length).toBeGreaterThan(0);
    store.close();
  });

  it('another process applying a reframe waits for the faces this one is finding', async () => {
    const { store, asset } = await storeWithFace();
    await store.analyze(asset.id, { faces: true });
    // a second store on the folder (an MCP process): the faces are neither in its memory nor on disk yet
    const other = await ProjectStore.open(store.dir);
    expect(other.analysis[asset.id].faces).toBeUndefined();
    const r = await other.apply([
      { op: 'clip.add', trackId: other.project.tracks[0].id, clip: { id: 'c_face', type: 'video', mediaId: asset.id } },
      { op: 'clip.reframe', id: 'c_face', focus: 'face' },
    ], { source: 'mcp' });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(other.analysis[asset.id].faces).toEqual(await store.faces(asset.id));
    other.close();
    store.close();
  });

  it('faces never hang on a detector that does not answer: faces() gives up, the job fails, and the next job runs', async () => {
    const { store, asset } = await storeWithFace();
    const saved = { ...faceLimits };
    Object.assign(faceLimits, { batchBaseMs: 3_000, batchPerFrameMs: 0, waitBaseMs: 500, waitPerFrameMs: 0 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // a detector that never answers (a GPU that hangs, a stuck page)
      const page = await facesPage(store);
      await page.evaluate(() => { (window as unknown as { lynkFaces: { detect: () => Promise<never> } }).lynkFaces.detect = () => new Promise<never>(() => undefined); });
      await store.analyze(asset.id, { faces: true });
      const t0 = Date.now();
      expect(await store.faces(asset.id)).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(2_500);
      expect(warn.mock.calls.flat().join(' ')).toMatch(/going on without them/);
      // the job itself gives up on the batch, keeps a warning and frees the queue
      await expect.poll(() => store.analysis[asset.id].warnings?.join(' '), { timeout: 15_000 }).toMatch(/Face detection skipped: the face detector did not answer/);
      await expect.poll(() => page.isClosed()).toBe(true);
      Object.assign(faceLimits, saved);
      await store.analyze(asset.id, { faces: 'only' });
      expect((await store.faces(asset.id))?.frames.length).toBeGreaterThan(0);
      expect(store.analysis[asset.id].warnings).toBeUndefined();
    } finally {
      Object.assign(faceLimits, saved);
      warn.mockRestore();
      store.close();
    }
  }, 60_000);

  it('a reframe on media still being analysed waits for its faces', async () => {
    const { store, asset } = await storeWithFace();
    const analysed = store.analyze(asset.id, { faces: true });
    const r = await store.apply([
      { op: 'clip.add', trackId: store.project.tracks[0].id, clip: { id: 'c_face', type: 'video', mediaId: asset.id } },
      { op: 'clip.reframe', id: 'c_face', follow: 'face' },
    ], { source: 'test' });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    await analysed;
    expect(store.analysis[asset.id].faces?.frames.length).toBeGreaterThan(0);
    store.close();
  }, 60_000);

  it('a reframe on media waiting in the analysis queue waits for its faces, here and in another process', async () => {
    const { store, asset } = await storeWithFace();
    const prev = process.env.LYNK_FACES;
    process.env.LYNK_FACES = '1';
    try {
      store.analysisQueued(asset.id);
      const other = await ProjectStore.open(store.dir);
      const clip = (s: ProjectStore, id: string) => [
        { op: 'clip.add' as const, trackId: s.project.tracks[0].id, clip: { id, type: 'video' as const, mediaId: asset.id } },
        { op: 'clip.reframe' as const, id, follow: 'face' as const },
      ];
      const here = store.apply(clip(store, 'c_here'), { source: 'test' });
      const there = other.apply(clip(other, 'c_there'), { source: 'mcp' });
      // the queue reaches the file a little later
      await new Promise((r) => setTimeout(r, 500));
      await store.analyze(asset.id);
      const [a, b] = await Promise.all([here, there]);
      expect(a.ok, JSON.stringify(a)).toBe(true);
      expect(b.ok, JSON.stringify(b)).toBe(true);
      other.close();
    } finally {
      process.env.LYNK_FACES = prev;
      store.close();
    }
  }, 60_000);

  it('faces never hang: off, or failed, they resolve with no faces and reframe says so', async () => {
    const store = await ProjectStore.init(tempDir('lynk-faces-'), { name: 'F', width: 1080, height: 1920, fps: 30 });
    // LYNK_FACES=0 (the test default): no detection, and nothing to wait for
    const off = await store.importMedia(faceVideo(), { analyze: false });
    await store.analyze(off.id);
    expect(await store.faces(off.id)).toBeUndefined();
    const r = await store.apply([
      { op: 'clip.add', trackId: store.project.tracks[0].id, clip: { id: 'c_off', type: 'video', mediaId: off.id } },
      { op: 'clip.reframe', id: 'c_off', follow: 'face' },
    ], { source: 'test' });
    expect(!r.ok && r.error.code).toBe('NO_FACES');
    // a detection that fails: logged, and kept as a warning in the analysis
    const img = await store.importMedia(testMedia().logo, { analyze: false });
    writeFileSync(store.mediaPath(img), 'not a picture');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await store.analyze(img.id, { faces: true });
      expect(await store.faces(img.id)).toBeUndefined();
      expect(warn.mock.calls.flat().join(' ')).toMatch(/[Ff]ace detection/);
    } finally {
      warn.mockRestore();
    }
    expect(store.analysis[img.id].warnings?.join(' ')).toMatch(/Face detection skipped/);
    store.close();
  });

  it('finishes faces that a closed process left unfinished', async () => {
    const { store, asset } = await storeWithFace();
    await store.analyze(asset.id, { faces: false });
    // what a process that was stopped while finding faces leaves behind
    const marker = store.paths.facesPending(asset.id);
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
    const prev = process.env.LYNK_FACES;
    process.env.LYNK_FACES = '1';
    try {
      store.resumeFaces();
      expect((await store.faces(asset.id))?.frames.length).toBeGreaterThan(0);
    } finally {
      process.env.LYNK_FACES = prev;
    }
    expect(existsSync(marker)).toBe(false);
    store.close();
  });

  it('analyze stores faces and context prints them', async () => {
    const { store, asset } = await storeWithFace();
    await store.analyze(asset.id, { faces: true });
    const a = { ...store.analysis[asset.id], faces: await store.faces(asset.id) };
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

  it.runIf(process.platform === 'linux')('closing the project closes its render session, its faces page and the browsers', async () => {
    // a clean start: no browser left by an earlier test in this process
    await closeRenderers();
    const { store, asset } = await storeWithFace();
    await store.analyze(asset.id, { faces: false });
    const faces = await facesPage(store);
    const session = await getRenderSession(store);
    await renderStill(store, 0.5, { width: 180 });
    const browsers = [...chromiumUnder().keys()];
    expect(browsers.length).toBeGreaterThan(0);
    store.close();
    await expect.poll(() => faces.isClosed() && session.page.isClosed()).toBe(true);
    // the session's own server stops too
    await expect.poll(() => fetch(`${session.baseUrl}/render.html`).then(() => 'open', () => 'closed')).toBe('closed');
    await expect.poll(() => browsers.filter(running), { timeout: 5_000 }).toEqual([]);
    // nothing opens a new one for the closed project (a face job that was still queued)
    await expect(getRenderSession(store)).rejects.toThrow(/closed/);
    await expect(detectFaces(store, asset)).rejects.toThrow(/closed/);
    expect(chromiumUnder().size).toBe(0);
  }, 60_000);

  it('a closed project\'s render server answers nothing more, also on a connection that was busy as it closed', async () => {
    const { store } = await storeWithFace();
    const session = await getRenderSession(store);
    const sock = connect(Number(new URL(session.baseUrl).port), '127.0.0.1');
    const replies: string[] = [];
    sock.on('data', (d) => replies.push(String(d).split('\r\n')[0]));
    sock.on('error', () => undefined);
    const ended = new Promise<void>((r) => sock.once('close', () => r()));
    // a first request and its answer, so the server has the connection
    sock.write('GET /render.html HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    await expect.poll(() => replies.length).toBe(1);
    expect(replies[0]).toBe('HTTP/1.1 200 OK');
    // a second one under way (its headers not all there) when the project closes
    sock.write('GET /render.html HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    await new Promise((r) => setTimeout(r, 100));
    await closeRenderSession(store);
    sock.write('\r\n');
    // the connection is closed, not kept alive to serve the project after its close
    const outcome = await Promise.race([ended.then(() => 'closed'), new Promise((r) => setTimeout(() => r('still open'), 2_000))]);
    sock.destroy();
    expect(outcome).toBe('closed');
    expect(replies).toHaveLength(1);
    await store.close();
  });

  it.runIf(process.platform === 'linux')('a close that races an in-flight launch leaves no Chromium under the process', async () => {
    // the project closes at every point of opening its export pages and its faces page
    for (const kind of ['export pages', 'faces page'] as const) {
      for (const delay of [0, 20, 100, 150, 200, 225, 250, 275, 300, 400]) {
        await closeRenderers();
        const { store, asset } = await storeWithFace();
        const session = kind === 'export pages' ? await getRenderSession(store) : null;
        let settled = false;
        const work = (session ? renderPages(session, 3) : detectFaces(store, asset)).then(() => undefined, () => undefined).finally(() => { settled = true; });
        await new Promise((r) => setTimeout(r, delay));
        await closeRenderSession(store);
        // the work ends (refused or done, never hanging) and no browser outlives the project
        await expect.poll(() => settled, { timeout: 10_000, message: `${kind} after ${delay} ms` }).toBe(true);
        await work;
        await expect.poll(() => [...chromiumUnder().keys()].filter(running), { timeout: 5_000, message: `${kind} after ${delay} ms` }).toEqual([]);
      }
    }
  }, 240_000);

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
