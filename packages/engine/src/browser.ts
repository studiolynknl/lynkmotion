import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { assertStudioBuilt, RenderRoutes } from './http/render-routes.ts';
import type { ProjectStore } from './store.ts';

let browserPromise: Promise<Browser> | null = null;
/** Extra browsers for parallel export workers: each has its own network process. A slot is empty again once its browser is gone. */
const workerBrowsers: (Promise<Browser> | undefined)[] = [];

/**
 * Call `forget` when the browser `launching` starts is gone (closed, or Chromium crashed) or did not
 * start: the slot that holds it lets go, so the next render launches a new one instead of using a dead one.
 */
function forgetWhenGone(launching: Promise<Browser>, forget: () => void) {
  launching.then((b) => {
    if (!b.isConnected()) forget();
    else b.once('disconnected', forget);
  }, forget);
}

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
 * The face browser's flags on this machine. Tests replace `args` to take the GPU path where there is no
 * GPU (a browser of its own, on SwiftShader flags), so it is covered on Linux too.
 */
export const faceGpu = { args: (gpuFailed: boolean): string[] => faceChromiumArgs(process.platform, { gpuFailed }) };

/** Whether the GPU failed face detection in this process (it then runs on SwiftShader). */
export function faceGpuHasFailed(): boolean {
  return faceGpuFailed;
}

/**
 * The browser face detection runs in. On SwiftShader it is the render browser; with a GPU it is a
 * browser of its own, so the render browser keeps its flags. `gpu` says which one it is.
 */
export async function getFaceBrowser(): Promise<{ browser: Browser; gpu: boolean }> {
  const args = faceGpu.args(faceGpuFailed);
  if (args === CHROMIUM_ARGS) return { browser: await getBrowser(), gpu: false };
  if (!faceBrowserPromise) {
    const launching = chromium.launch({ headless: true, executablePath: process.env.LYNK_CHROMIUM_PATH || undefined, args });
    faceBrowserPromise = launching;
    forgetWhenGone(launching, () => { if (faceBrowserPromise === launching) faceBrowserPromise = null; });
  }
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
  await tracked((async () => {
    try { await (await b)?.close(); } catch { /* already gone */ }
  })());
}

/** Browsers being closed: closeRenderers waits for them too, so none outlives the process. */
const closingBrowsers = new Set<Promise<void>>();

function tracked(closing: Promise<void>): Promise<void> {
  closingBrowsers.add(closing);
  void closing.finally(() => closingBrowsers.delete(closing));
  return closing;
}

export async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const launching = launch().catch((e) => {
      throw new Error(`Could not start Chromium for rendering: ${(e as Error).message.split('\n')[0]}\nInstall it with \`pnpm setup:browser\` or set LYNK_CHROMIUM_PATH to a Chrome/Chromium binary.`);
    });
    browserPromise = launching;
    forgetWhenGone(launching, () => { if (browserPromise === launching) browserPromise = null; });
  }
  return browserPromise;
}

export interface RenderSession {
  routes: RenderRoutes;
  server: Server;
  baseUrl: string;
  /** The first render page (stills, sheets, single-worker exports). */
  page: Page;
  /** All render pages opened so far; grown on demand by `renderPages`, which also replaces closed ones. */
  pages: Page[];
  queue: Promise<unknown>;
  /** The `renderPages` call running now: the next one waits for it, so no page is opened twice. */
  opening?: Promise<unknown>;
  /** The project closed: the session's pages are closed and no new ones open. */
  closed?: boolean;
}

function launch(): Promise<Browser> {
  return chromium.launch({ headless: true, executablePath: process.env.LYNK_CHROMIUM_PATH || undefined, args: CHROMIUM_ARGS });
}

/**
 * `work` (a Playwright call on `browser`), or a rejection once the browser is gone: a page asked of a
 * browser that closes meanwhile (the last project closed, or Chromium crashed) never answers.
 */
