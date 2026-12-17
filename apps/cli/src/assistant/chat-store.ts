/**
 * The project's conversation with the in-app assistant, kept in `.cache/chat.json`: what she typed, the
 * replies' text, the tools they used, their errors and the revisions before and after each (for "Ongedaan
 * maken"). It holds no keys and no images: tool results and the providers' raw replies stay in memory,
 * for the reply that is running.
 *
 * One reply runs at a time. Stopping, or closing the project, ends it after the running tool; the reply
 * is saved with a stopped note, and its plan ends as stopped.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from '@lynkmotion/core';
import type { ProjectStore } from '@lynkmotion/engine';
import type { RenderHost } from '../actions.ts';
import { isProviderId, type ProviderId } from './keys.ts';
import { CHAT_ERROR_CODES, runReply, watchEdits, type ChatErrorCode, type ChatEvent } from './loop.ts';
import type { Lang } from './prompt.ts';
import { redactFor } from './redact.ts';
import type { ChatMessage, Provider } from './providers.ts';

export interface StoredUserMessage { role: 'user'; text: string; at: number }

export interface StoredReply {
  role: 'assistant';
  replyId: string;
  provider: ProviderId;
  text: string;
  /** The tools it ran, in order. */
  tools: { name: string; status: 'done' | 'error' }[];
  revisionBefore: number;
  revisionAfter: number;
  changed: boolean;
  error?: ChatErrorCode;
  /** She stopped it, or the project closed while it ran. */
  stopped?: boolean;
  /** Someone else edited while it ran: undoing it would undo their edit too. */
  mixed?: boolean;
  /** Undone from the chat. */
  undone?: boolean;
  /** Still running (only while it runs; a reply found pending on open was cut off, and counts as stopped). */
  pending?: boolean;
  at: number;
}

export type StoredMessage = StoredUserMessage | StoredReply;

/** A message as the studio gets it: a reply says whether its "Ongedaan maken" works now. */
export type ChatMessageView = StoredUserMessage | (StoredReply & { undoable: boolean });

/** The messages the model may see again; the loop keeps them within their own budget (see budget.ts). */
const HISTORY_MESSAGES = 40;

/** How long closing the project waits for the running tool before it closes anyway. */
const CLOSE_WAIT_MS = 4_000;

const chatFile = (store: ProjectStore) => join(store.paths.cache, 'chat.json');

const num = (v: unknown, otherwise: number) => (typeof v === 'number' && Number.isFinite(v) ? v : otherwise);

/**
 * A stored reply as the chat uses it, whatever the file held: each field of the right kind or its
 * default, so one odd entry (a hand-edited file, an older version) never breaks a later reply. A reply
 * left pending by a process that ended is stopped.
 */
function storedReply(m: Record<string, unknown>, replyId: string, provider: ProviderId): StoredReply {
  const revisionBefore = num(m.revisionBefore, 0);
  const revisionAfter = num(m.revisionAfter, revisionBefore);
  const tools = Array.isArray(m.tools)
    ? m.tools.flatMap((t: unknown): StoredReply['tools'] => {
      const x = t as { name?: unknown; status?: unknown } | null;
      return x && typeof x.name === 'string' ? [{ name: x.name, status: x.status === 'error' ? 'error' : 'done' }] : [];
    })
    : [];
  return {
    role: 'assistant', replyId, provider, text: typeof m.text === 'string' ? m.text : '', tools,
    revisionBefore, revisionAfter, changed: m.changed === true,
    ...(CHAT_ERROR_CODES.includes(m.error as ChatErrorCode) ? { error: m.error as ChatErrorCode } : {}),
    ...(m.stopped || m.pending ? { stopped: true } : {}),
    ...(m.mixed ? { mixed: true } : {}),
    ...(m.undone ? { undone: true } : {}),
    at: num(m.at, 0),
  };
}

/** The messages in chat.json, each read with defaults (see storedReply). Never throws. */
export function readChat(store: ProjectStore): StoredMessage[] {
  try {
    const raw = JSON.parse(readFileSync(chatFile(store), 'utf8')) as { messages?: unknown };
    if (!Array.isArray(raw.messages)) return [];
    return raw.messages.flatMap((v: unknown): StoredMessage[] => {
      if (!v || typeof v !== 'object') return [];
      const m = v as Record<string, unknown>;
      if (m.role === 'user' && typeof m.text === 'string') return [{ role: 'user', text: m.text, at: num(m.at, 0) }];
      if (m.role !== 'assistant' || typeof m.replyId !== 'string' || !isProviderId(m.provider)) return [];
      return [storedReply(m, m.replyId, m.provider)];
    });
  } catch {
    return [];
  }
}

