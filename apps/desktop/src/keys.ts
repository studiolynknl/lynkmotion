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
  cleanKey, isProviderId, keyHint, passing, PROVIDER_NAMES,
  type AssistantInfo, type KeyStatus, type ProviderId,
} from '@lynkmotion/cli/assistant/keys';
import { en } from '../../studio/src/strings/en.ts';
import { nl } from '../../studio/src/strings/nl.ts';
import type { Fork, ToServer } from './server-host.ts';
import { loadSettings, setAssistantProvider, setEncryptedKey } from './settings.ts';
import { ownPage } from './window.ts';

/** The part of Electron's safeStorage main uses. */
export interface SafeStorage {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type KeysMessage = Extract<ToServer, { type: 'keys' }>;

/** Why a Settings call changed nothing; the studio shows its own sentence for each (strings `settings.errors`). */
export type AssistantErrorCode = 'BAD_PROVIDER' | 'BAD_KEY' | 'NOT_ENCRYPTED' | 'KEY_NOT_SAVED' | 'PROVIDER_NOT_SAVED' | 'NOT_ALLOWED';

/**
 * What a Settings call answers: the provider's state, or why nothing changed. The page goes by `code`;
 * `error` is the same reason as a sentence in her language, never an error's own message.
 */
export type AssistantAnswer = ({ ok: true } & AssistantInfo) | { ok: false; code: AssistantErrorCode; error: string };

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
  /** main.log: why a key or a choice could not be saved (she gets a sentence, never the error). */
  log?(line: string): void;
}

/**
 * Whether a page may use the assistant's IPC: the studio of the open project, or the welcome screen
 * itself (its exact file: URL). Not any other file: page, such as an HTML file dropped on the window.
 */
export function mayUseAssistant(url: string, o: { welcome: string; studio?: string }): boolean {
  return ownPage(url, o);
}

export function assistantSettings(o: AssistantSettingsOptions) {
  /**
   * What each stored key's check said, by provider and its encrypted form (so no plain key is kept).
   * Forgotten when she saves a key or chooses a provider. A refusal (no credit, a bad key) is asked again
   * on a fresh look (Beginnen, opening Settings), as she may have fixed it at the provider.
   */
  const known = new Map<string, KeyStatus>();
  /** The stored keys (by provider and encrypted form) whose failure to unlock main.log has already been told. */
  const lockedLogged = new Set<string>();

  /**
   * The provider's key, decrypted; undefined without one; 'locked' when one is stored but this computer
   * will not decrypt it (keychain access denied, or no keychain). The stored key stays: allowing access
   * later brings it back. The decrypt error is not logged, as it could carry what it was given.
   */
  const unlock = (id: ProviderId, encrypted = loadSettings(o.dataDir).keys[id]): string | 'locked' | undefined => {
    if (!encrypted) return undefined;
    try {
      if (!o.safe.isEncryptionAvailable()) throw new Error('no keychain');
      const key = o.safe.decryptString(Buffer.from(encrypted, 'base64'));
      lockedLogged.delete(`${id}\n${encrypted}`);
      if (!key) return undefined;
      o.secret?.(key);
      return key;
    } catch {
      // once per stored key: it is looked at on every Settings visit and project start
      if (!lockedLogged.has(`${id}\n${encrypted}`)) {
        lockedLogged.add(`${id}\n${encrypted}`);
        o.log?.(`assistant: the stored ${PROVIDER_NAMES[id]} key could not be unlocked (keychain access denied or unavailable)`);
      }
      return 'locked';
    }
  };
  const keyOf = (id: ProviderId, encrypted?: string): string | undefined => {
    const key = unlock(id, encrypted);
    return key === 'locked' ? undefined : key;
  };

  const info = async (id: ProviderId, fresh = false): Promise<AssistantInfo> => {
    const encrypted = loadSettings(o.dataDir).keys[id];
    const unlocked = unlock(id, encrypted);
    const key = unlocked === 'locked' ? undefined : unlocked;
    let status: KeyStatus = unlocked === 'locked' ? 'locked' : 'missing';
    if (key && encrypted) {
      const found = known.get(`${id}\n${encrypted}`);
      const cached = fresh && found !== 'ok' ? undefined : found;
      status = cached ?? await o.check(id, key);
      // a network failure, a rate limit or an overload says nothing lasting about the key: asked again next time
      if (!cached && !passing(status)) known.set(`${id}\n${encrypted}`, status);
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

  /** A refusal: its code, and Settings' sentence for it in her language. */
  const refuse = (code: AssistantErrorCode): AssistantAnswer => {
    const t = o.lang() === 'en' ? en : nl;
    return { ok: false, code, error: t.settings.errors[code] };
  };

  /** Run a change; if it fails, the reason goes to the log and she gets `code` (and its sentence). */
  const saving = async (what: string, code: 'KEY_NOT_SAVED' | 'PROVIDER_NOT_SAVED', fn: () => Promise<AssistantAnswer>): Promise<AssistantAnswer> => {
    try {
      return await fn();
    } catch (err) {
      o.log?.(`assistant: ${what} could not be saved: ${(err as Error).message}`);
      return refuse(code);
    }
  };

  return {
    /** The chosen provider, its key's status and hint: `lynk:assistant-get`. `fresh`: a refusal is checked again. */
    get: (fresh = false) => info(loadSettings(o.dataDir).assistant.provider, fresh),

    /** Save (or with '' remove) a provider's key and check it: `lynk:assistant-set-key`. */
    async setKey(provider: unknown, raw: unknown): Promise<AssistantAnswer> {
      if (!isProviderId(provider)) return refuse('BAD_PROVIDER');
      const key = cleanKey(raw);
      if (key === undefined) return refuse('BAD_KEY');
      if (key && !o.safe.isEncryptionAvailable()) return refuse('NOT_ENCRYPTED');
      if (key) o.secret?.(key);
      return saving('the key', 'KEY_NOT_SAVED', async () => {
        setEncryptedKey(o.dataDir, provider, key ? o.safe.encryptString(key).toString('base64') : null);
        // a change: every key is checked again from here on
        known.clear();
        o.send(keysMessage());
        return { ok: true, ...(await info(provider)) };
      });
    },

    /** Choose Claude or ChatGPT: `lynk:assistant-set-provider`. */
    async setProvider(provider: unknown): Promise<AssistantAnswer> {
      if (!isProviderId(provider)) return refuse('BAD_PROVIDER');
      return saving('the provider', 'PROVIDER_NOT_SAVED', async () => {
        setAssistantProvider(o.dataDir, provider);
        known.clear();
        o.send(keysMessage());
        return { ok: true, ...(await info(provider)) };
      });
    },

    /** The answer to a page that may not use these calls (see mayUseAssistant). */
    notAllowed: (): AssistantAnswer => refuse('NOT_ALLOWED'),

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