export function whileConnected<T>(browser: Browser, work: Promise<T>): Promise<T> {
  let gone!: () => void;
  const lost = new Promise<never>((_, reject) => {
    gone = () => reject(new Error('Chromium closed while a render page opened.'));
    if (!browser.isConnected()) gone();
    else browser.once('disconnected', gone);
  });
  return Promise.race([work, lost]).finally(() => browser.off('disconnected', gone));
}

/** Render pages whose renderer crashed, or that stopped answering: being closed, and never used again. */
const deadPages = new WeakSet<Page>();

async function openRenderPage(baseUrl: string, index = 0): Promise<Page> {
  let browser: Browser;
  if (index === 0) browser = await getBrowser();
  else {
    await getBrowser();
    for (let i = 0; i < index; i++) {
      if (workerBrowsers[i]) continue;
      const launching = launch();
      workerBrowsers[i] = launching;
      forgetWhenGone(launching, () => { if (workerBrowsers[i] === launching) workerBrowsers[i] = undefined; });
    }
    browser = await workerBrowsers[index - 1]!;
  }
  const context = await whileConnected(browser, browser.newContext({ viewport: { width: 800, height: 800 }, deviceScaleFactor: 1 }));
  const page = await whileConnected(browser, context.newPage());
  // a page whose renderer crashed answers nothing more: the next render opens a new one
  page.once('crash', () => {
    deadPages.add(page);
    void context.close().catch(() => undefined);
  });
  await whileConnected(browser, page.goto(`${baseUrl}/render.html`));
  await whileConnected(browser, page.waitForFunction('window.lynkReady === true', null, { timeout: 30_000 }));
  return page;
}

/**
 * At least `n` open render pages for parallel export workers. A page that was closed under the session
 * (its Chromium crashed or was closed) is opened again, in a new browser.
 */
export function renderPages(s: RenderSession, n: number): Promise<Page[]> {
  const run = (s.opening ?? Promise.resolve()).then(() => openPages(s, n), () => openPages(s, n));
  s.opening = run.catch(() => undefined);
  return run;
}

async function openPages(s: RenderSession, n: number): Promise<Page[]> {
  for (let k = 0; k < n; k++) {
    if (k < s.pages.length && !s.pages[k].isClosed() && !deadPages.has(s.pages[k])) continue;
    if (s.closed) throw projectClosed();
    let page: Page;
    try {
      page = await openRenderPage(s.baseUrl, k);
    } catch (e) {
      // the project closed meanwhile: a worker browser launched for it must not outlive it
      if (s.closed) await releaseIdleBrowsers();
      throw e;
    }
    if (s.closed) {
      await page.context().close().catch(() => undefined);
      await releaseIdleBrowsers();
      throw projectClosed();
    }
    s.pages[k] = page;
    if (k === 0) s.page = page;
  }
  return s.pages.slice(0, n);
}

const sessions = new Map<ProjectStore, Promise<RenderSession>>();
/** Pages of a project outside its render session (the faces page), closed with it. */
const extraPages = new Map<ProjectStore, Set<() => Promise<void>>>();
/** Projects that were closed: nothing opens a render page for them again. */
const closedStores = new WeakSet<ProjectStore>();

const projectClosed = () => new Error('The project was closed.');

/**
 * Close `close` with the project's render session (a page that is not one of the session's own, such as
 * the faces page). For a project already closed it runs at once and throws.
 */
export function closeWithSession(store: ProjectStore, close: () => Promise<void>) {
  if (closedStores.has(store)) {
    void close().catch(() => undefined).then(releaseIdleBrowsers);
    throw projectClosed();
  }
  let set = extraPages.get(store);
  if (!set) extraPages.set(store, (set = new Set()));
  set.add(close);
}

const closeSignals = new WeakMap<ProjectStore, { promise: Promise<never>; reject(e: Error): void }>();

/**
 * Rejects once the project closes. Race a Playwright call on one of its pages against it: a page asked
 * of a context that is being closed never answers.
 */
