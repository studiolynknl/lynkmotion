/**
 * `lynk studio`: the local server behind the web editor. HTTP for state,
 * ops, imports, renders and exports; a WebSocket (`/ws`) pushes every change
 * (also edits made by agents through the CLI or MCP) to the open studio.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createWriteStream, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { MediaAsset } from '@lynkmotion/core';
import {
  ProjectStore, readActivity, readBody, RenderRoutes, safeJoin, sendFile, sendJson, studioDist,
  type ChangeEvent, type ExportOptions, type ExportResult,
} from '@lynkmotion/engine';
import {
  applyOpsAction, cutoutAction, exportAction, presetsAction, transcribeAction,
  type RenderHost,
} from './actions.ts';
import { createChat } from './assistant/chat-store.ts';
import { isLang } from './assistant/prompt.ts';
import { clientsDir, readPresence, type ClientPresence } from './clients.ts';
import { clearCurrentProject, writeCurrentProject } from './current.ts';
import { createProvider } from './assistant/providers.ts';
import {
  cleanKey, fileKeyStore, isProviderId, keyHint, memoryKeyStore, passing, PROVIDER_NAMES,
  type AssistantInfo, type KeyStatus, type KeyStore, type ProviderId,
} from './assistant/keys.ts';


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
  /**
   * Import files from this machine by path (the desktop app's drop: no upload). Each is copied (a clone
   * where the disk can) into media/ and analysed in the same queue as uploads. Resolves once all are in
   * the project; rejects on the first that cannot be read.
   */
  importFiles(paths: string[]): Promise<MediaAsset[]>;
  close(): Promise<void>;
}

/** Analyses at once: the proxy encode already uses several cores, and faces follow in the background. */
export const ANALYSIS_CONCURRENCY = 2;

/** Run jobs first come, first served, at most `limit` at a time. */
export function fifo(limit: number) {
  const waiting: { go: () => void; drop: (e: Error) => void }[] = [];
  let running = 0;
  const next = () => {
    if (running >= limit) return;
    const job = waiting.shift();
    if (job) {
      running++;
      job.go();
    }
  };
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting.push({
          go: () => {
            fn().then(resolve, reject).finally(() => {
              running--;
              next();
            });
          },
          drop: reject,
        });
        next();
      });
    },
    /** Refuse the jobs that have not started. */
    clear(reason: string) {
      for (const job of waiting.splice(0)) job.drop(new Error(reason));
    },
  };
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

/** The studio's own calls are small (ops, a chat message); 8 MB leaves room for a long op batch. */
const MAX_JSON_BODY = 8 * 1024 * 1024;

async function jsonBody<T>(req: IncomingMessage): Promise<T> {
  const raw = (await readBody(req, MAX_JSON_BODY)).toString('utf8');
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw Object.assign(new Error('Request body is not valid JSON.'), { status: 400 });
  }
}

/** How an agent starts Lynk Motion: an MCP config to paste into Claude, and the command for a terminal. */
export interface AgentConfig {
  config: Record<string, unknown>; command: string;
  /** The same launch as the three fields of ChatGPT's MCP server form; `env` is `{}` outside the packaged app. */
  chatgpt: { command: string; args: string[]; env: Record<string, string> };
}

/**
 * The `lynk` of this checkout or install, run by the Node that runs this server. `entry` is the script
 * that started it (the CLI passes its own, which also covers the copy bundled in the desktop app).
 */
/** How often the connected AI apps are checked for a process that died without removing its file. */
const CLIENTS_RECHECK_MS = 5000;

export function defaultAgentConfig(entry = resolve(import.meta.dirname, '..', 'bin', 'lynk.mjs')): AgentConfig {
  // the desktop app's bundled CLI runs on the app's own executable in Node mode
  const env: Record<string, string> = process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  const args = [entry, 'mcp'];
  return {
    config: { mcpServers: { lynkmotion: { command: process.execPath, args, ...(process.env.ELECTRON_RUN_AS_NODE ? { env } : {}) } } },
    chatgpt: { command: process.execPath, args, env },
    command: `"${process.execPath}" "${entry}"`,
  };
}

