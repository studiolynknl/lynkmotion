/**
 * What the welcome screen (screen 01) shows: its language and copy, and one card per recent project.
 * The copy lives in the studio's string tables (section `start`), so Dutch and English stay in one place.
 * No Electron import, so tests can run it without starting Electron; main.ts turns the first frame into
 * an image. Files are read asynchronously, so main's event loop (and with it the window) never waits for
 * them; project files and thumbnails are kept in memory by path and mtime.
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { en } from '../../studio/src/strings/en.ts';
import { nl } from '../../studio/src/strings/nl.ts';
import { insideFolder, type AgentConfig } from './agent.ts';

export type WelcomeLang = 'nl' | 'en';

/** The studio speaks Dutch unless told otherwise; the welcome screen only switches for an English system. */
export function welcomeLang(locale: string): WelcomeLang {
  return /^en\b/i.test(locale) ? 'en' : 'nl';
}

export function startStrings(lang: WelcomeLang) {
  return (lang === 'en' ? en : nl).start;
}

/** The desktop app's own dialogs (updates, moving the app), in her language. */
export function desktopStrings(lang: WelcomeLang) {
  return (lang === 'en' ? en : nl).desktop;
}

/** One button of the connect message box; `copy` is what it puts on the clipboard (nothing for Close). */
export interface ConnectButton { label: string; copy?: string }

/**
 * The start screen's "Connect an AI agent" message box (a project's own window has the studio dialog
 * instead). It names the same two apps with the same steps and field names as that dialog's tabs, and has a
 * button per thing to copy: the Claude config, the three ChatGPT fields, the command for a terminal.
 */
export function connectMessage(lang: WelcomeLang, agent: AgentConfig): { title: string; message: string; detail: string; buttons: ConnectButton[] } {
  const t = lang === 'en' ? en : nl;
  const C = t.connect;
  const config = JSON.stringify(agent.config, null, 2);
  const envText = Object.entries(agent.chatgpt.env).map(([k, v]) => `${k}=${v}`).join('\n');
  const fields = [
    [C.fields.command, agent.chatgpt.command],
    [C.fields.args, agent.chatgpt.args.join('\n')],
    [C.fields.env, envText],
  ];
  return {
    title: C.title,
    message: C.subtitle,
    detail: [
      'Claude', C.step1, C.step2, config, C.step3, '',
      'ChatGPT', C.chatgptStep1, C.chatgptStep2, `${C.fields.command}\n${agent.chatgpt.command}`, `${C.fields.args}\n${agent.chatgpt.args.join('\n')}`, `${C.fields.env}\n${envText || C.fieldEmpty}`, C.chatgptStep3, '',
      `${C.terminal}\n${agent.command} context "<project>"`,
    ].join('\n'),
    buttons: [
      { label: `Claude: ${C.copy}`, copy: config },
      { label: `ChatGPT: ${C.copyField}`, copy: fields.filter(([, v]) => v).map(([k, v]) => `${k}\n${v}`).join('\n\n') },
      { label: C.copyCommand, copy: agent.command },
      { label: t.common.close },
    ],
  };
}

