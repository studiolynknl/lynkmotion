import type { Analysis, Progress, Project, Transcript } from '@lynkmotion/core';
import { t } from '../strings/index.ts';

export interface ExportJob {
  id: string;
  status: 'running' | 'done' | 'error';
  stage: string;
  progress: number;
  result?: { file: string; size: number; duration: number; bitrateKbps: number; width: number; height: number; fps: number; preset: string; warnings: string[] };
  error?: string;
}

export interface StudioState {
  project: Project;
  transcripts: Record<string, Transcript>;
  analysis: Record<string, Analysis>;
  analyzing: string[];
  canUndo: boolean;
  canRedo: boolean;
  fonts: { family: string; url: string }[];
  jobs: ExportJob[];
  progress?: Progress | null;
  progressAt?: number | null;
  /** Versions (mtimes) of the project's scene files in use: a new one reloads that scene. */
  sceneVersions?: Record<string, number>;
  /** A reply of the in-app assistant is running. */
  chatRunning?: boolean;
}

/**
 * One event of a reply of the in-app assistant (the server's ChatEvent). The studio reads only what it
 * needs here: a reply runs until its `done`, which carries the reply's id.
 */
export type ChatEvent = { type: 'done'; replyId: string } | { type: 'text' | 'tool' | 'progress' | 'error' };

/** Why her message was not sent: the assistant is still on the last one, it is too long, or anything else. */
export type ChatSendResult = { ok: true; replyId: string } | { ok: false; code: 'BUSY' | 'TOO_LONG' | 'FAILED' };

export interface OpError { opIndex: number; op?: string; code: string; path?: string; message: string; hint?: string }
/** The project is not in the reply: it reaches every client once, in the 'change' broadcast. */
export type OpsResult = { ok: true; revision: number; created: string[]; warnings: string[] } | { ok: false; error: OpError };

export type ServerEvent =
  /** `testHooks`: the server runs for the e2e tests (LYNK_STUDIO_TEST=1), see exposeTestHooks. */
  | ({ type: 'hello'; testHooks?: boolean } & StudioState)
  | { type: 'change'; kind: string; source: string; revision: number; project: Project; transcripts: Record<string, Transcript | null>; sceneVersions?: Record<string, number>; canUndo: boolean; canRedo: boolean }
  /** A scene file in use was changed on disk (an agent rewrote it). */
  | { type: 'scenes'; sceneVersions: Record<string, number> }
  /** 'faces': face detection finished after the analysis ('done'), and `analysis` now has them. */
  | { type: 'analysis'; mediaId: string; status: 'running' | 'done' | 'faces' | 'error'; analysis?: Analysis; error?: string }
  | ({ type: 'export' } & ExportJob)
  | { type: 'progress'; progress: Progress | null; at: number }
  | { type: 'chat'; event: ChatEvent };

async function post<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok && r.status !== 422) throw new Error(data?.error?.message ?? data?.error ?? `HTTP ${r.status}`);
  return data as T;
}

export const api = {
  project: async (): Promise<{ project: Project }> => {
    const r = await fetch('/api/project');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },
  ops: (ops: unknown[]) => post<OpsResult>('/api/ops', { ops, source: 'studio' }),
  /** The project comes in the 'change' broadcast, as for ops. */
  undo: () => post<{ ok: boolean; revision: number }>('/api/undo'),
  redo: () => post<{ ok: boolean; revision: number }>('/api/redo'),
  transcribe: (mediaId: string, opts: { provider?: string; language?: string; force?: boolean } = {}) => post<{ ok: boolean }>('/api/transcribe', { mediaId, ...opts }),
  cutout: (mediaId: string) => post<{ ok: boolean; hint: string }>('/api/cutout', { mediaId }),
  startExport: (opts: { preset: string; quality: string; targetSizeMB?: number }) => post<ExportJob>('/api/export', opts),
  presets: async () => (await fetch('/api/presets')).json() as Promise<{ platforms: { id: string; label: string; aspects: string[]; maxLongSide: number; maxFps: number; targetSizeMB?: number; audioKbps: number; notes: string }[]; quality: { id: string; crf: number; maxrateKbps: number; label: string }[] }>,
  async upload(file: File) {
    const r = await fetch('/api/import', { method: 'POST', headers: { 'x-filename': encodeURIComponent(file.name) }, body: file });
    // an error page from a proxy or a too large body is not JSON
    const data = await r.json().catch(() => null);
    if (!r.ok) throw new Error(data?.error?.message ?? t().errors.upload(r.status));
    return data as { ok: true; asset: { id: string } };
  },
  /** Her message to the assistant, in the app's language; the reply follows over the socket. Never throws. */
  chat: async (text: string, lang: string): Promise<ChatSendResult> => {
    try {
      const r = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, lang }) });
      const data = await r.json().catch(() => null) as { ok?: boolean; replyId?: unknown; error?: { code?: unknown } } | null;
      if (r.ok && data?.ok && typeof data.replyId === 'string') return { ok: true, replyId: data.replyId };
      const c = data?.error?.code;
      // BAD_TEXT: the page sends no empty message, so it is one over the server's limit
      return { ok: false, code: c === 'BUSY' ? 'BUSY' : c === 'BAD_TEXT' ? 'TOO_LONG' : 'FAILED' };
    } catch {
      return { ok: false, code: 'FAILED' };
    }
  },
  agentConfig: async (): Promise<{ config: Record<string, unknown>; command: string }> => {
    const r = await fetch('/api/agent-config');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },
  waveform: async (mediaId: string): Promise<{ perSecond: number; peaks: number[] } | null> => {
    const r = await fetch(`/api/waveform/${mediaId}`);
    return r.ok ? r.json() : null;
  },
  filmstrip: async (mediaId: string): Promise<{ interval: number; count: number; tileWidth: number; tileHeight: number } | null> => {
    const r = await fetch(`/cache/filmstrips/${mediaId}.json`);
    return r.ok ? r.json() : null;
  },
};

/** Live connection: the server pushes every change (also from agents) over /ws. */
export function connectEvents(onEvent: (e: ServerEvent) => void, onStatus: (connected: boolean) => void) {
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 0;
  const open = () => {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => { retry = 0; onStatus(true); };
    ws.onmessage = (m) => onEvent(JSON.parse(m.data as string) as ServerEvent);
    ws.onclose = () => {
      onStatus(false);
      if (!closed) setTimeout(open, Math.min(5000, 300 * 2 ** retry++));
    };
  };
  open();
  return () => { closed = true; ws?.close(); };
}
