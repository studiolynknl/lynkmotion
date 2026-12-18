/**
 * Settings › AI-assistent: the chosen provider and how its key does. In the desktop app main keeps the
 * keys (safeStorage) and answers over the bridge; in a plain browser the studio server keeps them
 * (`/api/assistant/*`). Either way the page sends a typed key once and gets back only its hint
 * (`sk-ant-…3f9a`) and status, never the key.
 *
 * A refusal is passed on by its code only, and the studio says it in her language (strings
 * `settings.errors`): an English `message` from the server, or main's sentence, is never shown.
 */

export type ProviderId = 'claude' | 'chatgpt';
/** `locked`: the app has a key stored but the keychain will not unlock it. */
export type KeyStatus = 'ok' | 'missing' | 'locked' | 'invalid' | 'no-credit' | 'rate-limited' | 'overloaded' | 'offline' | 'blocked';

export interface AssistantView {
  provider: ProviderId;
  name: string;
  status: KeyStatus;
  /** The key masked as the backend gives it, or null without a key. */
  keyHint: string | null;
}

/** Why nothing changed. FAILED: anything else (a code the studio does not know, a lost connection). */
export type AssistantError = 'BAD_PROVIDER' | 'BAD_KEY' | 'NOT_ENCRYPTED' | 'KEY_NOT_SAVED' | 'PROVIDER_NOT_SAVED' | 'NOT_ALLOWED' | 'FAILED';

export type AssistantResult = { ok: true; info: AssistantView } | { ok: false; code: AssistantError };

/** Where each provider hands out keys: "Waar vind ik mijn sleutel?". Main opens only these two. */
export const KEY_PAGES: Record<ProviderId, string> = {
  claude: 'https://console.anthropic.com/settings/keys',
  chatgpt: 'https://platform.openai.com/api-keys',
};

export const PROVIDERS: readonly ProviderId[] = ['claude', 'chatgpt'];

/**
 * The backend's hint (`sk-ant-…3f9a`) split for showing as R3-01 draws it, `sk-ant-` dots `3f9a`: its
 * start and its last four, nothing more (the hint is all the page ever has). Null for any other shape.
 */
export function hintParts(hint: string): { start: string; end: string } | null {
  const at = hint.indexOf('…');
  if (at < 0 || hint.indexOf('…', at + 1) >= 0) return null;
  return { start: hint.slice(0, at), end: hint.slice(at + 1) };
}

/** The statuses the backends answer with; the CLI keeps the same list (KEY_STATUSES in apps/cli/src/assistant/keys.ts), a test holds them in step. */
export const KEY_STATUSES: readonly KeyStatus[] = ['ok', 'missing', 'locked', 'invalid', 'no-credit', 'rate-limited', 'overloaded', 'offline', 'blocked'];
/**
 * What Beginnen does with a key that does not work now. A key she has to change or unlock (none, refused, no
 * credit on it, locked in the keychain) opens Settings, saying why. No connection, a rate limit, an overloaded provider or a
 * request the provider blocks (a VPN, a region) say nothing about her key: their sentence goes under the composer, and Settings stays closed.
 */
export function startProblem(status: KeyStatus): { settings: 'needKey' | 'keyProblem' } | { say: 'rate-limited' | 'overloaded' | 'offline' | 'blocked' } | null {
  switch (status) {
    case 'ok': return null;
    case 'missing': return { settings: 'needKey' };
    case 'locked':
    case 'invalid':
    case 'no-credit': return { settings: 'keyProblem' };
    default: return { say: status };
  }
}

const CODES: readonly AssistantError[] = ['BAD_PROVIDER', 'BAD_KEY', 'NOT_ENCRYPTED', 'KEY_NOT_SAVED', 'PROVIDER_NOT_SAVED', 'NOT_ALLOWED'];

interface AssistantBridge {
  get(o?: { fresh?: boolean }): Promise<unknown>;
  setKey(provider: string, key: string): Promise<unknown>;
  setProvider(provider: string): Promise<unknown>;
}

function bridge(): AssistantBridge | null {
  const b = (globalThis as unknown as { lynkDesktop?: { assistant?: AssistantBridge } }).lynkDesktop?.assistant;
  return b && typeof b.get === 'function' ? b : null;
}

function view(x: unknown): AssistantView | null {
  if (!x || typeof x !== 'object') return null;
  const v = x as Record<string, unknown>;
  if ((v.provider !== 'claude' && v.provider !== 'chatgpt') || !KEY_STATUSES.includes(v.status as KeyStatus)) return null;
  if (v.keyHint !== null && typeof v.keyHint !== 'string') return null;
  return { provider: v.provider, name: typeof v.name === 'string' ? v.name : '', status: v.status as KeyStatus, keyHint: v.keyHint };
}

/** The code of a refusal; `IN_APP` (the server's "set it up in the app") means this window may not. */
function code(c: unknown): AssistantError {
  if (c === 'IN_APP') return 'NOT_ALLOWED';
  return CODES.includes(c as AssistantError) ? (c as AssistantError) : 'FAILED';
}

/** An answer from either side: the info (with or without `ok: true`), or a refusal by its code. */
function result(x: unknown): AssistantResult {
  if (x === null) return { ok: false, code: 'NOT_ALLOWED' };
  const r = x as { ok?: unknown; code?: unknown; error?: { code?: unknown } | unknown };
  if (r && typeof r === 'object' && r.ok === false) {
    // main answers `{ ok: false, code }`; the studio server `{ ok: false, error: { code, message } }`
    const c = r.code ?? (r.error && typeof r.error === 'object' ? (r.error as { code?: unknown }).code : undefined);
    return { ok: false, code: code(c) };
  }
  const info = view(x);
  return info ? { ok: true, info } : { ok: false, code: 'FAILED' };
}

async function viaServer(path: string, body?: Record<string, string>): Promise<AssistantResult> {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  let json: unknown;
  try {
    json = await r.json();
  } catch {
    return { ok: false, code: 'FAILED' };
  }
  return result(json);
}

/** Never throws: anything that goes wrong is a refusal she gets a sentence for. */
async function safely(fn: () => Promise<AssistantResult>): Promise<AssistantResult> {
  try {
    return await fn();
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

export const assistant = {
  /**
   * The chosen provider, its key's status and hint. `fresh` (Beginnen, opening Settings): a key that was
   * refused before is checked again, as she may have fixed it at the provider since.
   */
  get: (o: { fresh?: boolean } = {}) => safely(async () => {
    const b = bridge();
    return b ? result(await b.get({ fresh: o.fresh === true })) : viaServer(o.fresh ? '/api/assistant?fresh=1' : '/api/assistant');
  }),
  /** Save a provider's key and check it. The key is sent once and kept nowhere here. */
  setKey: (provider: ProviderId, key: string) => safely(async () => {
    const b = bridge();
    return b ? result(await b.setKey(provider, key)) : viaServer('/api/assistant/key', { provider, key });
  }),
  /** Choose Claude or ChatGPT, for every project. */
  setProvider: (provider: ProviderId) => safely(async () => {
    const b = bridge();
    return b ? result(await b.setProvider(provider)) : viaServer('/api/assistant/provider', { provider });
  }),
};
