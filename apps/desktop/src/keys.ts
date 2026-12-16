/**
 * Settings › AI-assistent in the desktop app: main's side. Main owns the keys: each is encrypted with
 * Electron's safeStorage (the OS keychain) and stored as base64 in settings.json under `keys`; without
 * encryption a key is not saved at all. Main decrypts them only to send them to the studio server
 * process (`{ type: 'keys' }`), which makes the model calls.
 *
 * Main loads no provider SDK: a key is checked in a short-lived process of its own (key-check.ts),
 * which gets the key by message, never in its environment or arguments. No Electron import here, so
 * tests pass stand-ins for safeStorage and the fork.
 */
import {
  cleanKey, isProviderId, keyHint, PROVIDER_NAMES,
  type AssistantInfo, type KeyStatus, type ProviderId,
} from '@lynkmotion/cli/assistant/keys';
import { en } from '../../studio/src/strings/en.ts';
import { nl } from '../../studio/src/strings/nl.ts';
import type { Fork, ToServer } from './server-host.ts';
import { loadSettings, setAssistantProvider, setEncryptedKey } from './settings.ts';

/** The part of Electron's safeStorage main uses. */
export interface SafeStorage {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type KeysMessage = Extract<ToServer, { type: 'keys' }>;

/** What a Settings call answers: the provider's state, or why nothing changed (in her language). */
export type AssistantAnswer = ({ ok: true } & AssistantInfo) | { ok: false; error: string };

export interface AssistantSettingsOptions {
  /** The app's data folder, which holds settings.json. */
  dataDir: string;
  safe: SafeStorage;
  /** Check a key with its provider (see checkKey). */
  check(provider: ProviderId, key: string): Promise<KeyStatus>;
  /** To the open project's server process, if there is one. */
  send(message: KeysMessage): void;
  lang(): 'nl' | 'en';
  /** Told every key main decrypts, so the log can leave it out. */
  secret?(key: string): void;
}

export function assistantSettings(o: AssistantSettingsOptions) {
  /** What each stored key's check said, by provider and its encrypted form (so no plain key is kept). */
  const known = new Map<string, KeyStatus>();

  /** The provider's key, decrypted; undefined without one, or when this computer cannot decrypt it. */
  const keyOf = (id: ProviderId, encrypted = loadSettings(o.dataDir).keys[id]): string | undefined => {
    if (!encrypted || !o.safe.isEncryptionAvailable()) return undefined;
    try {
      const key = o.safe.decryptString(Buffer.from(encrypted, 'base64'));
      if (key) o.secret?.(key);
      return key || undefined;
    } catch {
      return undefined;
    }
  };

  const info = async (id: ProviderId): Promise<AssistantInfo> => {
    const encrypted = loadSettings(o.dataDir).keys[id];
    const key = keyOf(id, encrypted);
    let status: KeyStatus = 'missing';
    if (key && encrypted) {
      const cached = known.get(`${id}\n${encrypted}`);
      status = cached ?? await o.check(id, key);
      // a network failure or a rate limit says nothing lasting about the key: asked again next time
      if (!cached && status !== 'offline' && status !== 'rate-limited') known.set(`${id}\n${encrypted}`, status);
    }
    return { provider: id, name: PROVIDER_NAMES[id], status, keyHint: keyHint(key) };
  };

  const keysMessage = (): KeysMessage => {
    const s = loadSettings(o.dataDir);
    const keys: Partial<Record<ProviderId, string>> = {};
    for (const id of Object.keys(s.keys) as ProviderId[]) {
      const key = keyOf(id, s.keys[id]);
      if (key) keys[id] = key;
    }
    return { type: 'keys', keys, provider: s.assistant.provider };
  };

  /** Settings' copy in her language. */
  const copy = () => {
    const lang = o.lang();
    const t = lang === 'en' ? en : nl;
    return { notAKey: t.settings.notAKey, keyNotEncrypted: t.settings.keyNotEncrypted };
  };

  return {
    /** The chosen provider, its key's status and hint: `lynk:assistant-get`. */
    get: () => info(loadSettings(o.dataDir).assistant.provider),

    /** Save (or with '' remove) a provider's key and check it: `lynk:assistant-set-key`. */
    async setKey(provider: unknown, raw: unknown): Promise<AssistantAnswer> {
      if (!isProviderId(provider)) return { ok: false, error: 'Unknown provider.' };
      const key = cleanKey(raw);
      if (key === undefined) return { ok: false, error: copy().notAKey };
      if (key && !o.safe.isEncryptionAvailable()) return { ok: false, error: copy().keyNotEncrypted };
      if (key) o.secret?.(key);
      setEncryptedKey(o.dataDir, provider, key ? o.safe.encryptString(key).toString('base64') : null);
      o.send(keysMessage());
      return { ok: true, ...(await info(provider)) };
    },

    /** Choose Claude or ChatGPT: `lynk:assistant-set-provider`. */
    async setProvider(provider: unknown): Promise<AssistantAnswer> {
      if (!isProviderId(provider)) return { ok: false, error: 'Unknown provider.' };
      setAssistantProvider(o.dataDir, provider);
      o.send(keysMessage());
      return { ok: true, ...(await info(provider)) };
    },

    /** The keys and provider for a server process that has just started. */
    keysMessage,
  };
}

/** How long a check may take before it counts as offline. */
export const CHECK_TIMEOUT_MS = 30_000;

/**
 * Check a key with its provider in a process of its own (key-check.ts), so main loads no provider
 * SDK. The key goes by message. Resolves with the status; `offline` when the process does not answer.
 */
export function checkKey(o: { fork: Fork; entry: string; env: Record<string, string>; provider: ProviderId; key: string; baseURL?: string; timeoutMs?: number }): Promise<KeyStatus> {
  return new Promise<KeyStatus>((resolve) => {
    let done = false;
    const child = o.fork(o.entry, [], { env: o.env, stdio: 'pipe', serviceName: 'Lynk Motion key check' });
    // its output is not read: nothing it could say belongs in a log
    for (const s of [child.stdout, child.stderr]) s?.resume();
    const finish = (status: KeyStatus) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // already gone
      }
      resolve(status);
    };
    const timer = setTimeout(() => finish('offline'), o.timeoutMs ?? CHECK_TIMEOUT_MS);
    child.on('message', (m: { type?: string; status?: KeyStatus }) => {
      if (m?.type === 'checked' && typeof m.status === 'string') finish(m.status);
    });
    child.on('exit', () => finish('offline'));
    child.postMessage({ type: 'check', provider: o.provider, key: o.key, ...(o.baseURL ? { baseURL: o.baseURL } : {}) });
  });
}
