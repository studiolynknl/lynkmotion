/**
 * `lynk studio`: the local server behind the web editor. HTTP for state,
 * ops, imports, renders and exports; a WebSocket (`/ws`) pushes every change
 * (also edits made by agents through the CLI or MCP) to the open studio.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { basename, join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ProjectStore, readBody, RenderRoutes, safeJoin, sendFile, sendJson, studioDist,
  type ChangeEvent, type ExportOptions, type ExportResult,
} from '@lynkmotion/engine';
import {
  applyOpsAction, cutoutAction, exportAction, frameAction, presetsAction, providersAction, sheetAction, transcribeAction,
  type RenderHost,
} from './actions.ts';
import { clearCurrentProject, writeCurrentProject } from './current.ts';


const MAX_UPLOAD = 16 * 1024 ** 3;

/** Pass bytes through, failing once more than `max` have arrived. */
function limitBytes(max: number) {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      done(seen > max ? new Error(`Upload is larger than ${Math.round(max / 1024 ** 3)} GB.`) : null, chunk);
    },
  });
}
export interface StudioServer {
  url: string;
  store: ProjectStore;
  close(): Promise<void>;
}

interface ExportJob { id: string; status: 'running' | 'done' | 'error'; stage: string; progress: number; result?: ExportResult; error?: string }

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Block other websites from driving the local server (CSRF) and DNS-rebinding:
 * the Host must be local (or the bound host) and a browser Origin must match it.
 */
function isAllowed(req: IncomingMessage, boundHost: string): boolean {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (!LOCAL_HOSTS.has(host) && host !== boundHost) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

async function jsonBody<T>(req: IncomingMessage): Promise<T> {
  const raw = (await readBody(req, 64 * 1024 * 1024)).toString('utf8');
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw Object.assign(new Error('Request body is not valid JSON.'), { status: 400 });
  }
}

/** How an agent starts Lynk Motion: an MCP config to paste into Claude, and the command for a terminal. */
export interface AgentConfig { config: Record<string, unknown>; command: string }

/**
 * The `lynk` of this checkout or install, run by the Node that runs this server. `entry` is the script
 * that started it (the CLI passes its own, which also covers the copy bundled in the desktop app).
 */
export function defaultAgentConfig(entry = resolve(import.meta.dirname, '..', 'bin', 'lynk.mjs')): AgentConfig {
  // the desktop app's bundled CLI runs on the app's own executable in Node mode
  const env = process.env.ELECTRON_RUN_AS_NODE ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {};
  return {
    config: { mcpServers: { lynkmotion: { command: process.execPath, args: [entry, 'mcp'], ...env } } },
    command: `"${process.execPath}" "${entry}"`,
  };
}