/** The page's own copy: plain strings, since they travel over IPC. Texts per project come with the cards. */
export function welcomeStrings(lang: WelcomeLang) {
  const t = lang === 'en' ? en : nl;
  const { title, subtitle, open, new: create, empty } = t.start;
  return { appName: t.appName, title, subtitle, open, new: create, empty, help: t.common.help, settings: t.common.settings };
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

/** What a card and the menu need of a project.json; `mtimeMs` is null when the file cannot be read. */
interface ProjectSummary { name: string; meta: string; first: { mediaId: string; in: number } | null; mtimeMs: number | null }

/** Summaries by folder, read again only when project.json has another mtime or size. */
const summaries = new Map<string, { mtimeMs: number; size: number; summary: ProjectSummary }>();

function summarize(dir: string, p: ProjectFile, mtimeMs: number | null): ProjectSummary {
  const first = clips(p)
    .filter((c) => c?.type === 'video' && typeof c.mediaId === 'string')
    .sort((a, b) => num(a.start) - num(b.start))[0];
  return { name: nameOf(dir, p), meta: metaOf(p), first: first ? { mediaId: first.mediaId as string, in: num(first.in) } : null, mtimeMs };
}

async function readSummary(dir: string): Promise<ProjectSummary> {
  const file = join(dir, 'project.json');
  let st: { mtimeMs: number; size: number };
  try {
    st = await stat(file);
  } catch {
    return summarize(dir, {}, null);
  }
  const hit = summaries.get(dir);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.summary;
  let p: ProjectFile = {};
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (raw && typeof raw === 'object') p = raw as ProjectFile;
  } catch {
    // a broken file still gets a card with its folder name
  }
  const summary = summarize(dir, p, st.mtimeMs);
  summaries.set(dir, { mtimeMs: st.mtimeMs, size: st.size, summary });
  return summary;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function nameOf(dir: string, p: ProjectFile): string {
  return typeof p.name === 'string' && p.name.trim() ? p.name : basename(dir);
}

/** The names of these projects, for the menu (the folder name when a file cannot be read). */
export async function projectNames(dirs: string[]): Promise<Map<string, string>> {
  return new Map(await Promise.all(dirs.map(async (dir) => [dir, (await readSummary(dir)).name] as const)));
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
async function firstFrame(dir: string, first: ProjectSummary['first']): Promise<FirstFrame | null> {
  if (!first) return null;
  const file = join(dir, '.cache', 'filmstrips', `${first.mediaId}.jpg`);
  const metaFile = join(dir, '.cache', 'filmstrips', `${first.mediaId}.json`);
  // a hand-edited media id must not lead outside the project
  if (!insideFolder(dir, file) || !insideFolder(dir, metaFile)) return null;
  try {
    await stat(file);
    const m = JSON.parse(await readFile(metaFile, 'utf8')) as { interval?: unknown; count?: unknown; tileWidth?: unknown; tileHeight?: unknown };
    const width = num(m.tileWidth);
    const height = num(m.tileHeight);
    const interval = num(m.interval);
    if (width <= 0 || height <= 0) return null;
    const tile = interval > 0 ? Math.min(Math.max(0, num(m.count) - 1), Math.floor(first.in / interval)) : 0;
    return { file, x: tile * width, width, height };
  } catch {
    return null;
  }
}

export async function recentCard(dir: string, lang: WelcomeLang, now = Date.now()): Promise<RecentCard> {
  const p = await readSummary(dir);
  // a vanished file has no date
  const when = p.mtimeMs === null ? '' : formatWhen(p.mtimeMs, lang, now);
  return { dir, name: p.name, meta: p.meta, when, forget: startStrings(lang).forget(p.name), thumb: await firstFrame(dir, p.first) };
}

/**
 * A card's first frame as an image the page can show: the filmstrip is read asynchronously and `crop`
 * cuts the tile from it. Kept in memory by file and mtime, so the start screen cuts each one once.
 */
export function thumbnails(crop: (strip: Buffer, f: FirstFrame) => string | null): (f: FirstFrame | null) => Promise<string | null> {
  const cache = new Map<string, { mtimeMs: number; size: number; url: string | null }>();
  return async (f) => {
    if (!f) return null;
    const key = `${f.file}|${f.x}|${f.width}|${f.height}`;
    const st = await stat(f.file);
    const hit = cache.get(key);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.url;
    const url = crop(await readFile(f.file), f);
    cache.set(key, { mtimeMs: st.mtimeMs, size: st.size, url });
    return url;
  };
}

/** A card as the page gets it: the first frame already turned into an image (or null). */
export type RecentCardView = Omit<RecentCard, 'thumb'> & { thumb: string | null };

/**
 * One card per recent project. A project that cannot be read, or whose first frame fails, still gets a
 * card with its folder name, so one bad project never empties the whole list.
 */
export function recentCards(dirs: string[], lang: WelcomeLang, now: number, thumbOf: (card: RecentCard) => Promise<string | null> | string | null): Promise<RecentCardView[]> {
  return Promise.all(dirs.map(async (dir): Promise<RecentCardView> => {
    let card: RecentCard;
    try {
      card = await recentCard(dir, lang, now);
    } catch {
      const name = basename(dir);
      return { dir, name, meta: '', when: '', forget: startStrings(lang).forget(name), thumb: null };
    }
    try {
      return { ...card, thumb: await thumbOf(card) };
    } catch {
      return { ...card, thumb: null };
    }
  }));
}
