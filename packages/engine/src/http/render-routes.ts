import type { Project } from '@lynkmotion/core';
import { existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FrameServer } from '../frames.ts';
import type { ProjectStore } from '../store.ts';
import { safeJoin, sendFile, sendJson } from './static.ts';

export function studioDist(): string {
  const env = process.env.LYNK_STUDIO_DIST;
  if (env) return resolve(env);
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'apps', 'studio', 'dist');
}

export function assertStudioBuilt(dist = studioDist()) {
  if (!existsSync(join(dist, 'render.html'))) {
    throw new Error(`The studio/renderer is not built (${dist}). Run \`pnpm build\` in the repository root first.`);
  }
}

export interface FrameSink {
  write(n: number, data: Buffer): Promise<void>;
  /** The project as it was when the export started; the render page draws this, not the live project. */
  project?: Project;
}

/** Binary header of a video frame reply: u32 request id, u32 width, u32 height. */
const FRAME_HEADER = 12;
/** Binary header of an export frame upload: u32 frame number. */
const UPLOAD_HEADER = 4;

/**
 * Routes the headless renderer (and the studio) need: project payload,
 * project files, exact video frames, and export frame upload.
 */
export class RenderRoutes {
  readonly frames = new FrameServer();
  readonly jobs = new Map<string, FrameSink>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 * 1024, perMessageDeflate: false });
  private connections = 0;

  constructor(private store: ProjectStore, private dist = studioDist()) {}

  async projectPayload(job?: string | null) {
    const fonts = (await this.store.customFonts()).map((f) => ({ family: f.family, url: `/project-files/fonts/${encodeURIComponent(f.file)}` }));
    const project = (job && this.jobs.get(job)?.project) || this.store.project;
    return { project, fonts, sceneVersions: this.sceneVersions(project) };
  }

  /** mtime of every project scene file in use, so renderers reload a scene after it is edited. */
  sceneVersions(project: Project): Record<string, number> {
    const out: Record<string, number> = {};
    for (const t of project.tracks) {
      for (const c of t.clips) {
        if (c.type !== 'three' || c.scene.startsWith('builtin:') || c.scene in out) continue;
        const file = safeJoin(this.store.dir, c.scene);
        try { out[c.scene] = file ? statSync(file).mtimeMs : 0; } catch { out[c.scene] = 0; }
      }
    }
    return out;
  }

  /** Returns true when the request was handled. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname;
    if (req.method === 'GET' && path === '/api/project') {
      const job = url.searchParams.get('job');
      if (job && !this.jobs.has(job)) {
        sendJson(res, 404, { error: 'no such export job' });
        return true;
      }
      sendJson(res, 200, await this.projectPayload(job));
      return true;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && path.startsWith('/api/media/')) {
      // By id, so media linked in place (absolute paths) is served too.
      const id = decodeURIComponent(path.slice('/api/media/'.length));
      const projects = [this.store.project, ...[...this.jobs.values()].map((j) => j.project).filter((p): p is Project => !!p)];
      const asset = projects.map((p) => p.media.find((m) => m.id === id)).find(Boolean);
      if (asset && sendFile(req, res, this.store.mediaPath(asset))) return true;
      sendJson(res, 404, { error: asset ? `media file missing: ${asset.path}` : `no media ${id}` });
      return true;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && path.startsWith('/project-files/')) {
      const rel = path.slice('/project-files/'.length);
      if (rel.split('/')[0] === '.lynk.lock') return false;
      const file = safeJoin(this.store.dir, rel);
      if (file && sendFile(req, res, file)) return true;
      sendJson(res, 404, { error: 'not found' });
      return true;
    }
    const fm = /^\/api\/frames\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && fm) {
      const asset = this.store.project.media.find((m) => m.id === fm[1]);
      if (!asset) { sendJson(res, 404, { error: `media ${fm[1]} not found` }); return true; }
      try {
        const t = Number(url.searchParams.get('t') ?? 0);
        const fps = Number(url.searchParams.get('fps') ?? this.store.project.settings.fps);
        const key = url.searchParams.get('key') ?? 'default';
        const max = Number(url.searchParams.get('max') ?? 1920);
        const f = await this.frames.frame(asset, this.store.mediaPath(asset), t, fps, key, max, 'http');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': f.data.length, 'X-Width': f.width, 'X-Height': f.height, 'Access-Control-Expose-Headers': 'X-Width, X-Height', 'Cache-Control': 'no-store' });
        res.end(f.data);
      } catch (e) {
        sendJson(res, 500, { error: (e as Error).message });
      }
      return true;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const rel = path === '/' ? 'index.html' : path.slice(1);
      const file = safeJoin(this.dist, rel);
      const cache = rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
      if (file && sendFile(req, res, file, cache)) return true;
    }
    return false;
  }

  /**
   * The render socket (`/ws/render`): binary transport for video frames
   * (engine → page) and export frames (page → engine). Several times faster
   * than HTTP for 8 MB frames. Returns true when the upgrade was handled.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname !== '/ws/render') return false;
    this.wss.handleUpgrade(req, socket, head, (ws) => this.serveRenderSocket(ws));
    return true;
  }

  private serveRenderSocket(ws: WebSocket) {
    const conn = ++this.connections;
    let job: FrameSink | null = null;
    // Messages are handled strictly in order: frame requests and uploads never interleave.
    let chain: Promise<void> = Promise.resolve();
    const reply = (msg: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };
    ws.on('message', (data, isBinary) => {
      chain = chain.then(async () => {
        if (isBinary) {
          const buf = data as Buffer;
          const n = buf.readUInt32LE(0);
          try {
            if (!job) throw new Error('no export job started on this socket');
            await job.write(n, buf.subarray(UPLOAD_HEADER));
            reply({ ack: n });
          } catch (e) {
            reply({ ack: n, error: (e as Error).message });
          }
          return;
        }
        let msg: { id?: number; type?: string; job?: string; mediaId?: string; t?: number; fps?: number; key?: string; max?: number };
        try { msg = JSON.parse(String(data)); } catch { return; }
        if (msg.type === 'begin') {
          job = this.jobs.get(msg.job ?? '') ?? null;
          reply({ id: msg.id, ok: !!job, error: job ? undefined : 'no such export job' });
          return;
        }
        if (msg.type === 'frame') {
          const id = msg.id ?? 0;
          try {
            const asset = (job?.project ?? this.store.project).media.find((m) => m.id === msg.mediaId);
            if (!asset) throw new Error(`media ${msg.mediaId} not found`);
            const f = await this.frames.frame(asset, this.store.mediaPath(asset), msg.t ?? 0, msg.fps ?? this.store.project.settings.fps, msg.key ?? 'default', msg.max ?? 1920, `socket${conn}`);
            const head = Buffer.alloc(FRAME_HEADER);
            head.writeUInt32LE(id, 0);
            head.writeUInt32LE(f.width, 4);
            head.writeUInt32LE(f.height, 8);
            ws.send(Buffer.concat([head, f.data]));
          } catch (e) {
            reply({ id, error: (e as Error).message });
          }
        }
      }).catch(() => undefined);
    });
  }

  dispose() {
    this.frames.dispose();
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
  }
}
