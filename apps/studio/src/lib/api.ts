import type { Analysis, Progress, Project, SilenceReport, Transcript } from '@lynkmotion/core';
import { t } from '../strings/index.ts';
import { PROVIDERS, type ProviderId } from './assistant.ts';

export interface ExportJob {
  id: string;
  status: 'running' | 'done' | 'error';
  stage: string;
  progress: number;
  result?: { file: string; size: number; duration: number; bitrateKbps: number; width: number; height: number; fps: number; preset: string; warnings: string[] };
  error?: string;
}

/** An AI app connected over MCP (the server's ClientPresence). */
/** What the connect dialog copies: the MCP JSON for Claude, and the same launch as three fields for ChatGPT. */
export interface AgentConfig {
  config: Record<string, unknown>; command: string;
  chatgpt: { command: string; args: string[]; env: Record<string, string> };
}
export interface ClientPresence { app: 'claude' | 'chatgpt' | 'other'; name: string; label: string; pid: number; at: number; since?: number }

/** What an AI app's call was about (the engine's ActivityLabel): the chat panel turns it into a sentence. */
export interface ActivityLabel {
  key: 'look' | 'ops' | 'import' | 'transcribe' | 'frame' | 'sheet' | 'export' | 'cutout' | 'create' | 'other';
  media?: string;
  count?: number;
  at?: number;
}

/** One line of the project's activity log (the engine's ActivityEntry); a call has a 'start' and a 'done' or 'error' line with one id. */
export interface ActivityEntry {
  id: string;
  at: number;
  app: 'claude' | 'chatgpt' | 'other';
  name: string;
  tool: string;
  status: 'start' | 'done' | 'error';
  label: ActivityLabel;
}

export interface StudioState {
  project: Project;
  transcripts: Record<string, Transcript>;
  analysis: Record<string, Analysis>;
  analyzing: string[];
  /** Media with a noise-free audio file ("Ruis weg"), and those being cleaned now. */
  denoised?: string[];
  denoising?: string[];
  canUndo: boolean;
  canRedo: boolean;
  fonts: { family: string; url: string }[];
  jobs: ExportJob[];
  progress?: Progress | null;
  progressAt?: number | null;
  /** The AI apps connected over MCP, newest first. */
  clients?: ClientPresence[];
  /** The last lines of the project's activity log. */
  activity?: ActivityEntry[];
  /** Versions (mtimes) of the project's scene files in use: a new one reloads that scene. */
  sceneVersions?: Record<string, number>;
  /** A reply of the in-app assistant is running. */
  chatRunning?: boolean;
  /** The studio's own state of this project. */
  ui?: StudioUi;
}

/** What the server shows of a failed request (redacted there): the status and type when it has them, and the message. */
export interface ErrorDetails { status?: number; type?: string; message: string }

/** `details` of an error event, kept only when it has the shape; anything else is left out. */
export function errorDetails(v: unknown): ErrorDetails | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const d = v as Record<string, unknown>;
  if (typeof d.message !== 'string' || !d.message) return undefined;
  return {
    message: d.message,
    ...(typeof d.status === 'number' ? { status: d.status } : {}),
    ...(typeof d.type === 'string' && d.type ? { type: d.type } : {}),
  };
}

/** Why a reply ended early (the server's ChatErrorCode): the key, the provider, a limit, a refusal, anything else. */
export type ChatErrorCode = 'missing' | 'invalid' | 'no-credit' | 'rate-limited' | 'overloaded' | 'offline' | 'blocked' | 'failed' | 'limit' | 'refusal' | 'stuck';
/** Why a reply ended early; the CLI keeps the same list (CHAT_ERROR_CODES in apps/cli/src/assistant/loop.ts), a test holds them in step. */
export const CHAT_ERRORS: readonly ChatErrorCode[] = ['missing', 'invalid', 'no-credit', 'rate-limited', 'overloaded', 'offline', 'blocked', 'failed', 'limit', 'refusal', 'stuck'];