function writeChat(store: ProjectStore, messages: StoredMessage[]) {
  mkdirSync(store.paths.cache, { recursive: true });
  const file = chatFile(store);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ messages }, null, 2));
  renameSync(tmp, file);
}

/** The stored conversation as the model reads it: what was said, and how a reply ended. */
function history(messages: StoredMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages.slice(-HISTORY_MESSAGES)) {
    if (m.role === 'user') {
      // a message whose reply was lost: the model still sees a reply, so turns alternate
      if (out.at(-1)?.role === 'user') out.push({ role: 'assistant', text: '(no reply)', calls: [] });
      out.push({ role: 'user', text: m.text });
      continue;
    }
    if (out.at(-1)?.role !== 'user') continue;
    const notes = [
      m.tools.length ? `[Tools used: ${[...new Set(m.tools.map((t) => t.name))].join(', ')}.]` : '',
      m.stopped ? '[She stopped this reply before it was finished.]' : '',
      m.error ? `[This reply ended early: ${m.error}.]` : '',
      m.undone ? '[She undid the changes of this reply.]' : '',
    ].filter(Boolean);
    out.push({ role: 'assistant', text: [m.text, ...notes].filter(Boolean).join('\n\n') || '(no text)', calls: [] });
  }
  return out;
}

export interface Chat {
  /** The conversation, each reply with whether it can be undone now. */
  messages(): ChatMessageView[];
  running(): boolean;
  /** Start a reply to `text`; refused while one runs. */
  send(text: string, lang?: Lang): { replyId: string } | { error: 'busy' };
  /** Stop the running reply (after its running tool). False when none runs. */
  stop(): boolean;
  /** Undo a reply in one step, only while it is the latest change. */
  undo(replyId: string): Promise<{ ok: true; revision: number } | { ok: false; code: 'not-found' | 'unchanged' | 'changed-since' | 'no-history' }>;
  /** Resolves when no reply runs. */
  idle(): Promise<void>;
  /** The project closes: stop the reply and save the chat with its stopped note now; the promise waits briefly for the running tool. */
  close(): Promise<void>;
}