export async function startStudioServer(opts: {
  dir: string; port?: number; host?: string;
  /** The MCP config the studio's "Claude koppelen" dialog copies; the desktop app passes its own. */
  agentConfig?: () => AgentConfig;
  /**
   * Where to note the open project, which `lynk mcp` without a folder names when it asks (see
   * current.ts). `lynk studio` and the desktop app pass it; without it nothing is written.
   */
  currentProjectFile?: string;
  /**
   * The in-app assistant's keys and provider. `lynk studio`: keys.json in the user config folder (the
   * studio sets them through /api/assistant/*). The desktop app: the keys main sent, in memory, set
   * through main. Started for tests (LYNK_STUDIO_TEST=1) without keys: an empty store, so no test reads
   * a real key. `endpoints` point the providers elsewhere (tests: a fake API).
   */
  assistant?: { keys?: KeyStore; endpoints?: Partial<Record<ProviderId, string>> };
}): Promise<StudioServer> {
  const host = opts.host ?? '127.0.0.1';
  // the server has no sign-in: anyone who can reach it can edit and export the project and read its files
  if (!/^(localhost|127(\.\d+){3}|\[?::1\]?)$/i.test(host)) {
    throw new Error(`Lynk Motion's studio only listens on this computer (127.0.0.1), not on "${host}": it has no password, so anyone on the network could use it.`);
  }
  const store = await ProjectStore.open(opts.dir, { background: true });
  store.watch();
  const routes = new RenderRoutes(store);
  const jobs = new Map<string, ExportJob>();
  let renderHost: RenderHost;
  const analyses = fifo(ANALYSIS_CONCURRENCY);
  // a server started for tests never reads her keys (keys.json or the environment) unless handed some
  const keys = opts.assistant?.keys ?? (process.env.LYNK_STUDIO_TEST === '1' ? memoryKeyStore() : fileKeyStore());
  const endpoints = opts.assistant?.endpoints ?? {};
  /**
   * What each key's check said, by provider and key (kept in memory only), so a GET does not ask again.
   * Forgotten when she saves a key or chooses a provider. A refusal (no credit, a bad key) is asked again
   * on a fresh look (`?fresh=1`: Beginnen, opening Settings), as she may have fixed it at the provider.
   */
  const checked = new Map<string, KeyStatus>();
  const keyStatus = async (id: ProviderId, fresh = false): Promise<KeyStatus> => {
    const key = keys.key(id);
    if (!key) return 'missing';
    const known = checked.get(`${id}\n${key}`);
    if (known && !(fresh && known !== 'ok')) return known;
    const status = await createProvider(id, { key, baseURL: endpoints[id] }).check();
    // a network failure, a rate limit or an overload says nothing lasting about the key: asked again next time
    if (!passing(status)) checked.set(`${id}\n${key}`, status);
    return status;
  };
  /** The provider (the chosen one by default), its key's status and hint: never the key. */
  const assistantInfo = async (id: ProviderId = keys.provider(), fresh = false): Promise<AssistantInfo> => (
    { provider: id, name: PROVIDER_NAMES[id], status: await keyStatus(id, fresh), keyHint: keyHint(keys.key(id)) }
  );

  /**
   * Analyse in the queue. A waiting one shows as analysing in the studio right away, as when all ran at
   * once; only the proxy and the analysis wait their turn (faces follow in the background).
   */
  const queueAnalysis = (mediaId: string) => {
    const withdraw = store.analysisQueued(mediaId);
    return analyses.run(() => store.analyze(mediaId)).catch((e: Error) => {
      // its analysis never began (the project closed, or the media was removed before its turn): no
      // longer analysing, and no faces are coming. Once begun, analyze() reported the end itself.
      withdraw();
      throw e;
    });
  };

  const events = new WebSocketServer({ noServer: true });
  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    for (const c of events.clients) if (c.readyState === c.OPEN) c.send(data);
  };

  /**
   * Versions (mtimes) of the scene files in use, as the export loads them. The preview reloads a scene when
   * its version changes: with an edit, or when an agent rewrites the file and nothing else (the folders of
   * the files in use are watched, and a 'scenes' event goes out).
   */
  let sceneVersions = routes.sceneVersions(store.project);
  /** The watched folders, each with the names of the scene files in it that are in use. */
  const sceneWatchers = new Map<string, { watcher: FSWatcher; names: Set<string> }>();
  let sceneTimer: NodeJS.Timeout | null = null;
  let sceneCheck: NodeJS.Immediate | null = null;
  const updateScenes = (announce: boolean) => {
    const next = routes.sceneVersions(store.project);
    const changed = JSON.stringify(next) !== JSON.stringify(sceneVersions);
    sceneVersions = next;
    const folders = new Map<string, Set<string>>();
    for (const file of Object.keys(next).map((f) => safeJoin(store.dir, f))) {
      if (!file) continue;
      const names = folders.get(dirname(file)) ?? new Set<string>();
      folders.set(dirname(file), names.add(basename(file)));
    }
    for (const [dir, w] of sceneWatchers) if (!folders.has(dir)) { w.watcher.close(); sceneWatchers.delete(dir); }
    for (const [dir, names] of folders) {
      const known = sceneWatchers.get(dir);
      if (known) { known.names = names; continue; }
      try {
        const entry: { watcher: FSWatcher; names: Set<string> } = {
          names,
          watcher: watch(dir, { persistent: false }, (_event, file) => {
            // only the scene files: a scene at the project root must not be re-checked for every
            // project.json write (a platform that names no file: re-checked, it cannot tell)
            if (file && !entry.names.has(basename(String(file)))) return;
            if (sceneTimer) clearTimeout(sceneTimer);
            sceneTimer = setTimeout(() => { sceneTimer = null; updateScenes(true); }, 100);
          }),
        };
        // Windows reports a watched folder that is deleted as an EPERM 'error'; unheard, it would end the
        // server. Stop watching it: the next re-check watches it again once it is back.
        entry.watcher.on('error', () => {
          entry.watcher.close();
          if (sceneWatchers.get(dir) === entry) sceneWatchers.delete(dir);
        });
        sceneWatchers.set(dir, entry);
      } catch { /* the folder is not there yet: watched from the next edit on */ }
    }
    if (changed && announce) broadcast({ type: 'scenes', sceneVersions });
  };
  /** Re-check the scene files after an edit has gone out, not on its way (one check for edits in a row). */
  const recheckScenes = () => {
    sceneCheck ??= setImmediate(() => { sceneCheck = null; updateScenes(true); });
  };
  updateScenes(false);

  /**
   * The studio's own state of this project, in `.cache/studio.json`: whether the chat panel is open. Kept
   * here rather than in the page, because the desktop app opens each project on a new port, where the
   * page's storage starts empty. Never a key or chat text.
   */
  const uiFile = join(store.paths.cache, 'studio.json');
  const readUi = async (): Promise<{ chatOpen?: boolean }> => {
    try {
      const v = JSON.parse(await readFile(uiFile, 'utf8')) as { chatOpen?: unknown };
      return typeof v.chatOpen === 'boolean' ? { chatOpen: v.chatOpen } : {};
    } catch {
      return {};
    }
  };
  let uiWrites = Promise.resolve();
  const writeUi = (ui: { chatOpen: boolean }) => {
    uiWrites = uiWrites.then(async () => {
      await mkdir(store.paths.cache, { recursive: true });
      const tmp = `${uiFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(ui));
      await rename(tmp, uiFile);
    }).catch((e) => console.warn(`[lynk] could not keep the studio's state: ${(e as Error).message}`));
    return uiWrites;
  };

  /**
   * The project's state for a page that (re)connects. The awaits come first and every live value is read
   * after them, in one go: a page's socket gets broadcasts while this is built, and a value read before
   * an await could be older than an event the page got meanwhile (a reply that ended, an analysis that
   * finished), which the page would then keep until a reload.
   */
  const state = async () => {
    const { fonts } = await routes.projectPayload();
    const ui = await readUi();
    return {
      project: store.project,
      sceneVersions,
      transcripts: store.transcripts,
      analysis: store.analysis,
      analyzing: [...store.analyzing],
      // media with a noise-free audio file ("Ruis weg") and media being cleaned now
      denoised: [...store.denoised],
      denoising: store.denoisingIds,
      canUndo: store.canUndo,
      canRedo: store.canRedo,
      fonts,
      jobs: [...jobs.values()],
      progress: store.progress,
      progressAt: store.progressAt,
      // the AI apps connected over MCP and what they did lately
      clients: readPresence(presenceDir),
      activity: readActivity(store.paths.activity, 50),
      // a reply of the in-app assistant runs: the studio shows the working stage (also after a reload)
      chatRunning: chat.running(),
      ui,
    };
  };

  const onChange = (ev: ChangeEvent) => {
    const transcripts: Record<string, unknown> = {};
    for (const id of ev.transcriptsChanged) transcripts[id] = store.transcripts[id] ?? null;
    broadcast({ type: 'change', kind: ev.kind, source: ev.source, revision: ev.revision, project: ev.project, transcripts, sceneVersions, canUndo: store.canUndo, canRedo: store.canRedo });
    // the edit may use other scene files: a 'scenes' event follows when their versions change
    recheckScenes();
  };
  const onAnalysis = (ev: { mediaId: string; status: string; error?: string }) => {
    broadcast({ type: 'analysis', ...ev, analysis: ev.status === 'done' || ev.status === 'faces' ? store.analysis[ev.mediaId] : undefined });
  };
  store.on('change', onChange);
  store.on('analysis', onAnalysis);
  const onDenoise = (ev: { mediaId: string; status: string; error?: string }) => broadcast({ type: 'denoise', ...ev });
  store.on('denoise', onDenoise);
  const onProgress = (ev: { progress: unknown; at: number }) => broadcast({ type: 'progress', progress: ev.progress, at: ev.at });
  store.on('progress', onProgress);
  const onActivity = (entries: unknown) => broadcast({ type: 'activity', entries });
  store.on('activity', onActivity);

  // Who is connected: each `lynk mcp` process keeps a file in the user config folder. Re-read on any change
  // there (debounced: a write is a temp file and a rename). A crashed process leaves its file and fires no
  // event, so the list is also checked every few seconds; sendClients only broadcasts when it changed.
  const presenceDir = clientsDir();
  // who is connected, without the time each last said so (refreshed every 30 s): that alone is no news
  const clientsKey = (clients: ClientPresence[]) => JSON.stringify(clients.map(({ at: _at, ...c }) => c));
  let clientsJson = clientsKey(readPresence(presenceDir));
  const sendClients = () => {
    const clients = readPresence(presenceDir);
    const json = clientsKey(clients);
    if (json === clientsJson) return;
    clientsJson = json;
    broadcast({ type: 'clients', clients });
  };
  let clientsTimer: NodeJS.Timeout | undefined;
  let clientsWatcher: FSWatcher | null = null;
  try {
    mkdirSync(presenceDir, { recursive: true });
    clientsWatcher = watch(presenceDir, { persistent: false }, () => {
      clearTimeout(clientsTimer);
      clientsTimer = setTimeout(sendClients, 100);
    });
    clientsWatcher.on('error', () => { clientsWatcher?.close(); clientsWatcher = null; });
  } catch {
    // a config folder that cannot be watched only means the studio does not show who is connected
  }
  const clientsPoll = setInterval(sendClients, CLIENTS_RECHECK_MS);
  clientsPoll.unref();

  // The in-app assistant's conversation for this project; its replies run here, never in the page.
  const chat = createChat({
    store,
    provider: () => {
      const id = keys.provider();
      return createProvider(id, { key: keys.key(id), baseURL: endpoints[id] });
    },
    broadcast: (event) => broadcast({ type: 'chat', event }),
    host: () => renderHost,
  });

  // The e2e tests start the server with LYNK_STUDIO_TEST=1: the hello then offers the page its test hook
  // (?lynk-test, see the studio's store). Read only here, so no other server ever offers it.
  const testHooks = process.env.LYNK_STUDIO_TEST === '1';
  events.on('connection', (ws: WebSocket) => {
    void state().then((s) => ws.send(JSON.stringify({ type: 'hello', ...s, ...(testHooks ? { testHooks } : {}) })));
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

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const post = req.method === 'POST';
    if (req.method === 'GET' && path === '/api/state') {
      sendJson(res, 200, await state());
      return true;
    }
    if (post && path === '/api/ops') {
      const body = await jsonBody<{ ops?: unknown; source?: unknown }>(req);
      // who edits decides how the studio shows it (her own edit, or an agent's): never guessed
      if (typeof body.source !== 'string' || !body.source.trim()) {
        sendJson(res, 400, { ok: false, error: { code: 'NO_SOURCE', message: 'The edit does not say who made it.', hint: 'Send "source" with the ops: "studio" for the editor, or the name of the tool that edits (for example "cli").' } });
        return true;
      }
      const r = await applyOpsAction(store, body.ops ?? body, body.source);
      // the revision only: the project reaches every client once, in the 'change' broadcast
      sendJson(res, r.ok ? 200 : 422, r);
      return true;
    }
    if (post && (path === '/api/undo' || path === '/api/redo')) {
      const done = await (path === '/api/undo' ? store.undo('studio') : store.redo('studio'));
      // as for ops: the project and canUndo/canRedo reach every client in the 'change' broadcast
      sendJson(res, 200, { ok: done, revision: store.project.revision });
      return true;
    }
    if (post && path === '/api/import') {
      // Raw file upload (drag & drop in the studio): body = file bytes, X-Filename header.
      // the name she sees keeps its accents; only the temporary path is made safe
      const name = basename(decodeURIComponent(String(req.headers['x-filename'] ?? 'upload.bin')).replace(/\\/g, '/')) || 'upload.bin';
      const safe = name.replace(/[^\w.-]+/g, '-') || 'upload.bin';
      const dir = join(store.paths.tmp, `upload-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, safe);
      try {
        // Stream to disk: phone videos are often several GB.
        await pipeline(req, limitBytes(MAX_UPLOAD), createWriteStream(tmp));
        // her own import: 'studio', so it never counts as Claude working. The upload is moved into media/, not copied.
        const asset = await store.importMedia(tmp, { analyze: false, move: true, name, source: 'studio' });
        sendJson(res, 200, { ok: true, asset });
        queueAnalysis(asset.id).catch(() => undefined);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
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
    if (req.method === 'GET' && path === '/api/presets') {
      sendJson(res, 200, presetsAction());
      return true;
    }
    if (req.method === 'GET' && path === '/api/assistant') {
      sendJson(res, 200, await assistantInfo(undefined, new URL(req.url ?? '/', 'http://local').searchParams.get('fresh') === '1'));
      return true;
    }
    if (post && (path === '/api/assistant/key' || path === '/api/assistant/provider')) {
      if (!keys.editable) {
        // in the app, main keeps the key (safeStorage): the studio sets it through IPC
        sendJson(res, 403, { ok: false, error: { code: 'IN_APP', message: 'In the app, the assistant is set up in Settings.' } });
        return true;
      }
      // what was sent is never repeated in a reply: it may be a key
      const body = await jsonBody<{ provider?: unknown; key?: unknown }>(req);
      if (!isProviderId(body.provider)) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_PROVIDER', message: 'provider must be "claude" or "chatgpt".' } });
        return true;
      }
      // a change: every key is checked again from here on
      checked.clear();
      if (path === '/api/assistant/provider') {
        keys.setProvider(body.provider);
        sendJson(res, 200, { ok: true, ...(await assistantInfo()) });
        return true;
      }
      const key = cleanKey(body.key);
      if (key === undefined) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_KEY', message: 'That is not an API key: one word of at most 512 characters, or empty to remove it.' } });
        return true;
      }
      keys.setKey(body.provider, key);
      // the status of the key just saved (its provider need not be the chosen one)
      sendJson(res, 200, { ok: true, ...(await assistantInfo(body.provider)) });
      return true;
    }
    if (req.method === 'GET' && path === '/api/chat') {
      const id = keys.provider();
      sendJson(res, 200, { messages: chat.messages(), running: chat.running(), provider: { id, name: PROVIDER_NAMES[id] } });
      return true;
    }
    if (post && path === '/api/chat') {
      const body = await jsonBody<{ text?: unknown; lang?: unknown }>(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > 20_000) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_TEXT', message: 'Send the message as "text": 1 to 20,000 characters.' } });
        return true;
      }
      // the reply's events follow over the socket as { type: 'chat', event }
      const r = chat.send(text, isLang(body.lang) ? body.lang : undefined);
      if ('error' in r) sendJson(res, 409, { ok: false, error: { code: 'BUSY', message: 'The assistant is still working on the last message.' } });
      else sendJson(res, 202, { ok: true, replyId: r.replyId });
      return true;
    }
    if (post && path === '/api/chat/stop') {
      sendJson(res, 200, { ok: true, stopping: chat.stop() });
      return true;
    }
    if (post && path === '/api/chat/undo') {
      const body = await jsonBody<{ replyId?: unknown }>(req);
      const r = await chat.undo(typeof body.replyId === 'string' ? body.replyId : '');
      if (r.ok) sendJson(res, 200, r);
      else sendJson(res, r.code === 'not-found' ? 404 : 409, { ok: false, error: { code: r.code } });
      return true;
    }
    if (post && path === '/api/ui') {
      const body = await jsonBody<{ chatOpen?: unknown }>(req);
      if (typeof body.chatOpen !== 'boolean') {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_UI', message: 'Send { "chatOpen": true } or { "chatOpen": false }.' } });
        return true;
      }
      await writeUi({ chatOpen: body.chatOpen });
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (req.method === 'GET' && path === '/api/agent-config') {
      sendJson(res, 200, (opts.agentConfig ?? defaultAgentConfig)());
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
        if (await api(req, res, path)) return;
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
  // face detection loads its page from this server
  store.renderHost = renderHost;
  store.resumeFaces();
  // media whose analysis was interrupted (the project closed while it ran or waited its turn, or its
  // process was killed): analysed now, so its clips get their filmstrip, waveform, silences and scenes
  let interrupted: string[] = [];
  try {
    interrupted = store.interruptedAnalyses();
  } catch (e) {
    // the project opens all the same; they are found at the next open
    console.warn(`[lynk] could not check for interrupted analyses: ${(e as Error).message}`);
  }
  for (const id of interrupted) queueAnalysis(id).catch(() => undefined);
  if (opts.currentProjectFile) writeCurrentProject(opts.currentProjectFile, store.dir);

  return {
    url,
    store,
    async importFiles(paths) {
      const assets: MediaAsset[] = [];
      for (const p of paths) {
        // named as an upload of the same file would be
        const name = basename(p) || 'upload.bin';
        const asset = await store.importMedia(p, { analyze: false, name, source: 'studio' });
        assets.push(asset);
        queueAnalysis(asset.id).catch(() => undefined);
      }
      return assets;
    },
    async close() {
      // a running reply stops first: its edits so far stay, the chat keeps it with a stopped note. The
      // wait for its running tool comes after the project has closed (below).
      const chatClosed = chat.close();
      analyses.clear('The project was closed.');
      if (opts.currentProjectFile) clearCurrentProject(opts.currentProjectFile, store.dir);
      store.off('change', onChange);
      store.off('analysis', onAnalysis);
      store.off('denoise', onDenoise);
      store.off('progress', onProgress);
      store.off('activity', onActivity);
      clearTimeout(clientsTimer);
      clearInterval(clientsPoll);
      clientsWatcher?.close();
      // The project first, before anything that takes time: Ctrl+C stops FFmpeg too, and an analysis
      // whose FFmpeg exits before the project counts as closed reads as failed, not interrupted, and is
      // not run again at the next open. Its render pages, faces page and export browsers close with it.
      const projectClosed = store.close();
      if (sceneTimer) clearTimeout(sceneTimer);
      if (sceneCheck) clearImmediate(sceneCheck);
      for (const w of sceneWatchers.values()) w.watcher.close();
      for (const c of events.clients) c.terminate();
      events.close();
      await Promise.all([chatClosed, projectClosed]);
      routes.dispose();
      const closed = new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections();
      await closed;
    },
  };
}