/**
 * One event of a reply of the in-app assistant (the server's ChatEvent). A reply runs until its `done`,
 * which carries the reply's id and how it ended. The plan itself comes as a 'progress' event.
 */
export type ChatEvent =
  | { type: 'text'; delta?: string }
  | { type: 'tool'; name?: string; status?: 'start' | 'done' | 'error' }
  | { type: 'progress' }
  | { type: 'error'; code?: string; details?: unknown }
  | { type: 'done'; replyId: string; revisionBefore?: number; revisionAfter?: number; changed?: boolean; stopped?: true; mixed?: true };

export interface ChatUserMessage { role: 'user'; text: string; at: number }

/** A reply as the server stores it (`.cache/chat.json`), and as the studio follows it while it runs. */
export interface ChatReply {
  role: 'assistant';
  /** Empty until the answer to her message names it. */
  replyId: string;
  provider: ProviderId;
  text: string;
  tools: { name: string; status: 'done' | 'error' }[];
  revisionBefore: number;
  revisionAfter: number;
  changed: boolean;
  error?: ChatErrorCode;
  /** Only while the reply that failed is live (never stored): what the provider said, already redacted by the server. */
  details?: ErrorDetails;
  stopped?: boolean;
  /** Someone else edited while it ran: its undo would undo theirs too. */
  mixed?: boolean;
  undone?: boolean;
  pending?: boolean;
  /** A plan came in while it ran (its report_progress may not be in `tools` yet). */
  plan?: boolean;
  at: number;
}

export type ChatMessage = ChatUserMessage | ChatReply;

/** Why undoing a reply was refused: it is gone, it changed nothing, something changed since, or the history is gone. */
export type ChatUndoResult = { ok: true } | { ok: false; code: 'not-found' | 'unchanged' | 'changed-since' | 'no-history' | 'FAILED' };

/** The studio's own state of a project (`.cache/studio.json`): whether the chat panel is open. */
export interface StudioUi { chatOpen?: boolean }

/** Why her message was not sent: the assistant is still on the last one, it is too long, or anything else. */
export type ChatSendResult = { ok: true; replyId: string } | { ok: false; code: 'BUSY' | 'TOO_LONG' | 'FAILED' };

export interface OpError { opIndex: number; op?: string; code: string; path?: string; message: string; hint?: string }
/** The project is not in the reply: it reaches every client once, in the 'change' broadcast. */
export type OpsResult = { ok: true; revision: number; created: string[]; warnings: string[]; silences?: SilenceReport } | { ok: false; error: OpError };