export function createChat(opts: {
  store: ProjectStore;
  /** The chosen provider, made when a reply starts (the key may have changed meanwhile). */
  provider: () => Provider;
  /** Every event of a reply, for the studio (the server sends it as `{ type: 'chat', event }`). */
  broadcast: (event: ChatEvent) => void;
  host?: () => RenderHost;
  heartbeatMs?: number;
}): Chat {
  const { store } = opts;
  const messages = readChat(store);
  let current: { abort: AbortController; done: Promise<void>; reply: StoredReply; edits: ReturnType<typeof watchEdits> } | null = null;
  const save = () => {
    try {
      writeChat(store, messages);
    } catch (e) {
      console.warn(`[lynk] could not save the chat: ${(e as Error).message}`);
    }
  };

  // No reply runs in a fresh server: a plan the assistant left open (the process ended mid-reply) stopped.
  try {
    store.syncProgress();
    if (store.progress?.source === 'assistant') store.stopProgress();
  } catch { /* nothing to stop */ }

  /**
   * What the reply has changed so far, kept in the reply before each save while it runs: a process killed
   * before the reply's `done` (the running tool outlasted the close) leaves a reply that still has its undo.
   */
  const settle = (reply: StoredReply, edits: ReturnType<typeof watchEdits>) => {
    try {
      reply.revisionAfter = store.project.revision;
    } catch { return; /* the project was closed meanwhile: the last values stay */ }
    reply.changed = reply.revisionAfter !== reply.revisionBefore;
    if (edits.mixed()) reply.mixed = true;
  };

  const undoable = (m: StoredReply) => m.changed && !m.mixed && !m.undone && !m.pending && store.project.revision === m.revisionAfter;

  async function run(reply: StoredReply, text: string, lang: Lang | undefined, provider: Provider, signal: AbortSignal, edits: ReturnType<typeof watchEdits>) {
    try {
      const events = runReply({
        store, provider, text, signal, lang, replyId: reply.replyId, host: opts.host?.(), heartbeatMs: opts.heartbeatMs,
        history: history(messages.slice(0, -2)),
      });
      for await (const e of events) {
        if (e.type === 'text') reply.text = reply.text ? `${reply.text}\n\n${e.delta}` : e.delta;
        else if (e.type === 'tool' && e.status !== 'start') reply.tools.push({ name: e.name, status: e.status });
        else if (e.type === 'error') reply.error = e.code;
        else if (e.type === 'done') {
          reply.revisionAfter = e.revisionAfter;
          reply.changed = e.changed;
          if (e.stopped) reply.stopped = true;
          if (e.mixed) reply.mixed = true;
        }
        if (e.type === 'tool' && e.status !== 'start') {
          settle(reply, edits);
          save();
        }
        opts.broadcast(e);
      }
    } catch (e) {
      // the loop itself failed (not the provider): the reply ends as failed
      // the message can carry a provider's text, and so the key: the key and its shapes out first (a thrown null or undefined too)
      console.warn(`[lynk] the assistant's reply failed: ${redactFor(provider, String((e as Error)?.message ?? e), true)}`);
      reply.error ??= 'failed';
      // the loop never reached its own end, where it stops the plan
      try {
        if (store.progress?.source === 'assistant') store.stopProgress();
      } catch { /* the project was closed meanwhile: the next open stops it */ }
      reply.revisionAfter = store.project.revision;
      reply.changed = reply.revisionAfter !== reply.revisionBefore;
      opts.broadcast({ type: 'error', code: 'failed' });
      opts.broadcast({ type: 'done', replyId: reply.replyId, revisionBefore: reply.revisionBefore, revisionAfter: reply.revisionAfter, changed: reply.changed });
    } finally {
      edits.off();
      delete reply.pending;
      if (signal.aborted) reply.stopped = true;
      save();
    }
  }

  return {
    messages: () => messages.map((m) => (m.role === 'assistant' ? { ...m, undoable: undoable(m) } : m)),
    running: () => current !== null,

    send(text, lang) {
      if (current) return { error: 'busy' as const };
      const provider = opts.provider();
      const reply: StoredReply = {
        role: 'assistant', replyId: newId('r'), provider: provider.id, text: '', tools: [],
        revisionBefore: store.project.revision, revisionAfter: store.project.revision, changed: false, pending: true, at: Date.now(),
      };
      messages.push({ role: 'user', text, at: Date.now() }, reply);
      save();
      const abort = new AbortController();
      const edits = watchEdits(store);
      const done = run(reply, text, lang, provider, abort.signal, edits).finally(() => { current = null; });
      current = { abort, done, reply, edits };
      return { replyId: reply.replyId };
    },

    stop() {
      if (!current) return false;
      current.abort.abort();
      return true;
    },

    async undo(replyId) {
      const reply = messages.find((m): m is StoredReply => m.role === 'assistant' && m.replyId === replyId);
      if (!reply) return { ok: false, code: 'not-found' };
      if (!reply.changed || reply.pending) return { ok: false, code: 'unchanged' };
      if (reply.mixed || reply.undone) return { ok: false, code: 'changed-since' };
      // her action from the chat: 'studio', as the undo button in the top bar
      const r = await store.undoTo(reply.revisionBefore, 'studio', reply.revisionAfter);
      if (!r.ok) return r;
      reply.undone = true;
      save();
      return r;
    },

    async idle() {
      await current?.done;
    },

    close() {
      // not async: the stop and the save happen in this call, so the caller can close the project right after
      const running = current;
      if (!running) return Promise.resolve();
      running.abort.abort();
      // saved now, in case the running tool outlasts the wait: the next open finds it stopped, with
      // what it changed so far (and so its undo)
      running.reply.stopped = true;
      settle(running.reply, running.edits);
      try {
        if (store.progress?.source === 'assistant') store.stopProgress();
      } catch { /* the plan stays for the next open to stop */ }
      save();
      let timer: NodeJS.Timeout | undefined;
      return Promise.race([running.done, new Promise<void>((r) => { timer = setTimeout(r, CLOSE_WAIT_MS); })])
        .then(() => clearTimeout(timer));
    },
  };
}
