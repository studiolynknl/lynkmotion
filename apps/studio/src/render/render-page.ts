/**
 * Headless render page. Loaded by the engine in Chromium for exports, stills
 * and contact sheets. Uses exactly the same renderer as the editor preview.
 */
import '../fonts.ts';
import { toTimecode, type Project } from '@lynkmotion/core';
import { i420ToRgba, rgbaToI420 } from '@lynkmotion/renderer/yuv';
import { VideoStreams } from '@lynkmotion/renderer/streams';
import { Compositor, ensureFonts, evaluateFrame, ThreeHost, type FrameSources, type RenderNode } from '@lynkmotion/renderer';

interface ProjectPayload { project: Project; fonts: { family: string; url: string }[]; sceneVersions?: Record<string, number> }

let project: Project;
let fonts: ProjectPayload['fonts'] = [];
const images = new Map<string, HTMLImageElement>();
let sceneVersions: Record<string, number> = {};
const three = new ThreeHost({
  strict: true,
  version: (path) => sceneVersions[path],
  loadModule: async (path, version) => (await import(/* @vite-ignore */ `/project-files/${path}?v=${version}`)).default,
});

/** Exports, stills and sheets fail loudly instead of leaving a layer out. */
function strictCompositor(ctx: ConstructorParameters<typeof Compositor>[0], scale: number) {
  const c = new Compositor(ctx, scale);
  c.strict = true;
  return c;
}

/** Load the live project, or with `job` the snapshot an export started from. */
async function load(job?: string) {
  const r = await fetch(job ? `/api/project?job=${encodeURIComponent(job)}` : '/api/project');
  if (!r.ok) throw new Error(`load project: HTTP ${r.status}`);
  const data = (await r.json()) as ProjectPayload;
  project = data.project;
  fonts = data.fonts ?? [];
  sceneVersions = data.sceneVersions ?? {};
  await ensureFonts(project, fonts);
  const imageMedia = project.media.filter((m) => m.kind === 'image');
  await Promise.all(imageMedia.map(async (m) => {
    if (images.has(m.id)) return;
    const img = new Image();
    img.src = `/api/media/${encodeURIComponent(m.id)}`;
    // A failed image stays out of the map; the strict compositor then names it if a clip uses it.
    try { await img.decode(); images.set(m.id, img); } catch { console.warn('image failed', m.id, m.path); }
  }));
}

/**
 * One WebSocket to the engine: exact video frames come in, export frames go
 * out. Binary over a socket is several times faster than HTTP for 8 MB frames.
 */
class RenderSocket {
  private ws: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private acks = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  private failure: Error | null = null;