export type ServerEvent =
  /** `testHooks`: the server runs for the e2e tests (LYNK_STUDIO_TEST=1), see exposeTestHooks. */
  | ({ type: 'hello'; testHooks?: boolean } & StudioState)
  | { type: 'change'; kind: string; source: string; revision: number; project: Project; transcripts: Record<string, Transcript | null>; sceneVersions?: Record<string, number>; canUndo: boolean; canRedo: boolean }
  /** A scene file in use was changed on disk (an agent rewrote it). */
  | { type: 'scenes'; sceneVersions: Record<string, number> }
  /** 'faces': face detection finished after the analysis ('done'), and `analysis` now has them. */
  | { type: 'analysis'; mediaId: string; status: 'running' | 'done' | 'faces' | 'error'; analysis?: Analysis; error?: string }
  /** The noise-free audio file of a media is being made, is ready, or failed (the original audio plays then). */
  | { type: 'denoise'; mediaId: string; status: 'running' | 'done' | 'error'; error?: string }
  | ({ type: 'export' } & ExportJob)
  | { type: 'progress'; progress: Progress | null; at: number }
  /** Lines the AI apps added to the activity log. */
  | { type: 'activity'; entries: ActivityEntry[] }
  /** The AI apps connected over MCP now. */
  | { type: 'clients'; clients: ClientPresence[] }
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
  /** The project's conversation and the chosen provider; null when it cannot be read. Never throws. */
  chatLog: async (): Promise<{ messages: ChatMessage[]; running: boolean; provider: ProviderId } | null> => {
    try {
      const r = await fetch('/api/chat');
      if (!r.ok) return null;
      const data = await r.json() as { messages?: unknown; running?: unknown; provider?: { id?: unknown } };
      if (!Array.isArray(data?.messages)) return null;
      const provider = PROVIDERS.includes(data.provider?.id as ProviderId) ? data.provider!.id as ProviderId : 'claude';
      return { messages: data.messages.flatMap(chatMessage), running: data.running === true, provider };
    } catch {
      return null;
    }
  },
  /** Stop the running reply after its running tool. Never throws. */
  chatStop: async (): Promise<void> => {
    try { await fetch('/api/chat/stop', { method: 'POST' }); } catch { /* the reply ends anyway, or the socket says so */ }
  },
  /** Undo a reply in one step, only while it is the latest change. Never throws. */
  chatUndo: async (replyId: string): Promise<ChatUndoResult> => {
    try {
      const r = await fetch('/api/chat/undo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ replyId }) });
      const data = await r.json().catch(() => null) as { ok?: boolean; error?: { code?: unknown } } | null;
      if (r.ok && data?.ok) return { ok: true };
      const c = data?.error?.code;
      return { ok: false, code: c === 'not-found' || c === 'unchanged' || c === 'changed-since' || c === 'no-history' ? c : 'FAILED' };
    } catch {
      return { ok: false, code: 'FAILED' };
    }
  },
  /** Keep the studio's own state of this project (whether the chat panel is open). Never throws. */
  saveUi: async (ui: StudioUi): Promise<void> => {
    try { await fetch('/api/ui', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ui) }); } catch { /* kept for this visit only */ }
  },
  agentConfig: async (): Promise<AgentConfig> => {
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
  /** The pending reconnect: stop() cancels it, so no socket opens after the page is done with it. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = () => {
    timer = undefined;
    if (closed) return;
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => { retry = 0; onStatus(true); };
    ws.onmessage = (m) => onEvent(JSON.parse(m.data as string) as ServerEvent);
    ws.onclose = () => {
      onStatus(false);
      if (!closed) timer = setTimeout(open, Math.min(5000, 300 * 2 ** retry++));
    };
  };
  open();
  return () => { closed = true; clearTimeout(timer); ws?.close(); };
}

/** A stored message from the server, checked: anything it does not know is left out. */
function chatMessage(m: unknown): ChatMessage[] {
  if (!m || typeof m !== 'object') return [];
  const v = m as Record<string, unknown>;
  const at = typeof v.at === 'number' ? v.at : 0;
  if (v.role === 'user' && typeof v.text === 'string') return [{ role: 'user', text: v.text, at }];
  if (v.role !== 'assistant' || typeof v.replyId !== 'string') return [];
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  return [{
    role: 'assistant',
    replyId: v.replyId,
    provider: PROVIDERS.includes(v.provider as ProviderId) ? v.provider as ProviderId : 'claude',
    text: typeof v.text === 'string' ? v.text : '',
    tools: Array.isArray(v.tools)
      ? v.tools.flatMap((t: { name?: unknown; status?: unknown }) => (typeof t?.name === 'string' ? [{ name: t.name, status: t.status === 'error' ? 'error' as const : 'done' as const }] : []))
      : [],
    revisionBefore: num(v.revisionBefore),
    revisionAfter: num(v.revisionAfter),
    changed: v.changed === true,
    ...(CHAT_ERRORS.includes(v.error as ChatErrorCode) ? { error: v.error as ChatErrorCode } : {}),
    ...(v.stopped === true ? { stopped: true } : {}),
    ...(v.mixed === true ? { mixed: true } : {}),
    ...(v.undone === true ? { undone: true } : {}),
    ...(v.pending === true ? { pending: true } : {}),
    at,
  }];
}
