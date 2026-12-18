import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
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
  /** The new version the unsigned Mac build announced last: announced once per version (see updates.ts). */
  announced?: string;
  /** The version for which she said no to moving the app to Applications (macOS): not asked again for it. */
  moveDeclined?: string;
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

/** Where problems with settings.json go (main.log); main sets it at start. */
let problemLog: ((line: string) => void) | undefined;
export function setSettingsLog(fn: ((line: string) => void) | undefined): void {
  problemLog = fn;
}

/** settings.json as stored: `{}` when it is missing, 'broken' when it is not a JSON object, 'unreadable' when it cannot be read now. */
function readRaw(dataDir: string): Record<string, unknown> | 'broken' | 'unreadable' {
  let text: string;
  try {
    text = readFileSync(file(dataDir), 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? {} : 'unreadable';
  }
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : 'broken';
  } catch {
    return 'broken';
  }
}

function parse(raw: Record<string, unknown>): Settings {
  const provider = (raw.assistant as { provider?: unknown } | undefined)?.provider;
  return {
    // as stored: a project on a drive that is not plugged in now stays on the list (existingProjects filters for display)
    recent: Array.isArray(raw.recent) ? raw.recent.filter((d): d is string => typeof d === 'string') : [],
    autoUpdate: raw.autoUpdate !== false,
    compatibleDisplay: raw.compatibleDisplay === true,
    prefs: cleanPrefs(raw.prefs),
    assistant: { provider: isProviderId(provider) ? provider : 'claude' },
    keys: cleanKeys(raw.keys),
    ...(typeof raw.announced === 'string' ? { announced: raw.announced } : {}),
    ...(typeof raw.moveDeclined === 'string' ? { moveDeclined: raw.moveDeclined } : {}),
  };
}

/** Settings from the app's data folder. An unreadable file reads as the defaults (and is kept aside on the next save). */
export function loadSettings(dataDir: string): Settings {
  const raw = readRaw(dataDir);
  return parse(typeof raw === 'string' ? {} : raw);
}

/** The recent projects whose folder still holds a project.json, in order. Checked asynchronously, so a dead network drive never holds up main. */
export async function existingProjects(dirs: string[]): Promise<string[]> {
  const found = await Promise.all(dirs.map((d) => stat(join(d, 'project.json')).then(() => true, () => false)));
  return dirs.filter((_, i) => found[i]);
}

/**
 * Change settings.json: `fn` changes only its own fields of the stored object, so everything else
 * stays as it was, including fields a newer version wrote. The file is written next to it and renamed
 * over it, so a crash mid-write never leaves half a file. A file that is not JSON is kept as
 * settings.json.bak (and logged) before the new one replaces it; one that cannot be read now (locked,
 * no access) is not saved over at all.
 */
function change(dataDir: string, fn: (raw: Record<string, unknown>) => void): Settings {
  mkdirSync(dataDir, { recursive: true });
  let raw = readRaw(dataDir);
  if (raw === 'unreadable') throw new Error(`${file(dataDir)} cannot be read, so it is not saved over.`);
  if (raw === 'broken') {
    renameSync(file(dataDir), `${file(dataDir)}.bak`);
    problemLog?.(`settings.json could not be read; kept as ${file(dataDir)}.bak and started from the defaults`);
    raw = {};
  }
  fn(raw);
  const tmp = `${file(dataDir)}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(raw, null, 2));
    renameSync(tmp, file(dataDir));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return parse(raw);
}

export function addRecent(dataDir: string, projectDir: string): Settings {
  return change(dataDir, (raw) => { raw.recent = [projectDir, ...parse(raw).recent.filter((d) => d !== projectDir)].slice(0, MAX_RECENT); });
}

export function removeRecent(dataDir: string, projectDir: string): Settings {
  return change(dataDir, (raw) => { raw.recent = parse(raw).recent.filter((d) => d !== projectDir); });
}

export function setAutoUpdate(dataDir: string, on: boolean): Settings {
  return change(dataDir, (raw) => { raw.autoUpdate = on; });
}

export function setCompatibleDisplay(dataDir: string, on: boolean): Settings {
  return change(dataDir, (raw) => { raw.compatibleDisplay = on; });
}

/** Change some of the studio's settings; unknown keys and values are dropped. */
export function setStudioPrefs(dataDir: string, partial: unknown): Settings {
  return change(dataDir, (raw) => { raw.prefs = { ...cleanPrefs(raw.prefs), ...cleanPrefs(partial) }; });
}

export function setAnnounced(dataDir: string, version: string): Settings {
  return change(dataDir, (raw) => { raw.announced = version; });
}

export function setMoveDeclined(dataDir: string, version: string): Settings {
  return change(dataDir, (raw) => { raw.moveDeclined = version; });
}

export function setAssistantProvider(dataDir: string, provider: ProviderId): Settings {
  return change(dataDir, (raw) => { raw.assistant = { provider }; });
}

/** Store a provider's key, already encrypted (base64), or remove it with null. */
export function setEncryptedKey(dataDir: string, provider: ProviderId, encrypted: string | null): Settings {
  return change(dataDir, (raw) => {
    const keys = cleanKeys(raw.keys);
    if (encrypted) keys[provider] = encrypted;
    else delete keys[provider];
    raw.keys = keys;
  });
}
