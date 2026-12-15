/**
 * What the welcome screen (screen 01) shows: its language and copy, and one card per recent project.
 * The copy lives in the studio's string tables (section `start`), so Dutch and English stay in one place.
 * No Electron import, so tests can run it without starting Electron; main.ts turns the first frame into
 * an image.
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { en } from '../../studio/src/strings/en.ts';
import { nl } from '../../studio/src/strings/nl.ts';
import { insideFolder } from './agent.ts';

export type WelcomeLang = 'nl' | 'en';

/** The studio speaks Dutch unless told otherwise; the welcome screen only switches for an English system. */
export function welcomeLang(locale: string): WelcomeLang {
  return /^en\b/i.test(locale) ? 'en' : 'nl';
}

export function startStrings(lang: WelcomeLang) {
  return (lang === 'en' ? en : nl).start;
}

/** The page's own copy: plain strings, since they travel over IPC. Texts per project come with the cards. */
export function welcomeStrings(lang: WelcomeLang) {
  const t = lang === 'en' ? en : nl;
  const { title, subtitle, open, new: create, empty } = t.start;
  return { appName: t.appName, title, subtitle, open, new: create, empty, help: t.common.help };
}

/** The cached filmstrip a card's first frame is cut from: one tile of it, in pixels. */
export interface FirstFrame { file: string; x: number; width: number; height: number }

export interface RecentCard {
  dir: string;
  name: string;
  /** Ratio and length, "9:16 · 0:38"; just the ratio while the timeline is empty. */
  meta: string;
  /** When project.json last changed: "Vandaag", "Gisteren" or a date. */
  when: string;
  /** Label of the button that takes the project off the list. */
  forget: string;
  thumb: FirstFrame | null;
}

interface ProjectFile {
  name?: unknown;
  settings?: { width?: unknown; height?: unknown };
  tracks?: { clips?: { type?: unknown; mediaId?: unknown; start?: unknown; duration?: unknown; in?: unknown }[] }[];
}

function readProject(dir: string): ProjectFile {
  try {
    const p = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')) as unknown;
    return p && typeof p === 'object' ? (p as ProjectFile) : {};
  } catch {
    return {};
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function nameOf(dir: string, p: ProjectFile): string {
  return typeof p.name === 'string' && p.name.trim() ? p.name : basename(dir);
}

export function projectName(dir: string): string {
  return nameOf(dir, readProject(dir));
}

/** Every clip that is an object: a hand-edited file may hold null or other junk in its lists. */
function clips(p: ProjectFile) {
  return (Array.isArray(p.tracks) ? p.tracks : [])
    .flatMap((t) => (Array.isArray(t?.clips) ? t.clips : []))
    .filter((c): c is NonNullable<typeof c> => !!c && typeof c === 'object');
}

function ratio(w: number, h: number): string {
  const g = (a: number, b: number): number => (b ? g(b, a % b) : a);
  const d = g(w, h);
  return `${w / d}:${h / d}`;
}

/** 38 → "0:38", 72 → "1:12". */
function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function metaOf(p: ProjectFile): string {
  const w = num(p.settings?.width);
  const h = num(p.settings?.height);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return '';
  const length = Math.max(0, ...clips(p).map((c) => num(c.start) + num(c.duration)));
  return length > 0 ? `${ratio(w, h)} · ${clock(length)}` : ratio(w, h);
}

/** "Vandaag", "Gisteren", "10 dec." or, for another year, "2 jun. 2025". */
export function formatWhen(ms: number, lang: WelcomeLang, now = Date.now()): string {
  const day = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  const days = Math.round((day(now) - day(ms)) / 86_400_000);
  const t = startStrings(lang);
  if (days === 0) return t.today;
  if (days === 1) return t.yesterday;
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(lang, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }).format(ms);
}

/** The first frame of the earliest video clip, cut from its cached filmstrip; null without one. */
function firstFrame(dir: string, p: ProjectFile): FirstFrame | null {
  const first = clips(p)
    .filter((c) => c?.type === 'video' && typeof c.mediaId === 'string')
    .sort((a, b) => num(a.start) - num(b.start))[0];
  if (!first) return null;
  const file = join(dir, '.cache', 'filmstrips', `${first.mediaId as string}.jpg`);
  const metaFile = join(dir, '.cache', 'filmstrips', `${first.mediaId as string}.json`);
  // a hand-edited media id must not lead outside the project
  if (!insideFolder(dir, file) || !insideFolder(dir, metaFile)) return null;
  try {
    statSync(file);
    const m = JSON.parse(readFileSync(metaFile, 'utf8')) as { interval?: unknown; count?: unknown; tileWidth?: unknown; tileHeight?: unknown };
    const width = num(m.tileWidth);
    const height = num(m.tileHeight);
    const interval = num(m.interval);
    if (width <= 0 || height <= 0) return null;
    const tile = interval > 0 ? Math.min(Math.max(0, num(m.count) - 1), Math.floor(num(first.in) / interval)) : 0;
    return { file, x: tile * width, width, height };
  } catch {
    return null;
  }
}

export function recentCard(dir: string, lang: WelcomeLang, now = Date.now()): RecentCard {
  const p = readProject(dir);
  const name = nameOf(dir, p);
  let when = '';
  try {
    when = formatWhen(statSync(join(dir, 'project.json')).mtimeMs, lang, now);
  } catch {
    // a vanished file has no date
  }
  return { dir, name, meta: metaOf(p), when, forget: startStrings(lang).forget(name), thumb: firstFrame(dir, p) };
}

/** A card as the page gets it: the first frame already turned into an image (or null). */
export type RecentCardView = Omit<RecentCard, 'thumb'> & { thumb: string | null };

/**
 * One card per recent project. A project that cannot be read, or whose first frame fails, still gets a
 * card with its folder name, so one bad project never empties the whole list.
 */
export function recentCards(dirs: string[], lang: WelcomeLang, now: number, thumbOf: (card: RecentCard) => string | null): RecentCardView[] {
  return dirs.map((dir) => {
    let card: RecentCard;
    try {
      card = recentCard(dir, lang, now);
    } catch {
      const name = basename(dir);
      return { dir, name, meta: '', when: '', forget: startStrings(lang).forget(name), thumb: null };
    }
    try {
      return { ...card, thumb: thumbOf(card) };
    } catch {
      return { ...card, thumb: null };
    }
  });
}
