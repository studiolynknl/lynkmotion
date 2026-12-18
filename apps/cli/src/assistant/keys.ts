/**
 * The assistant's providers by name, the status of a key, and where the key lives.
 *
 * A key reaches the provider and nothing else: never the page, a log, project.json or the chat file,
 * and never an error message (a provider's own message can repeat the key). Only `keyHint` (the start
 * and the last four characters) is shown.
 * - In the browser (`lynk studio`) the studio server keeps it in `keys.json` in the user config folder,
 *   readable only by her (mode 0600). ANTHROPIC_API_KEY and OPENAI_API_KEY win when they are set.
 * - In the desktop app main keeps it encrypted (Electron safeStorage) and sends it to the server
 *   process, which holds it in memory only.
 *
 * No provider SDK is imported here: the desktop app's main process uses this file.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { userConfigDir } from '../current.ts';

export type ProviderId = 'claude' | 'chatgpt';
export const PROVIDER_IDS: readonly ProviderId[] = ['claude', 'chatgpt'];
/** The name she sees, also as the speaker in the chat. */
export const PROVIDER_NAMES: Record<ProviderId, string> = { claude: 'Claude', chatgpt: 'ChatGPT' };

export const isProviderId = (v: unknown): v is ProviderId => v === 'claude' || v === 'chatgpt';

/**
 * How a key does. The studio keeps the same list (apps/studio/src/lib/assistant.ts); a test holds them in step.
 * `locked`: the desktop app has a key stored but the keychain will not decrypt it (access denied); no request is made with it.
 */
export const KEY_STATUSES = ['ok', 'missing', 'locked', 'invalid', 'no-credit', 'rate-limited', 'overloaded', 'offline', 'blocked'] as const;
export type KeyStatus = typeof KEY_STATUSES[number];

/**
 * A status that says nothing lasting about the key: no connection, a rate limit, or the provider
 * overloaded (a 529 or a 5xx), or the provider refusing this request (a 403: a VPN, a region). It is
 * never kept, so it never replaces a status kept before; the next look asks the provider again.
 */
export const passing = (status: KeyStatus) => status === 'offline' || status === 'rate-limited' || status === 'overloaded' || status === 'blocked';

/**
 * Why a request to the provider failed. `failed`: the provider refused the request for another reason
 * (a request it cannot take), which no new key fixes.
 */
export type ProviderErrorCode = Exclude<KeyStatus, 'ok' | 'locked'> | 'failed';

/** What the page may show of a `failed` request: already redacted (see redact.ts), at most 300 characters of message. */
export interface ErrorDetails { status?: number; type?: string; message: string }

/**
 * A failed provider request, by its code. Its own `message` is fixed text, never the provider's; only
 * `details`, redacted and only for `failed`, carries something of it.
 */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly details?: ErrorDetails;
  constructor(code: ProviderErrorCode, details?: ErrorDetails) {
    super(`The assistant's request failed: ${code}.`);
    this.name = 'ProviderError';
    this.code = code;
    if (code === 'failed' && details) this.details = details;
  }
}

/** What the studio shows of the assistant: the chosen provider and how its key does. */
export interface AssistantInfo {
  provider: ProviderId;
  name: string;
  status: KeyStatus;
  /** The key masked as `sk-ant-…3f9a`, or null without a key. */
  keyHint: string | null;
}

/** The start of a key (sk-ant-, sk-proj-, …) and its last four characters. */
export function keyHint(key: string | null | undefined): string | null {
  if (!key) return null;
  const prefix = /^sk-(?:[a-z]+-)?/.exec(key)?.[0] ?? '';
  return key.length >= prefix.length + 12 ? `${prefix}…${key.slice(-4)}` : `${prefix}…`;
}

/** A key as typed: trimmed, at most 512 characters and no spaces inside; null for none; undefined when it cannot be a key. */
export function cleanKey(raw: unknown): string | null | undefined {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim();
  if (!key) return null;
  return key.length <= 512 && !/\s/.test(key) ? key : undefined;
}

/** The keys and the chosen provider, as the studio server reads them. */
export interface KeyStore {
  /** Whether the studio server may change them (the browser); in the app, main owns them. */
  readonly editable: boolean;
  provider(): ProviderId;
  key(id: ProviderId): string | undefined;
  setKey(id: ProviderId, key: string | null): void;
  setProvider(id: ProviderId): void;
}

interface KeysFile { provider?: ProviderId; claude?: string; chatgpt?: string }

const ENV: Record<ProviderId, string> = { claude: 'ANTHROPIC_API_KEY', chatgpt: 'OPENAI_API_KEY' };

/** Browser mode: `keys.json` in `dir` (the user config folder), mode 0600; the environment wins. */
export function fileKeyStore(dir = userConfigDir(), env: NodeJS.ProcessEnv = process.env): KeyStore {
  const file = join(dir, 'keys.json');
  const read = (): KeysFile => {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const out: KeysFile = {};
      if (isProviderId(v.provider)) out.provider = v.provider;
      for (const id of PROVIDER_IDS) if (typeof v[id] === 'string' && v[id]) out[id] = v[id] as string;
      return out;
    } catch {
      return {};
    }
  };
  const write = (next: KeysFile) => {
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    // created readable by her only; the mode stays with the file through the rename
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  };
  return {
    editable: true,
    provider: () => read().provider ?? 'claude',
    key: (id) => env[ENV[id]] || read()[id],
    setKey(id, key) {
      const cur = read();
      if (key) cur[id] = key;
      else delete cur[id];
      write(cur);
    },
    setProvider(id) {
      write({ ...read(), provider: id });
    },
  };
}

/** Desktop mode: the keys main sent, in this process's memory only. */
export function memoryKeyStore(): KeyStore & { load(keys: Partial<Record<ProviderId, string>>, provider?: ProviderId): void } {
  let keys: Partial<Record<ProviderId, string>> = {};
  let chosen: ProviderId = 'claude';
  return {
    editable: false,
    provider: () => chosen,
    key: (id) => keys[id],
    setKey() {
      throw new Error('In the app the key is set in Settings.');
    },
    setProvider() {
      throw new Error('In the app the provider is chosen in Settings.');
    },
    load(next, provider) {
      keys = {};
      for (const id of PROVIDER_IDS) if (typeof next[id] === 'string' && next[id]) keys[id] = next[id];
      if (provider) chosen = provider;
    },
  };
}
