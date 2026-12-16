import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { assertStudioBuilt, RenderRoutes } from './http/render-routes.ts';
import type { ProjectStore } from './store.ts';

let browserPromise: Promise<Browser> | null = null;
/** Extra browsers for parallel export workers: each has its own network process. */
const workerBrowsers: Promise<Browser>[] = [];

const CHROMIUM_ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'];

/**
 * Chromium flags for face detection. MediaPipe runs on WebGL: on the Mac's Metal and on Windows'
 * Direct3D 11 that is the GPU; elsewhere, and once the GPU has failed, SwiftShader on the CPU (the
 * render browser's flags). Rendering keeps SwiftShader everywhere, so frames and exports do not change.
 */
export function faceChromiumArgs(platform: NodeJS.Platform, opts: { gpuFailed?: boolean } = {}): string[] {
  const angle = opts.gpuFailed ? undefined : platform === 'darwin' ? 'metal' : platform === 'win32' ? 'd3d11' : undefined;
  if (!angle) return CHROMIUM_ARGS;
  return ['--use-gl=angle', `--use-angle=${angle}`, '--ignore-gpu-blocklist', '--disable-dev-shm-usage'];
}

let faceGpuFailed = false;
let faceBrowserPromise: Promise<Browser> | null = null;

/**
 * The browser face detection runs in. On SwiftShader it is the render browser; with a GPU it is a
 * browser of its own, so the render browser keeps its flags. `gpu` says which one it is.
 */
export async function getFaceBrowser(): Promise<{ browser: Browser; gpu: boolean }> {
  const args = faceChromiumArgs(process.platform, { gpuFailed: faceGpuFailed });
  if (args === CHROMIUM_ARGS) return { browser: await getBrowser(), gpu: false };
  faceBrowserPromise ??= chromium.launch({ headless: true, executablePath: process.env.LYNK_CHROMIUM_PATH || undefined, args });
  try {
    return { browser: await faceBrowserPromise, gpu: true };
  } catch (e) {
    faceGpuFailed = true;
    faceBrowserPromise = null;
    console.warn(`[lynk] face detection: Chromium did not start on the GPU (${(e as Error).message.split('\n')[0]}); using SwiftShader`);
    return { browser: await getBrowser(), gpu: false };
  }
}

/** The GPU could not run face detection (no WebGL, or the detector did not start): use SwiftShader from now on. */
export async function faceGpuFailedNow(reason: string) {
  if (faceGpuFailed) return;
  faceGpuFailed = true;
  console.warn(`[lynk] face detection: the GPU did not work (${reason}); using SwiftShader`);
  const b = faceBrowserPromise;
  faceBrowserPromise = null;
  try { await (await b)?.close(); } catch { /* already gone */ }
}

export async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = launch().catch((e) => {
      browserPromise = null;
      throw new Error(`Could not start Chromium for rendering: ${(e as Error).message.split('\n')[0]}\nInstall it with \`pnpm setup:browser\` or set LYNK_CHROMIUM_PATH to a Chrome/Chromium binary.`);
    });
  }
  return browserPromise;
}

export interface RenderSession {
  routes: RenderRoutes;
  server: Server;
  baseUrl: string;
  /** The first render page (stills, sheets, single-worker exports). */
  page: Page;
  /** All render pages opened so far; grown on demand by `renderPages`. */
  pages: Page[];
  queue: Promise<unknown>;
}

function launch(): Promise<Browser> {
  return chromium.launch({ headless: true, executablePath: process.env.LYNK_CHROMIUM_PATH || undefined, args: CHROMIUM_ARGS });
}

async function openRenderPage(baseUrl: string, index = 0): Promise<Page> {
  let browser: Browser;
  if (index === 0) browser = await getBrowser();
  else {
    await getBrowser();
    while (workerBrowsers.length < index) workerBrowsers.push(launch());
    browser = await workerBrowsers[index - 1];
  }
  const context = await browser.newContext({ viewport: { width: 800, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/render.html`);
  await page.waitForFunction('window.lynkReady === true', null, { timeout: 30_000 });
  return page;
}

/** At least `n` render pages for parallel export workers. */
export async function renderPages(s: RenderSession, n: number): Promise<Page[]> {
  while (s.pages.length < n) s.pages.push(await openRenderPage(s.baseUrl, s.pages.length));
  return s.pages.slice(0, n);
}

const sessions = new Map<ProjectStore, Promise<RenderSession>>();

/** A headless render page bound to one project (reused for stills, sheets and exports). */
export function getRenderSession(store: ProjectStore, existing?: { routes: RenderRoutes; baseUrl: string }): Promise<RenderSession> {
  let s = sessions.get(store);
  if (!s) {
    s = (async () => {
      assertStudioBuilt();
      let routes: RenderRoutes;
      let server: Server;
      let baseUrl: string;
      if (existing) {
        routes = existing.routes;
        baseUrl = existing.baseUrl;
        server = null as unknown as Server;
      } else {
        routes = new RenderRoutes(store);
        server = createServer((req, res) => {
          routes.handle(req, res).then((handled) => {
            if (!handled) { res.writeHead(404); res.end(); }
          }).catch((e) => { res.writeHead(500); res.end(String(e)); });
        });
        server.on('upgrade', (req, sock, head) => {
          if (!routes.handleUpgrade(req, sock, head)) sock.destroy();
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      }
      let page: Page;
      try {
        page = await openRenderPage(baseUrl);
      } catch (e) {
        // Without a page nothing will close this server, and it would keep the process alive.
        if (server) {
          server.close();
          routes.dispose();
        }
        throw e;
      }
      return { routes, server, baseUrl, page, pages: [page], queue: Promise.resolve() };
    })();
    sessions.set(store, s);
    s.catch(() => sessions.delete(store));
  }
  return s;
}

/** Run render work one at a time per project. */
export async function withRenderSession<T>(store: ProjectStore, fn: (s: RenderSession) => Promise<T>, existing?: { routes: RenderRoutes; baseUrl: string }): Promise<T> {
  const s = await getRenderSession(store, existing);
  const run = s.queue.then(() => fn(s), () => fn(s));
  s.queue = run.catch(() => undefined);
  return run;
}

export async function closeRenderers() {
  for (const p of sessions.values()) {
    try {
      const s = await p;
      for (const pg of s.pages) await pg.context().close();
      s.server?.close();
      if (s.server) s.routes.dispose();
    } catch { /* ignore */ }
  }
  sessions.clear();
  if (faceBrowserPromise) {
    const b = faceBrowserPromise;
    faceBrowserPromise = null;
    try { await (await b).close(); } catch { /* ignore */ }
  }
  for (const b of workerBrowsers.splice(0)) {
    try { await (await b).close(); } catch { /* ignore */ }
  }
  if (browserPromise) {
    try { await (await browserPromise).close(); } catch { /* ignore */ }
    browserPromise = null;
  }
}

/** Throw the page-side error message instead of Playwright's wrapper text. */
export function cleanEvalError(e: unknown): Error {
  const msg = (e as Error).message ?? String(e);
  const m = /Error: (.*)/.exec(msg);
  return new Error(m ? m[1] : msg);
}