export async function startStudioServer(opts: {
  dir: string; port?: number; host?: string;
  /** The MCP config the studio's "Claude koppelen" dialog copies; the desktop app passes its own. */
  agentConfig?: () => AgentConfig;
  /**
   * Where to note the open project for `lynk mcp` without a folder (see current.ts). `lynk studio` and the
   * desktop app pass it; without it nothing is written.
   */
  currentProjectFile?: string;
}): Promise<StudioServer> {
  const host = opts.host ?? '127.0.0.1';
  const store = await ProjectStore.open(opts.dir);
  store.watch();
  const routes = new RenderRoutes(store);
  const jobs = new Map<string, ExportJob>();
  let renderHost: RenderHost;

  const events = new WebSocketServer({ noServer: true });
  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    for (const c of events.clients) if (c.readyState === c.OPEN) c.send(data);
  };

  const state = async () => ({
    project: store.project,
    transcripts: store.transcripts,
    analysis: store.analysis,
    analyzing: [...store.analyzing],
    canUndo: store.canUndo,
    canRedo: store.canRedo,
    fonts: (await routes.projectPayload()).fonts,
    jobs: [...jobs.values()],
    progress: store.progress,
    progressAt: store.progressAt,
  });

  const onChange = (ev: ChangeEvent) => {
    const transcripts: Record<string, unknown> = {};
    for (const id of ev.transcriptsChanged) transcripts[id] = store.transcripts[id] ?? null;
    broadcast({ type: 'change', kind: ev.kind, source: ev.source, revision: ev.revision, project: ev.project, transcripts, canUndo: store.canUndo, canRedo: store.canRedo });
  };
  const onAnalysis = (ev: { mediaId: string; status: string; error?: string }) => {
    broadcast({ type: 'analysis', ...ev, analysis: ev.status === 'done' ? store.analysis[ev.mediaId] : undefined });
  };
  store.on('change', onChange);
  store.on('analysis', onAnalysis);
  const onProgress = (ev: { progress: unknown; at: number }) => broadcast({ type: 'progress', progress: ev.progress, at: ev.at });
  store.on('progress', onProgress);

  events.on('connection', (ws: WebSocket) => {
    void state().then((s) => ws.send(JSON.stringify({ type: 'hello', ...s })));
  });

  async function startExport(options: ExportOptions): Promise<ExportJob> {
    const job: ExportJob = { id: Math.random().toString(36).slice(2, 10), status: 'running', stage: 'prepare', progress: 0 };
    jobs.set(job.id, job);
    broadcast({ type: 'export', ...job });
    let lastSent = 0;
    exportAction(store, options, (p) => {
      job.stage = p.stage;
      job.progress = p.progress;
      const now = Date.now();
      if (now - lastSent > 150 || p.progress === 1) {
        lastSent = now;
        broadcast({ type: 'export', ...job });
      }
    }, renderHost).then((result) => {
      job.status = 'done';
      job.result = result;
      job.progress = 1;
      broadcast({ type: 'export', ...job });
    }, (e: Error) => {
      job.status = 'error';
      job.error = e.message;
      broadcast({ type: 'export', ...job });
    });
    return job;
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
    const post = req.method === 'POST';
    if (req.method === 'GET' && path === '/api/state') {
      sendJson(res, 200, await state());
      return true;
    }
    if (post && path === '/api/ops') {
      const body = await jsonBody<{ ops?: unknown; source?: string }>(req);
      const r = await applyOpsAction(store, body.ops ?? body, body.source ?? 'studio');
      sendJson(res, r.ok ? 200 : 422, r.ok ? { ...r, project: store.project } : r);
      return true;
    }
    if (post && (path === '/api/undo' || path === '/api/redo')) {
      const done = await (path === '/api/undo' ? store.undo('studio') : store.redo('studio'));
      sendJson(res, 200, { ok: done, project: store.project, canUndo: store.canUndo, canRedo: store.canRedo });
      return true;
    }
    if (post && path === '/api/import') {
      // Raw file upload (drag & drop in the studio): body = file bytes, X-Filename header.
      const name = basename(decodeURIComponent(String(req.headers['x-filename'] ?? 'upload.bin'))).replace(/[^\w.-]+/g, '-') || 'upload.bin';
      const dir = join(store.paths.tmp, `upload-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, name);
      try {
        // Stream to disk: phone videos are often several GB.
        await pipeline(req, limitBytes(MAX_UPLOAD), createWriteStream(tmp));
        // her own import: 'studio', so it never counts as Claude working
        const asset = await store.importMedia(tmp, { analyze: false, name, source: 'studio' });
        sendJson(res, 200, { ok: true, asset });
        store.analyze(asset.id).catch(() => undefined);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      return true;
    }
    if (post && path === '/api/analyze') {
      const body = await jsonBody<{ mediaId: string }>(req);
      sendJson(res, 200, { ok: true, analysis: await store.analyze(body.mediaId) });
      return true;
    }
    if (post && path === '/api/transcribe') {
      const body = await jsonBody<{ mediaId: string; provider?: string; language?: string; force?: boolean }>(req);
      sendJson(res, 200, { ok: true, results: await transcribeAction(store, body.mediaId, { provider: body.provider, language: body.language, force: body.force === true, source: 'studio' }) });
      return true;
    }
    if (post && path === '/api/cutout') {
      const body = await jsonBody<{ mediaId: string; provider?: string }>(req);
      sendJson(res, 200, { ok: true, ...(await cutoutAction(store, body.mediaId, body.provider, 'studio')) });
      return true;
    }
    if (post && path === '/api/export') {
      const body = await jsonBody<ExportOptions>(req);
      sendJson(res, 202, await startExport({ preset: body.preset, quality: body.quality, targetSizeMB: body.targetSizeMB, range: body.range, normalize: body.normalize }));
      return true;
    }
    const jm = /^\/api\/export\/([a-z0-9]+)$/.exec(path);
    if (req.method === 'GET' && jm) {
      const job = jobs.get(jm[1]);
      sendJson(res, job ? 200 : 404, job ?? { error: 'no such job' });
      return true;
    }
    if (req.method === 'GET' && path === '/api/presets') {
      sendJson(res, 200, presetsAction());
      return true;
    }
    if (req.method === 'GET' && path === '/api/agent-config') {
      sendJson(res, 200, (opts.agentConfig ?? defaultAgentConfig)());
      return true;
    }
    if (req.method === 'GET' && path === '/api/providers') {
      sendJson(res, 200, await providersAction());
      return true;
    }
    if (req.method === 'GET' && path === '/api/still') {
      const png = await frameAction(store, Number(url.searchParams.get('t') ?? 0), Number(url.searchParams.get('width') ?? 0) || undefined, renderHost);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(png);
      return true;
    }
    if (req.method === 'GET' && path === '/api/sheet') {
      const png = await sheetAction(store, { count: Number(url.searchParams.get('count') ?? 12) }, renderHost);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(png);
      return true;
    }
    const wm = /^\/api\/waveform\/([\w-]+)$/.exec(path);
    if (req.method === 'GET' && wm) {
      try {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
        res.end(await readFile(store.paths.waveform(wm[1])));
      } catch {
        sendJson(res, 404, { error: 'no waveform (yet)' });
      }
      return true;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && path.startsWith('/cache/')) {
      const file = safeJoin(store.paths.cache, path.slice('/cache/'.length));
      if (file && sendFile(req, res, file)) return true;
      sendJson(res, 404, { error: 'not found' });
      return true;
    }
    return false;
  }

  const server = createServer((req, res) => {
    if (!isAllowed(req, host)) {
      sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname;
    (async () => {
      if (path.startsWith('/api/') || path.startsWith('/cache/')) {
        if (await api(req, res, path, url)) return;
      }
      if (await routes.handle(req, res)) return;
      // Single-page app: unknown non-API paths get the studio.
      if (req.method === 'GET' && !path.startsWith('/api/') && !path.includes('.')) {
        if (sendFile(req, res, join(studioDist(), 'index.html'))) return;
      }
      sendJson(res, 404, { error: `No route for ${req.method} ${path}` });
    })().catch((e: Error & { status?: number }) => {
      if (!res.headersSent) sendJson(res, e.status ?? 500, { ok: false, error: { message: e.message } });
      else res.end();
    });
  });

  server.on('upgrade', (req, socket, head) => {
    if (!isAllowed(req, host)) { socket.destroy(); return; }
    if (routes.handleUpgrade(req, socket, head)) return;
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    if (path === '/ws') {
      events.handleUpgrade(req, socket, head, (ws) => events.emit('connection', ws, req));
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 4310, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `http://${shown.includes(':') ? `[${shown}]` : shown}:${port}`;
  renderHost = { routes, baseUrl: url };
  if (opts.currentProjectFile) writeCurrentProject(opts.currentProjectFile, store.dir);

  return {
    url,
    store,
    async close() {
      if (opts.currentProjectFile) clearCurrentProject(opts.currentProjectFile, store.dir);
      store.off('change', onChange);
      store.off('analysis', onAnalysis);
      store.off('progress', onProgress);
      for (const c of events.clients) c.terminate();
      events.close();
      routes.dispose();
      store.close();
      const closed = new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections();
      await closed;
    },
  };
}