export function untilClosed(store: ProjectStore): Promise<never> {
  let signal = closeSignals.get(store);
  if (!signal) {
    let reject!: (e: Error) => void;
    const promise = new Promise<never>((_, r) => { reject = r; });
    promise.catch(() => undefined);
    signal = { promise, reject };
    closeSignals.set(store, signal);
    if (closedStores.has(store)) reject(projectClosed());
  }
  return signal.promise;
}

/**
 * Throw when the project was closed, after closing any browser launched for it meanwhile (work that
 * was under way when it closed, such as opening the faces page). Call it after each launch.
 */
export async function assertOpen(store: ProjectStore) {
  if (!closedStores.has(store)) return;
  await releaseIdleBrowsers();
  throw projectClosed();
}

/** A headless render page bound to one project (reused for stills, sheets and exports). */
export function getRenderSession(store: ProjectStore, existing?: { routes: RenderRoutes; baseUrl: string }): Promise<RenderSession> {
  if (closedStores.has(store)) return Promise.reject(projectClosed());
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
          server.closeAllConnections();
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
  // the first page may have gone with its Chromium since the last job: it is opened again first
  const job = async () => { await renderPages(s, 1); return fn(s); };
  const run = s.queue.then(job, job);
  s.queue = run.catch(() => undefined);
  return run;
}

/** Close one project's render pages (its session's and the faces page) and the server the session started. */
async function endSession(store: ProjectStore) {
  const p = sessions.get(store);
  sessions.delete(store);
  const extras = [...(extraPages.get(store) ?? [])];
  extraPages.delete(store);
  for (const close of extras) await close().catch(() => undefined);
  if (!p) return;
  try {
    const s = await p;
    s.closed = true;
    for (const pg of s.pages) await pg.context().close().catch(() => undefined);
    // and its connections: one busy as it closed would be kept alive, serving the closed project
    s.server?.close();
    s.server?.closeAllConnections();
    if (s.server) s.routes.dispose();
  } catch { /* it never opened */ }
}

/** Close the browsers. Taken off the shared slots first, so a project that opens a page meanwhile launches new ones. */
async function closeBrowsers() {
  const all = [faceBrowserPromise, ...workerBrowsers.splice(0), browserPromise].filter((b): b is Promise<Browser> => !!b);
  faceBrowserPromise = null;
  browserPromise = null;
  await tracked((async () => {
    for (const b of all) {
      try { await (await b).close(); } catch { /* not started, or already gone */ }
    }
  })());
}

/**
 * The project closed: close its render session (pages, and the server it started), its faces page, and
 * the browsers once no open project has pages in them. Export workers render in pages of this session,
 * so their browsers close with it too. Nothing opens a page for this project after this.
 */
export async function closeRenderSession(store: ProjectStore) {
  if (closedStores.has(store)) return;
  closedStores.add(store);
  closeSignals.get(store)?.reject(projectClosed());
  await endSession(store);
  await releaseIdleBrowsers();
}

/** Close the browsers when no open project has pages in them. */
function releaseIdleBrowsers(): Promise<void> {
  return !sessions.size && !extraPages.size ? closeBrowsers() : Promise.resolve();
}

/**
 * Close every render session and browser of this process (it is about to exit). Returns once they are
 * closed, also those a project that closed just before is still closing: a browser still closing when
 * the process exits outlives it on Windows.
 */
export async function closeRenderers() {
  for (const store of new Set([...sessions.keys(), ...extraPages.keys()])) await endSession(store);
  await closeBrowsers();
  await Promise.all(closingBrowsers);
}

/**
 * Close a render page that stopped answering, so a call pending on it rejects and the next render opens
 * a new one: with its context, unless another page (the faces page) shares that context.
 */
export async function closeRenderPage(page: Page) {
  deadPages.add(page);
  const context = page.context();
  await (context.pages().length > 1 ? page.close() : context.close()).catch(() => undefined);
}

/** Throw the page-side error message instead of Playwright's wrapper text. */
export function cleanEvalError(e: unknown): Error {
  const msg = (e as Error).message ?? String(e);
  const m = /Error: (.*)/.exec(msg);
  return new Error(m ? m[1] : msg);
}
