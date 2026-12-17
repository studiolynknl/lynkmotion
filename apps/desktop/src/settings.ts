import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isProviderId, PROVIDER_IDS, type ProviderId } from '@lynkmotion/cli/assistant/keys';

/**
 * The studio's own settings (Instellingen). In a browser they live in localStorage; in the app every
 * project opens on its own port, so they live here and the studio loads them on start.
 */
export interface StudioPrefs {
  lang?: 'nl' | 'en';
  motion?: 'system' | 'on' | 'off';
  safeZones?: boolean;
}

export interface Settings {
  /** Project folders, most recent first. */
  recent: string[];
  /** Download and install new versions in the background (Instellingen › Automatisch bijwerken). */
  autoUpdate: boolean;
  /** Draw the window without DirectComposition (Instellingen › Compatibele weergave, Windows; see display.ts). */
  compatibleDisplay: boolean;
  prefs: StudioPrefs;
  /** Settings › AI-assistent: the provider she chose. */
  assistant: { provider: ProviderId };
  /** The provider keys, each encrypted with safeStorage and stored as base64 (see keys.ts). Never the key itself. */
  keys: Partial<Record<ProviderId, string>>;
}

/** Only known keys with known values: from the page, or from a hand-edited file. */
export function cleanPrefs(v: unknown): StudioPrefs {
  if (!v || typeof v !== 'object') return {};
  const p = v as Record<string, unknown>;
  const out: StudioPrefs = {};
  if (p.lang === 'nl' || p.lang === 'en') out.lang = p.lang;
  if (p.motion === 'system' || p.motion === 'on' || p.motion === 'off') out.motion = p.motion;
  if (typeof p.safeZones === 'boolean') out.safeZones = p.safeZones;
  return out;
}

/** Only the known providers, each with what can be an encrypted key (base64). */
function cleanKeys(v: unknown): Partial<Record<ProviderId, string>> {
  const out: Partial<Record<ProviderId, string>> = {};
  if (!v || typeof v !== 'object') return out;
  for (const id of PROVIDER_IDS) {
    const b64 = (v as Record<string, unknown>)[id];
    if (typeof b64 === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(b64)) out[id] = b64;
  }
  return out;
}

const MAX_RECENT = 10;

function file(dataDir: string) {
  return join(dataDir, 'settings.json');
}

const isProject = (dir: string) => existsSync(join(dir, 'project.json'));

/** Settings from the app's data folder. Unreadable files and vanished projects are ignored. */
export function loadSettings(dataDir: string): Settings {
  let raw: Partial<Settings> = {};
  try {
    raw = JSON.parse(readFileSync(file(dataDir), 'utf8'));
  } catch {
    raw = {};
  }
  const recent = Array.isArray(raw.recent) ? raw.recent.filter((d): d is string => typeof d === 'string' && isProject(d)) : [];
  const provider = (raw.assistant as { provider?: unknown } | undefined)?.provider;
  return {
    recent,
    autoUpdate: raw.autoUpdate !== false,
    compatibleDisplay: raw.compatibleDisplay === true,
    prefs: cleanPrefs(raw.prefs),
    assistant: { provider: isProviderId(provider) ? provider : 'claude' },
    keys: cleanKeys(raw.keys),
  };
}

function save(dataDir: string, s: Settings): Settings {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file(dataDir), JSON.stringify(s, null, 2));
  return s;
}

export function addRecent(dataDir: string, projectDir: string): Settings {
  const s = loadSettings(dataDir);
  return save(dataDir, { ...s, recent: [projectDir, ...s.recent.filter((d) => d !== projectDir)].slice(0, MAX_RECENT) });
}

export function removeRecent(dataDir: string, projectDir: string): Settings {
  const s = loadSettings(dataDir);
  return save(dataDir, { ...s, recent: s.recent.filter((d) => d !== projectDir) });
}

export function setAutoUpdate(dataDir: string, on: boolean): Settings {
  return save(dataDir, { ...loadSettings(dataDir), autoUpdate: on });
}

export function setCompatibleDisplay(dataDir: string, on: boolean): Settings {
  return save(dataDir, { ...loadSettings(dataDir), compatibleDisplay: on });
}

/** Change some of the studio's settings; unknown keys and values are dropped. */
export function setStudioPrefs(dataDir: string, partial: unknown): Settings {
  const s = loadSettings(dataDir);
  return save(dataDir, { ...s, prefs: { ...s.prefs, ...cleanPrefs(partial) } });
}

export function setAssistantProvider(dataDir: string, provider: ProviderId): Settings {
  return save(dataDir, { ...loadSettings(dataDir), assistant: { provider } });
}

/** Store a provider's key, already encrypted (base64), or remove it with null. */
export function setEncryptedKey(dataDir: string, provider: ProviderId, encrypted: string | null): Settings {
  const s = loadSettings(dataDir);
  const keys = { ...s.keys };
  if (encrypted) keys[provider] = encrypted;
  else delete keys[provider];
  return save(dataDir, { ...s, keys });
}
