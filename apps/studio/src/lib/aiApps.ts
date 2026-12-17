import type { ActivityEntry, ActivityLabel, ChatMessage, ClientPresence } from './api.ts';
import type { ProviderId } from './assistant.ts';
import type { Strings } from '../strings/index.ts';

export type AiApp = ClientPresence['app'];

/** What the chat panel shows: the key and the connected AI apps decide (spec section 4). */
export type ChatMode = 'setup' | 'connected' | 'chat' | 'chat+connected';

export function chatMode(hasKey: boolean, apps: ClientPresence[]): ChatMode {
  const connected = apps.length > 0;
  if (hasKey) return connected ? 'chat+connected' : 'chat';
  return connected ? 'connected' : 'setup';
}

/** The tool rail's label: the key's provider, else the connected app, else "AI". */
export function railLabel(hasKey: boolean, provider: ProviderId, apps: ClientPresence[], s: Strings): string {
  if (hasKey) return s.settings.providers[provider].name;
  return apps[0]?.label || 'AI';
}

/**
 * Who did the work, for texts like "Claude is bezig": the first connected app for an MCP edit (the newest
 * one, as aiApps lists newest first), the provider for the in-app assistant, else the generic "de AI".
 */
export function actorName(source: string | undefined, apps: ClientPresence[], provider: ProviderId, s: Strings): string {
  if (source === 'assistant') return s.settings.providers[provider].name;
  if (source === 'mcp') return apps[0]?.label || s.chat.ai.generic;
  return s.chat.ai.generic;
}

/** One activity row: a call's start and end lines folded into one, the latest status winning. */
export interface ActivityRow { id: string; at: number; label: ActivityLabel; app: AiApp; name: string; status: ActivityEntry['status'] }

/** Rows in the order the calls started; a late `done` or `error` updates its row, it never adds one. */
export function activityRows(entries: ActivityEntry[]): ActivityRow[] {
  const rows = new Map<string, ActivityRow>();
  for (const e of entries) {
    const row = rows.get(e.id);
    if (!row) rows.set(e.id, { id: e.id, at: e.at, label: e.label, app: e.app, name: e.name, status: e.status });
    else {
      // a start line never overrides how the call ended (the two apps may append out of order)
      if (e.status !== 'start' || row.status === 'start') row.status = e.status;
      if (e.status !== 'start') row.label = e.label;
    }
  }
  return [...rows.values()].sort((a, b) => a.at - b.at);
}

export type TimelineItem = { kind: 'message'; message: ChatMessage; index: number } | { kind: 'activity'; row: ActivityRow };

/** Her conversation with the activity rows between the messages, by time. Equal times keep the message first. */
export function mergeTimeline(messages: ChatMessage[], rows: ActivityRow[]): TimelineItem[] {
  const out: TimelineItem[] = [];
  let r = 0;
  messages.forEach((message, index) => {
    // a reply has no time of its own while it runs: it follows the message before it
    while (r < rows.length && message.at > 0 && rows[r].at < message.at) out.push({ kind: 'activity', row: rows[r++] });
    out.push({ kind: 'message', message, index });
  });
  while (r < rows.length) out.push({ kind: 'activity', row: rows[r++] });
  return out;
}

/** The name the panel uses for an app: Claude and ChatGPT as they are, anything else as it called itself. */
export function appName(app: ClientPresence): string {
  return app.label || 'AI';
}

export function mss(seconds: number): string {
  const t = Math.max(0, Math.floor(seconds));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

/** The sentence for a row, with " (mislukt)" after a failed call. */
export function rowText(row: Pick<ActivityRow, 'label' | 'status'>, s: Strings): string {
  const r = s.chat.ai.rows;
  const { key, media, count, at } = row.label;
  const n = count ?? 0;
  const text = key === 'ops' ? r.ops(n) : key === 'import' ? r.import(n)
    : key === 'transcribe' ? (media ? r.transcribe(media) : r.other)
    : key === 'frame' ? r.frame(mss(at ?? 0))
    : key === 'cutout' ? (media ? r.cutout(media) : r.other)
    : key === 'look' ? r.look : key === 'sheet' ? r.sheet : key === 'export' ? r.export : key === 'create' ? r.create : r.other;
  return row.status === 'error' ? `${text}${s.chat.ai.failed}` : text;
}

/** Where "Open {naam}" goes until the desktop app can open the app itself; none for an app we cannot name. */
export function appUrl(app: AiApp): string | null {
  return app === 'claude' ? 'https://claude.ai' : app === 'chatgpt' ? 'https://chatgpt.com' : null;
}