  private open(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    if (this.opening) return this.opening;
    this.opening = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/render`);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => { this.ws = ws; this.opening = null; this.failure = null; resolve(ws); };
      ws.onerror = () => reject(new Error('render socket failed to open'));
      ws.onclose = () => {
        this.ws = null;
        this.opening = null;
        const err = new Error('render socket closed');
        for (const p of this.pending.values()) p.reject(err);
        for (const a of this.acks.values()) a.reject(err);
        this.pending.clear();
        this.acks.clear();
      };
      ws.onmessage = (ev) => this.onMessage(ev.data);
    });
    return this.opening;
  }

  private onMessage(data: ArrayBuffer | string) {
    if (typeof data !== 'string') {
      const view = new DataView(data);
      const id = view.getUint32(0, true);
      const width = view.getUint32(4, true);
      const height = view.getUint32(8, true);
      const p = this.pending.get(id);
      this.pending.delete(id);
      p?.resolve({ width, height, i420: new Uint8Array(data, 12) });
      return;
    }
    const msg = JSON.parse(data) as { id?: number; ack?: number; error?: string; ok?: boolean };
    if (msg.ack !== undefined) {
      const a = this.acks.get(msg.ack);
      this.acks.delete(msg.ack);
      if (msg.error) {
        this.failure = new Error(msg.error);
        a?.reject(this.failure);
      } else a?.resolve();
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error));
      else p?.resolve(msg);
    }
  }

  private async request<T>(msg: Record<string, unknown>): Promise<T> {
    const ws = await this.open();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  frame(mediaId: string, t: number, fps: number, key: string, max: number) {
    return this.request<{ width: number; height: number; i420: Uint8Array }>({ type: 'frame', mediaId, t, fps, key, max });
  }

  /** Bind this socket to export job `job`; an upload error of an earlier job no longer counts. */
  begin(job: string) {
    this.failure = null;
    return this.request<{ ok: boolean }>({ type: 'begin', job });
  }

  /**
   * Send one export frame (u32 frame number + I420 planes); resolves when the engine has written it.
   * The message is sent before this returns, so the caller may fill `msg` with the next frame.
   * Needs the socket that `begin` opened: the export job is bound to it.
   */
  upload(n: number, msg: Uint8Array): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('render socket closed'));
    new DataView(msg.buffer, msg.byteOffset).setUint32(0, n, true);
    const done = new Promise<void>((resolve, reject) => this.acks.set(n, { resolve, reject }));
    ws.send(msg);
    return done;
  }
}

const socket = new RenderSocket();

let renders = 0;
/** Decoder streams for one export, still or sheet; their keys are not reused by later renders. */
function newStreams() {
  return new VideoStreams(`r${++renders}.`, project.settings.fps);
}

/**
 * Exact video frames from the engine's FFmpeg frame server. Each clip reads from a decoder
 * stream; cuts that continue forward in a source share one (see VideoStreams). Solid overlays
 * of a transition draw no video, so they ask for none.
 */
async function fetchVideoFrames(nodes: RenderNode[], maxSide: number, streams: VideoStreams): Promise<Map<RenderNode, ImageBitmap>> {
  const out = new Map<RenderNode, ImageBitmap>();
  const video = nodes.filter((n) => n.clip.type === 'video' && !n.solid);
  const keys = streams.assign(video.map((n) => ({ mediaId: (n.clip as { mediaId: string }).mediaId, clipId: n.clip.id, t: n.sourceTime ?? 0 })));
  await Promise.all(video.map(async (n, i) => {
    const clip = n.clip as { mediaId: string; id: string };
    const f = await socket.frame(clip.mediaId, n.sourceTime ?? 0, project.settings.fps, keys[i], maxSide);
    const rgba = new Uint8ClampedArray(f.width * f.height * 4);
    i420ToRgba(f.i420, f.width, f.height, rgba);
    out.set(n, await createImageBitmap(new ImageData(rgba, f.width, f.height)));
  }));
  return out;
}

function makeCanvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

interface PreparedFrame { nodes: RenderNode[]; frames: Map<RenderNode, ImageBitmap> }

/** Evaluate the timeline at `t` and fetch its video frames (can run ahead of drawing). */
function prepareFrame(t: number, streams: VideoStreams): Promise<PreparedFrame> {
  const nodes = evaluateFrame(project, t);
  const maxSide = Math.min(3840, Math.round(Math.max(project.settings.width, project.settings.height) * 1.5));
  return fetchVideoFrames(nodes, maxSide, streams).then((frames) => ({ nodes, frames }));
}

async function drawPrepared(comp: Compositor, f: PreparedFrame) {
  await three.prepare(project, f.nodes);
  const sources: FrameSources = {
    video: (n) => f.frames.get(n) ?? null,
    image: (id) => images.get(id) ?? null,
    three,
  };
  comp.render(project, f.nodes, sources);
  for (const b of f.frames.values()) b.close();
}

async function drawAt(comp: Compositor, t: number, streams: VideoStreams) {
  await drawPrepared(comp, await prepareFrame(t, streams));
}

const api = {
  /**
   * Render frames [first, first+count) at `start + n/fps` and stream them to
   * export job `job`. Up to two uploads stay in flight so drawing the next
   * frame overlaps sending the previous one. One I420 buffer serves every
   * frame: the socket copies a message when it is sent.
   */
  async exportFrames(job: string, width: number, height: number, fps: number, start: number, first: number, count: number) {
    await load(job);
    await socket.begin(job);
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false })!;
    const comp = strictCompositor(ctx, width / project.settings.width);
    const streams = newStreams();
    const msg = new Uint8Array(4 + width * height * 1.5);
    const i420 = msg.subarray(4);
    const inFlight: Promise<void>[] = [];
    // Video frames for frame n+1 are fetched while frame n is drawn and sent.
    let next: Promise<PreparedFrame> | null = count > 0 ? prepareFrame(start + first / fps, streams) : null;
    for (let i = 0; i < count; i++) {
      const n = first + i;
      const prepared = await next!;
      next = i + 1 < count ? prepareFrame(start + (n + 1) / fps, streams) : null;
      next?.catch(() => undefined);
      await drawPrepared(comp, prepared);
      const px = ctx.getImageData(0, 0, width, height).data;
      rgbaToI420(px, width, height, i420);
      const sent = socket.upload(n, msg);
      sent.catch(() => undefined); // awaited below; avoid an unhandled-rejection log meanwhile
      inFlight.push(sent);
      if (inFlight.length >= 2) await inFlight.shift();
    }
    await Promise.all(inFlight);
    return count;
  },

  async still(t: number, width: number) {
    await load();
    const scale = width / project.settings.width;
    const canvas = makeCanvas(width, Math.round(project.settings.height * scale));
    const ctx = canvas.getContext('2d', { alpha: false })!;
    await drawAt(strictCompositor(ctx, scale), t, newStreams());
    return canvas.toDataURL('image/png');
  },

  async sheet(times: number[], cellWidth: number, columns: number) {
    await load();
    const scale = cellWidth / project.settings.width;
    const cellH = Math.round(project.settings.height * scale);
    const label = 22;
    const rows = Math.ceil(times.length / columns);
    const sheet = makeCanvas(columns * cellWidth + (columns + 1) * 8, rows * (cellH + label) + (rows + 1) * 8);
    const sctx = sheet.getContext('2d')!;
    sctx.fillStyle = '#16161a';
    sctx.fillRect(0, 0, sheet.width, sheet.height);
    const cell = makeCanvas(cellWidth, cellH);
    const cctx = cell.getContext('2d', { alpha: false })!;
    const comp = strictCompositor(cctx, scale);
    const streams = newStreams();
    for (let i = 0; i < times.length; i++) {
      await drawAt(comp, times[i], streams);
      const x = 8 + (i % columns) * (cellWidth + 8);
      const y = 8 + Math.floor(i / columns) * (cellH + label + 8);
      sctx.drawImage(cell, x, y + label);
      sctx.fillStyle = '#e6e6ea';
      sctx.font = '600 14px "Roboto Mono"';
      sctx.textBaseline = 'middle';
      sctx.fillText(`${toTimecode(times[i], project.settings.fps)}  (${times[i].toFixed(2)}s)`, x, y + label / 2);
    }
    return sheet.toDataURL('image/png');
  },
};

(window as unknown as { lynk: typeof api; lynkReady: boolean }).lynk = api;
(window as unknown as { lynkReady: boolean }).lynkReady = true;
