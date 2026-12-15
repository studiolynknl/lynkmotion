import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Settings {
  /** Project folders, most recent first. */
  recent: string[];
  /** Download and install new versions in the background (Instellingen › Automatisch bijwerken). */
  autoUpdate: boolean;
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
  return { recent, autoUpdate: raw.autoUpdate !== false };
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
