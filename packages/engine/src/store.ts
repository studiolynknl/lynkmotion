import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { renameRetry, renameRetrySync, renameStats } from './fs-retry.ts';
import { constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher, type Stats } from 'node:fs';
import { appendFile, copyFile, link, mkdir, open, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import {
  AnalysisSchema, applyOps, createProject, newId, ProgressError, ProgressSchema, ProjectSchema, TranscriptSchema,
  type Analysis, type ApplyResult, type Faces, type MediaAsset, type Op, type OpInput, type Progress, type Project, type Transcript,
} from '@lynkmotion/core';
import { appendActivity, readActivity, type ActivityEntry } from './activity.ts';
import { analyzeMedia, beatsOf } from './analysis.ts';
import { closeRenderSession } from './browser.ts';
import { detectFaces, facesWaitMs, proxyReadsDone } from './faces.ts';
import { probe } from './probe.ts';
import { ffmpeg, type FfmpegRunner } from './ffmpeg.ts';
import { denoiseAudio } from './denoise.ts';
import { mediaAbsPath, projectPaths, type ProjectPaths } from './paths.ts';
import type { RenderRoutes } from './http/render-routes.ts';

/** Image formats Chromium cannot draw; they are converted to PNG on import. */
const BROWSER_UNSAFE_IMAGE_EXT = new Set(['.tif', '.tiff']);

/**
 * The state before (undo stack) or after (redo stack) one step. `transcripts` holds only the transcripts
 * that step changed: their value then, or null when the transcript did not exist.
 */
interface Snapshot { project: Project; transcripts: Record<string, Transcript | null> }

/** One undo or redo step. Its snapshot is stored once, in .cache/undo/<id>.json, and never changes. */
interface Step { id: string; snap: Snapshot }

/**
 * The JSON text of each transcript object, made once. Transcripts are never changed in place (ops edit a
 * copy), so an object's text stays valid: the transcript an edit replaces was written as text by the
 * edit before, and its undo step reuses that text instead of serialising 6,000 words again; undo and redo
 * write back transcripts whose text is known.
 */
const transcriptTexts = new WeakMap<Transcript, string>();
function transcriptText(t: Transcript): string {
  let text = transcriptTexts.get(t);
  if (text === undefined) {
    text = JSON.stringify(t, null, 2);
    transcriptTexts.set(t, text);
  }
  return text;
}

/** A step's file: what JSON.stringify(snap) gives, with each transcript as its known text. */
function snapshotText(snap: Snapshot): string {
  const transcripts = Object.entries(snap.transcripts).map(([id, t]) => `${JSON.stringify(id)}:${t ? transcriptText(t) : 'null'}`);
  return `{"project":${JSON.stringify(snap.project)},"transcripts":{${transcripts.join(',')}}}`;
}

/**
 * .cache/undo.json: the ids of the steps on each stack, for revision `at`. It stays small, so it is written
 * with every edit before the lock is released. A file without this version is ignored (version 1 held
 * every transcript in every step).
 */
interface UndoFile { version: typeof UNDO_VERSION; at: number; undo: string[]; redo: string[] }
const UNDO_VERSION = 3;
const STEP_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
let stepSeq = 0;
const newStepId = () => `${Date.now().toString(36)}-${process.pid.toString(36)}-${(++stepSeq).toString(36)}`;
const isStepIds = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && STEP_ID.test(x));

export interface ChangeEvent { project: Project; source: string; revision: number; transcriptsChanged: string[]; kind: 'ops' | 'undo' | 'redo' | 'reload' }

const PROJECT_README = `# Lynk Motion project

- \`project.json\` — the timeline (edit with \`lynk ops\`, MCP \`apply_ops\` or the studio)
- \`media/\` — imported media · \`transcripts/\` — editable word-level transcripts · \`analysis/\` — silences, scenes, loudness, beats (music)
- \`scenes/\` — custom Three.js scenes · \`fonts/\` — brand fonts · \`exports/\` — rendered videos
- Start with: \`lynk context .\`
`;

/** Identifies one version of a file without reading it. A rename keeps all three. */
interface FileSig { mtimeMs: number; size: number; ino: number }
const sigOf = (st: Stats): FileSig => ({ mtimeMs: st.mtimeMs, size: st.size, ino: st.ino });
/** Equal when both name the same version of the file, or both say it did not exist. */
const sameSig = (a: FileSig | null, b: FileSig | null) =>
  a === b || (!!a && !!b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino);

async function fileSig(path: string): Promise<FileSig | null> {
  try {
    return sigOf(await stat(path));
  } catch {
    return null;
  }
}

let tmpSeq = 0;
const tmpName = (path: string) => `${path}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;

/** Write via a temporary file and a rename. Returns the signature of what it wrote. */
async function writeAtomic(path: string, data: string): Promise<FileSig> {
  const tmp = tmpName(path);
  const h = await open(tmp, 'w');
  let sig: FileSig;
  try {
    await h.writeFile(data);
    sig = sigOf(await h.stat());
  } finally {
    await h.close();
  }
  try {
    await renameRetry(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  return sig;
}

const UNDO_LIMIT = 100;

/** A project lock older than this was left by a process that stopped: edits hold it for well under a second. */
const LOCK_STALE_MS = 15_000;

const hashOf = (text: string) => createHash('sha1').update(text).digest('hex');

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

/** A temporary file older than this was left by a process that stopped (a crash, a force-quit). */
const TEMP_MAX_AGE_MS = 24 * 3600_000;

/** A pending-faces marker older than this is left over from a process that stopped. */
const FACES_MARKER_MAX_AGE_MS = 60 * 60_000;

const facesWanted = (asked: boolean | 'only' | undefined) => asked === true || asked === 'only' || (asked !== false && process.env.LYNK_FACES !== '0');

/** Pending-faces markers of face jobs running in this process (another store on the same folder may read them). */
const liveFaceJobs = new Set<string>();
/** Analysis runs under way in this process: their folders' names in .cache/analysing/<media id>/. */
const liveAnalysisRuns = new Set<string>();
/**
 * An analysis run of another process older than this is left over, even when a process with its pid is
 * alive: the pid may have been reused, or belong to another machine sharing the folder. A proxy encode
 * runs at several times real time, so this leaves hours of footage room.
 */
const ANALYSIS_RUN_MAX_AGE_MS = 3 * 3600_000;

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Put `temp` in the place of `final`. On Windows a file that is open (the studio streaming a proxy)
 * may be renamed but not replaced: then the old one moves aside first, and is removed once it can be
 * (by a later run, if it is still open). If the new one still cannot move in, the old one goes back,
 * so there is never no file at all.
 */
async function replaceFile(temp: string, final: string, run: string) {
  try {
    await renameRetry(temp, final);
    return;
  } catch (e) {
    if (!BUSY.has((e as NodeJS.ErrnoException).code ?? '') || !existsSync(final)) throw e;
  }
  const aside = `${final}.${run}.old`;
  await renameRetry(final, aside);
  try {
    await renameRetry(temp, final);
  } catch (e) {
    await renameRetry(aside, final);
    throw e;
  }
  await rm(aside, { force: true }).catch(() => undefined);
}

/** Remove the files a replaceFile moved aside for `final` and could not remove then. */
async function removeAside(final: string) {
  let names: string[];
  try {
    names = await readdir(dirname(final));
  } catch {
    return;
  }
  const prefix = `${basename(final)}.`;
  for (const n of names) if (n.startsWith(prefix) && n.endsWith('.old')) await rm(join(dirname(final), n), { force: true }).catch(() => undefined);
}

/** When a run (`<pid>-<newStepId>`) started, from its name; NaN when the name does not say. */
function runStartedAt(run: string): number {
  return parseInt(run.split('-')[1] ?? '', 36);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Ops that read face data, and the clips they read it for. */
function clipsNeedingFaces(op: Op | OpInput): string[] | 'track' | null {
  const o = op as { op?: unknown; id?: unknown; ids?: unknown; focus?: unknown; follow?: unknown; layout?: unknown };
  if (o.op === 'clip.reframe' && (o.focus === 'face' || o.follow !== undefined)) return typeof o.id === 'string' ? [o.id] : [];
  if (o.op === 'layout.apply' && o.layout === 'stacked' && o.focus === 'faces') return Array.isArray(o.ids) ? o.ids.filter((x): x is string => typeof x === 'string') : 'track';
  return null;
}

/** Owns one project folder: loading, atomic saving, undo/redo, imports, and change events. */
/** What identifies a media file for a failed noise removal: another file or length is tried again. */
const denoiseKey = (m: MediaAsset) => `${m.path}|${m.probe.duration}`;

export class ProjectStore extends EventEmitter {
  readonly paths: ProjectPaths;
  project!: Project;
  transcripts: Record<string, Transcript> = {};
  analysis: Record<string, Analysis> = {};
  private undoStack: Step[] = [];
  private redoStack: Step[] = [];
  /** Revision the in-memory undo/redo stacks belong to. */
  private undoAt = -1;
  private watcher: FSWatcher | null = null;
  private cacheWatcher: FSWatcher | null = null;
  /** The newest activity entry seen, so 'activity' carries only what is new. */
  private lastActivity: ActivityEntry | null = null;
  private transcriptsWatcher: FSWatcher | null = null;
  private transcriptTimers = new Map<string, NodeJS.Timeout>();
  /** Transient agent progress. Lives in memory and in .cache/progress.json (so other processes see it), never in project.json. */
  progress: Progress | null = null;
  /** When the progress was last reported (ms since epoch, from the file); 0 if the file has no time; null when there is none. */
  progressAt: number | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Revision of project.json as this store last wrote or read it, and the file's signature then. */
  private lastWrittenRevision = -1;
  private projectSig: FileSig | null = null;
  /**
   * The transcript and analysis files as this store last read them, by path: their signature and media
   * id. reloadFromDisk reads only the files whose signature changed, so a store that does not watch the
   * folder (`lynk mcp`) still sees what another process wrote there.
   */
  private sideFiles = new Map<string, { sig: FileSig; mediaId: string }>();
  /** undo.json as this store last wrote or read it: another signature means another process wrote it. */
  private undoSig: FileSig | null = null;
  /** Steps whose file this store wrote or read. */
  private stepsOnDisk = new Set<string>();
  readonly analyzing = new Set<string>();
  /** Media whose noise-free audio file ("Ruis weg") is ready. */
  readonly denoised = new Set<string>();
  /** Media being denoised now, by this store: one run per media. */
  private denoising = new Map<string, Promise<boolean>>();
  /** Media whose noise removal failed (by path and length), so an edit does not start FFmpeg for them again. */
  private denoiseFailed = new Map<string, string>();
  /** Replaces FFmpeg in this store's noise removal (tests: a failing or counting stub). */
  denoiseRunner?: FfmpegRunner;
  /** Face detection started by this store, per media id. Each resolves with the faces, or undefined when none were found. */
  private faceJobs = new Map<string, Promise<Faces | undefined>>();
  /** Pending-faces tokens of files waiting in the studio's analysis queue, handed to analyze() when it starts. */
  private queuedFaces = new Map<string, string>();
  /** Places in the studio's analysis queue per media id, oldest first; analyze() takes the oldest when it starts. */
  private queuedAnalyses = new Map<string, { taken: boolean }[]>();
  /** The beat backfill running now (see backfillBeats). */
  private beatsBackfill: Promise<void> | null = null;
  private closed = false;
  /**
   * Opened by a long-lived process (the studio server, `lynk mcp`): it starts work of its own in the
   * background (noise removal, the beat backfill, removing old temporary files). A short command (`lynk
   * ops`, `lynk context`, an export) would only start FFmpeg to kill it on exit; it runs what it asks for.
   */
  private backgroundWork = false;
  get background() { return this.backgroundWork; }
  /** Aborted by close(): stops the analyses running in this store, FFmpeg processes and all. */
  private readonly closing = new AbortController();
  /** Aborted when the project closes: work for it that runs for minutes (transcription, cut-out) stops then. */
  get closeSignal(): AbortSignal { return this.closing.signal; }
  /** Analyses running now; close() waits for them (and so for their FFmpeg processes) to end. */
  private readonly runningAnalyses = new Set<Promise<unknown>>();
  /**
   * How long each part of the last edit, undo or redo took, in ms (and the rename retries it needed), so
   * a slow machine's speed test can say where the time went: lock, read (another process's changes),
   * ops, lastEdit, project, transcripts, steps (step files), undoJson, cleanup (old step files),
   * history, unlock, total; and the counts renameRetries, stepFilesRemoved and stepFilesLeft (old step
   * files that could not be removed yet).
   */
  lastTimings: Record<string, number> = {};
  private timing: { at: number; out: Record<string, number>; retries: number } | null = null;
  /** The studio server's routes, when one runs in this process: face detection uses them rather than a server of its own. */
  renderHost?: { routes: RenderRoutes; baseUrl: string };

  private constructor(readonly dir: string) {
    super();
    this.paths = projectPaths(dir);
  }

  /** `background`: see open(). */
  static async init(dir: string, opts: { name?: string; width?: number; height?: number; fps?: number; background?: boolean }): Promise<ProjectStore> {
    const abs = resolve(dir);
    if (existsSync(join(abs, 'project.json'))) throw new Error(`${abs} already contains a project.json`);
    const s = new ProjectStore(abs);
    s.backgroundWork = opts.background === true;
    for (const d of [abs, s.paths.media, s.paths.transcripts, s.paths.analysisDir, s.paths.scenes, s.paths.fonts, s.paths.exports]) await mkdir(d, { recursive: true });
    s.project = createProject({ name: opts.name ?? basename(abs), width: opts.width, height: opts.height, fps: opts.fps });
    s.projectSig = await writeAtomic(s.paths.project, JSON.stringify(s.project, null, 2));
    await writeFile(join(abs, 'README.md'), PROJECT_README);
    await writeFile(join(abs, '.gitignore'), '.cache/\nexports/\n.lynk.lock\n');
    s.lastWrittenRevision = s.project.revision;
    s.undoAt = s.project.revision;
    return s;
  }

  /**
   * Open a project. `background`: only for long-lived openers (the studio server, `lynk mcp`), which then
   * start noise removal (now and after each change), the beat backfill and the removal of old temporary
   * files; a short command leaves them out.
   */
  static async open(dir: string, opts: { background?: boolean } = {}): Promise<ProjectStore> {
    const abs = resolve(dir);
    if (!existsSync(join(abs, 'project.json'))) throw new Error(`No project.json in ${abs}. Create one with \`lynk init ${dir}\`.`);
    const s = new ProjectStore(abs);
    s.backgroundWork = opts.background === true;
    await s.loadAll();
    await s.loadUndoState();
    s.syncProgress();
    if (s.backgroundWork) {
      s.ensureProjectDenoised();
      void s.backfillBeats();
      const sweeping = s.removeOldTemp();
      s.runningAnalyses.add(sweeping);
      void sweeping.finally(() => s.runningAnalyses.delete(sweeping));
    }
    return s;
  }

  /**
   * Remove what a crash or force-quit left behind: entries in .cache/tmp (exports, uploads, audio for
   * transcription) and face-detection frames in the system temp folder, once they are a day old. Never
   * rejects: what cannot be removed now (held open on Windows) is tried at the next open.
   */
  private async removeOldTemp() {
    const before = Date.now() - TEMP_MAX_AGE_MS;
    for (const [dir, ours] of [[this.paths.tmp, () => true], [tmpdir(), (n: string) => n.startsWith('lynk-faces-')]] as const) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!ours(name)) continue;
        const path = join(dir, name);
        try {
          if ((await stat(path)).mtimeMs < before) await rm(path, { recursive: true, force: true });
        } catch { /* gone, or in use */ }
      }
    }
  }

  private async readProjectFile(): Promise<Project> {
    return (await this.readProjectFileText()).project;
  }

  private async readProjectFileText(): Promise<{ project: Project; text: string; sig: FileSig | null }> {
    // signature first: if the file changes while it is read, the next check sees a newer one
    const sig = await fileSig(this.paths.project);
    const text = await readFile(this.paths.project, 'utf8');
    const raw = JSON.parse(text);
    const r = ProjectSchema.safeParse(raw);
    if (!r.success) {
      const i = r.error.issues[0];
      throw new Error(`project.json is invalid at ${i.path.join('.')}: ${i.message}`);
    }
    return { project: r.data, text, sig };
  }

  /**
   * Who wrote this project.json: the source the writing process recorded next to it, when the file is
   * still exactly what it wrote; otherwise 'disk' (a text editor, git, a copy).
   */
  private async writerOf(text: string): Promise<string> {
    try {
      const last = JSON.parse(await readFile(this.paths.lastEdit, 'utf8')) as { source?: unknown; hash?: unknown };
      if (typeof last.source === 'string' && last.source && last.hash === hashOf(text)) return last.source;
    } catch { /* no record */ }
    return 'disk';
  }

  /** Load everything; `read` is a read of project.json already made, so its bytes are the ones loaded. */
  private async loadAll(read?: { project: Project; sig: FileSig | null }) {
    const { project, sig } = read ?? await this.readProjectFileText();
    this.project = project;
    this.projectSig = sig;
    this.lastWrittenRevision = this.project.revision;
    this.transcripts = {};
    this.analysis = {};
    this.sideFiles.clear();
    for (const [dir, target, schema] of [[this.paths.transcripts, this.transcripts, TranscriptSchema], [this.paths.analysisDir, this.analysis, AnalysisSchema]] as const) {
      if (!existsSync(dir)) continue;
      for (const f of await readdir(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const path = join(dir, f);
          const sig = await fileSig(path);
          const v = (schema as typeof TranscriptSchema).parse(JSON.parse(await readFile(path, 'utf8')));
          (target as Record<string, unknown>)[v.mediaId] = v;
          if (sig) this.sideFiles.set(path, { sig, mediaId: v.mediaId });
        } catch (e) {
          console.warn(`[lynk] skipping invalid ${f}: ${(e as Error).message}`);
        }
      }
    }
  }

  /** Serialize async mutations. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** Add the time since the last mark to `phase` of the running edit, undo or redo. */
  private mark(phase: string) {
    const t = this.timing;
    if (!t) return;
    const now = performance.now();
    t.out[phase] = (t.out[phase] ?? 0) + now - t.at;
    t.at = now;
  }

  /**
   * Take the lock of a process that stopped without removing it. It is renamed aside, which only one
   * waiter can do; a waiter that acted on an old look and moved a fresh lock (someone took it since)
   * puts it back.
   */
  private async stealStaleLock() {
    const lock = this.paths.lock;
    let seen: Stats;
    try {
      seen = await stat(lock);
    } catch {
      return; // gone
    }
    if (Date.now() - seen.mtimeMs <= LOCK_STALE_MS) return;
    const aside = `${tmpName(lock)}.stale`;
    try {
      await rename(lock, aside);
    } catch {
      return; // another waiter moved it first
    }
    try {
      const moved = await stat(aside);
      if (moved.ino !== seen.ino || moved.mtimeMs !== seen.mtimeMs) await link(aside, lock).catch(() => undefined);
    } finally {
      await rm(aside, { force: true }).catch(() => undefined);
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const started = performance.now();
    this.timing = { at: started, out: {}, retries: renameStats.retries };
    const deadline = Date.now() + 10_000;
    // the pid tells a person whose lock it is; the rest tells this edit's lock from any other
    const mine = `${process.pid}\n${newStepId()}`;
    for (;;) {
      try {
        const h = await open(this.paths.lock, 'wx');
        await h.writeFile(mine);
        await h.close();
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        await this.stealStaleLock();
        if (Date.now() > deadline) throw new Error(`Project is locked (${this.paths.lock}). Remove the file if no other lynk process is running.`);
        await sleep(25);
      }
    }
    this.mark('lock');
    try {
      return await fn();
    } finally {
      this.mark('history');
      // another process may have taken it meanwhile, taking ours for stale: that one is left alone
      if (await readFile(this.paths.lock, 'utf8').catch(() => null) === mine) await rm(this.paths.lock, { force: true });
      this.mark('unlock');
      const t = this.timing!;
      this.lastTimings = { ...t.out, total: performance.now() - started, renameRetries: renameStats.retries - t.retries };
      this.timing = null;
    }
  }

  /**
   * reloadFromDisk in turn with this store's edits, undos and transcript saves, so a reload never lands in
   * the middle of one (an edit built on a transcript the reload replaces). For callers outside the queue
   * (`Workspace.open` before each MCP tool call); the folder watcher already runs inside it.
   */
  refresh(): Promise<boolean> {
    return this.serial(() => this.reloadFromDisk());
  }

  /** Re-read files if another process changed project.json, or a transcript or analysis. Returns true when something changed. */
  async reloadFromDisk(): Promise<boolean> {
    this.syncProgress();
    if (!existsSync(this.paths.project)) return false;
    let read: Awaited<ReturnType<ProjectStore['readProjectFileText']>>;
    try {
      read = await this.readProjectFileText();
    } catch {
      return false;
    }
    const disk = read.project;
    if (disk.revision === this.project.revision && JSON.stringify(disk) === JSON.stringify(this.project)) return this.reloadSideFiles();
    // the writer of these very bytes: the file is not read a second time, so a newer write by someone
    // else cannot be loaded under this writer's name
    const source = await this.writerOf(read.text);
    const prev = { project: this.project, transcripts: this.transcripts };
    await this.loadAll(read);
    // An older file put back (git checkout, an editor) must not go back in revision: clients
    // keep the newest revision they have seen, and shared undo is keyed by revision.
    if (this.project.revision <= prev.project.revision) this.project.revision = prev.project.revision + 1;
    if (!(await this.loadUndoState())) {
      // Edited outside lynk (text editor, git checkout): make the change itself undoable here.
      const ids = [...new Set([...Object.keys(prev.transcripts), ...Object.keys(this.transcripts)])]
        .filter((id) => JSON.stringify(prev.transcripts[id]) !== JSON.stringify(this.transcripts[id]));
      this.undoStack.push({ id: newStepId(), snap: { project: structuredClone(prev.project), transcripts: Object.fromEntries(ids.map((id) => [id, prev.transcripts[id] ?? null])) } });
      this.redoStack = [];
      this.undoAt = this.project.revision;
    }
    this.emitChange('reload', source, []);
    return true;
  }

  /**
   * Take the transcripts and analyses another process wrote, changed or removed since this store last
   * read them (loadAll reloads them all when project.json changes). A file this store wrote itself holds
   * the text it has, and changes nothing. Returns true when something changed.
   */
  private async reloadSideFiles(): Promise<boolean> {
    const transcriptsChanged: string[] = [];
    const analysed: string[] = [];
    for (const kind of ['transcript', 'analysis'] as const) {
      const dir = kind === 'transcript' ? this.paths.transcripts : this.paths.analysisDir;
      let names: string[] = [];
      try {
        names = await readdir(dir);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      }
      const present = new Set<string>();
      for (const f of names) {
        if (!f.endsWith('.json')) continue;
        const path = join(dir, f);
        present.add(path);
        const sig = await fileSig(path);
        if (!sig || sameSig(sig, this.sideFiles.get(path)?.sig ?? null)) continue;
        let text: string;
        let value: Transcript | Analysis;
        try {
          text = await readFile(path, 'utf8');
          value = (kind === 'transcript' ? TranscriptSchema : AnalysisSchema).parse(JSON.parse(text));
        } catch {
          continue; // half-written or not ours: looked at again next time
        }
        const id = value.mediaId;
        this.sideFiles.set(path, { sig, mediaId: id });
        if (kind === 'transcript') {
          const held = this.transcripts[id];
          if (held && (transcriptText(held) === text || JSON.stringify(held) === JSON.stringify(value))) continue;
          this.transcripts = { ...this.transcripts, [id]: value as Transcript };
          transcriptsChanged.push(id);
        } else {
          const held = this.analysis[id];
          if (held && (JSON.stringify(held, null, 2) === text || JSON.stringify(held) === JSON.stringify(value))) continue;
          this.analysis[id] = value as Analysis;
          analysed.push(id);
        }
      }
      // a transcript removed elsewhere (an undo of its first edit) is gone here too; nothing removes analyses
      for (const [path, { mediaId }] of this.sideFiles) {
        if (dirname(path) !== dir || present.has(path)) continue;
        this.sideFiles.delete(path);
        if (kind !== 'transcript' || !this.transcripts[mediaId]) continue;
        const { [mediaId]: _gone, ...rest } = this.transcripts;
        this.transcripts = rest;
        transcriptsChanged.push(mediaId);
      }
    }
    if (transcriptsChanged.length) this.emitChange('reload', 'disk', transcriptsChanged);
    for (const id of analysed) this.emit('analysis', { mediaId: id, status: 'done' });
    return transcriptsChanged.length > 0 || analysed.length > 0;
  }

  private get stepsDir() { return join(this.paths.cache, 'undo'); }
  private stepPath(id: string) { return join(this.stepsDir, `${id}.json`); }

  /**
   * Adopt the shared undo history when it belongs to the current revision. undo.json is read only when
   * it is not the file this store last wrote or read, and only the steps this store does not hold yet
   * are read. Returns true when the on-disk history was adopted.
   */
  private async loadUndoState(): Promise<boolean> {
    const sig = await fileSig(this.paths.undo);
    if (!sameSig(sig, this.undoSig)) {
      let raw: Partial<UndoFile> | null = null;
      try {
        raw = JSON.parse(await readFile(this.paths.undo, 'utf8')) as Partial<UndoFile>;
      } catch { /* no shared history yet */ }
      // An older format (every step inline) is ignored rather than adopted.
      if (raw && raw.version === UNDO_VERSION && raw.at === this.project.revision && isStepIds(raw.undo) && isStepIds(raw.redo)) {
        const held = new Map([...this.undoStack, ...this.redoStack].map((s) => [s.id, s]));
        try {
          const load = async (id: string): Promise<Step> => held.get(id) ?? { id, snap: JSON.parse(await readFile(this.stepPath(id), 'utf8')) as Snapshot };
          const undo = await Promise.all(raw.undo.map(load));
          const redo = await Promise.all(raw.redo.map(load));
          this.undoStack = undo;
          this.redoStack = redo;
          this.undoAt = raw.at;
          this.undoSig = sig;
          this.stepsOnDisk = new Set([...raw.undo, ...raw.redo]);
          return true;
        } catch { /* a newer writer removed a step meanwhile: read its undo.json next time */ }
      } else {
        this.undoSig = sig;
      }
    }
    if (this.undoAt !== this.project.revision) {
      // Our history belongs to another state of the file: it would undo the wrong thing.
      this.undoStack = [];
      this.redoStack = [];
      this.undoAt = this.project.revision;
    }
    return false;
  }

  /**
   * Write the history for the current revision, before the lock is released, so another process never
   * finds it behind project.json: the new steps' files, then undo.json (a list of ids), then remove
   * the files of steps that left the history.
   *
   * Runs after the edit is on disk, so it never throws: a failed write leaves the history in memory
   * (other processes then start a new one) and logs a warning; the edit itself stands.
   */
  private async saveUndoState() {
    while (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    while (this.redoStack.length > UNDO_LIMIT) this.redoStack.shift();
    this.undoAt = this.project.revision;
    const ids = new Set([...this.undoStack, ...this.redoStack].map((s) => s.id));
    try {
      await mkdir(this.stepsDir, { recursive: true });
      for (const s of [...this.undoStack, ...this.redoStack]) {
        if (this.stepsOnDisk.has(s.id)) continue;
        // written before undo.json names it, so a reader never finds a half-written step
        await writeFile(this.stepPath(s.id), snapshotText(s.snap));
      }
      this.mark('steps');
      const file: UndoFile = { version: UNDO_VERSION, at: this.undoAt, undo: this.undoStack.map((s) => s.id), redo: this.redoStack.map((s) => s.id) };
      this.undoSig = await writeAtomic(this.paths.undo, JSON.stringify(file));
      this.stepsOnDisk = ids;
      this.mark('undoJson');
    } catch (e) {
      console.warn(`[lynk] could not save the undo history: ${(e as Error).message}`);
      return;
    }
    // Best effort: only writers holding the lock add steps, so any other file is no longer used (or left
    // by a crash). One that cannot be removed now (held open on Windows) is tried again after the next edit.
    let files: string[] = [];
    try {
      files = await readdir(this.stepsDir);
    } catch { /* nothing to clean */ }
    let removed = 0;
    let left = 0;
    for (const f of files) {
      if (ids.has(f.replace(/\.json$/, ''))) continue;
      try {
        await rm(join(this.stepsDir, f), { force: true });
        removed++;
      } catch { left++; /* left for the next edit */ }
    }
    this.mark('cleanup');
    if (this.timing) Object.assign(this.timing.out, { stepFilesRemoved: removed, stepFilesLeft: left });
  }

  /** The state now, with only the given transcripts (null for one that does not exist). */
  private snapshot(transcriptIds: Iterable<string>): Snapshot {
    const transcripts: Snapshot['transcripts'] = {};
    // Transcripts are never changed in place (ops edit a copy), so the snapshot can share them.
    for (const id of transcriptIds) transcripts[id] = this.transcripts[id] ?? null;
    return { project: structuredClone(this.project), transcripts };
  }

  private emitChange(kind: ChangeEvent['kind'], source: string, transcriptsChanged: string[]) {
    const ev: ChangeEvent = { project: this.project, source, revision: this.project.revision, transcriptsChanged, kind };
    this.emit('change', ev);
    this.ensureProjectDenoised();
  }

  private async persist(changedTranscripts: string[], source: string) {
    const text = JSON.stringify(this.project, null, 2);
    // first the writer, then the file: a watcher that sees the new file finds who wrote it
    await mkdir(this.paths.cache, { recursive: true });
    await writeAtomic(this.paths.lastEdit, JSON.stringify({ source, revision: this.project.revision, hash: hashOf(text), at: Date.now() }));
    this.mark('lastEdit');
    this.projectSig = await writeAtomic(this.paths.project, text);
    this.lastWrittenRevision = this.project.revision;
    this.mark('project');
    for (const id of changedTranscripts) {
      const t = this.transcripts[id];
      const path = this.paths.transcript(id);
      if (t) this.sideFiles.set(path, { sig: await writeAtomic(path, transcriptText(t)), mediaId: id });
      else {
        await rm(path, { force: true });
        this.sideFiles.delete(path);
      }
    }
    this.mark('transcripts');
  }

  /**
   * Make `project` and `transcripts` the state and save them. When the save fails (a full disk, a file
   * locked on Windows) the state goes back to what it was, so the next edit does not save this one with
   * it; the error is thrown. project.json may have been written before the failure: its signature is
   * forgotten, so the next edit reads whatever is on disk.
   */
  private async commit(project: Project, transcripts: Record<string, Transcript>, changedTranscripts: string[], source: string) {
    const prev = { project: this.project, transcripts: this.transcripts, sig: this.projectSig, revision: this.lastWrittenRevision };
    this.project = project;
    this.transcripts = transcripts;
    try {
      await this.persist(changedTranscripts, source);
    } catch (e) {
      this.project = prev.project;
      this.transcripts = prev.transcripts;
      this.lastWrittenRevision = prev.revision;
      if (!sameSig(this.projectSig, prev.sig)) this.projectSig = null;
      throw e;
    }
  }

  /** Apply an atomic batch of ops, persist it and record it for undo. */
  apply(ops: readonly (Op | OpInput)[], meta: { source: string } = { source: 'api' }): Promise<ApplyResult> {
    // faces still being found are awaited before the queue and the lock, so other edits go on meanwhile
    const faces = this.facesFor(ops);
    return faces ? faces.then(() => this.applyNow(ops, meta)) : this.applyNow(ops, meta);
  }

  private applyNow(ops: readonly (Op | OpInput)[], meta: { source: string }): Promise<ApplyResult> {
    return this.serial(() => this.withLock(async () => {
      await this.syncFromDiskIfNewer();
      await this.loadUndoState();
      this.mark('read');
      const r = applyOps(this.project, ops, { transcripts: this.transcripts, analysis: this.analysis });
      if (!r.ok) return r;
      const before = this.snapshot(r.changedTranscripts);
      this.mark('ops');
      await this.commit(r.project, r.transcripts, r.changedTranscripts, meta.source);
      this.undoStack.push({ id: newStepId(), snap: before });
      this.redoStack = [];
      await this.saveUndoState();
      await appendFile(this.paths.history, JSON.stringify({ ts: new Date().toISOString(), source: meta.source, revision: this.project.revision, ops }) + '\n');
      this.emitChange('ops', meta.source, r.changedTranscripts);
      return r;
    }));
  }

  /** Load project.json when another process wrote a newer one. Skips reading when it is the file this store last saw. */
  private async syncFromDiskIfNewer() {
    if (sameSig(await fileSig(this.paths.project), this.projectSig)) return;
    try {
      const disk = await this.readProjectFile();
      if (disk.revision > this.project.revision) await this.loadAll();
    } catch { /* keep memory state */ }
  }

  private restore(kind: 'undo' | 'redo', source: string): Promise<boolean> {
    return this.serial(() => this.withLock(async () => {
      await this.syncFromDiskIfNewer();
      await this.loadUndoState();
      this.mark('read');
      const from = kind === 'undo' ? this.undoStack : this.redoStack;
      const to = kind === 'undo' ? this.redoStack : this.undoStack;
      const snap = from.at(-1)?.snap;
      if (!snap) return false;
      // The step's own transcripts, as they are now: what the opposite stack needs to go back.
      const ids = Object.keys(snap.transcripts);
      const now = this.snapshot(ids);
      const transcripts = { ...this.transcripts };
      for (const id of ids) {
        const t = snap.transcripts[id];
        if (t) transcripts[id] = t;
        else delete transcripts[id];
      }
      this.mark('ops');
      await this.commit({ ...snap.project, revision: this.project.revision + 1 }, transcripts, ids, source);
      from.pop();
      to.push({ id: newStepId(), snap: now });
      await this.saveUndoState();
      await appendFile(this.paths.history, JSON.stringify({ ts: new Date().toISOString(), source, revision: this.project.revision, [kind]: true }) + '\n');
      this.emitChange(kind, source, ids);
      return true;
    }));
  }

  undo(source = 'api') { return this.restore('undo', source); }
  redo(source = 'api') { return this.restore('redo', source); }

  /**
   * Go back to `revision` in one step: the edits since then are undone together, and one redo step brings
   * them all back. `from` is the revision the caller saw last (an assistant reply's revisionAfter): when the
   * project has changed since, someone else edited after it and nothing is undone ('changed-since'), so this
   * never removes another's edit. 'no-history' when `revision` is no longer in the undo history.
   */
  undoTo(revision: number, source: string, from: number): Promise<{ ok: true; revision: number } | { ok: false; code: 'changed-since' | 'no-history' }> {
    return this.serial(() => this.withLock(async () => {
      await this.syncFromDiskIfNewer();
      await this.loadUndoState();
      if (this.project.revision !== from) return { ok: false as const, code: 'changed-since' as const };
      const first = this.undoStack.findLastIndex((step) => step.snap.project.revision === revision);
      if (first < 0) return { ok: false as const, code: 'no-history' as const };
      const steps = this.undoStack.slice(first);
      // each transcript as it was before the oldest of these steps that changed it
      const transcriptsThen: Snapshot['transcripts'] = {};
      for (const step of steps) {
        for (const [id, t] of Object.entries(step.snap.transcripts)) if (!(id in transcriptsThen)) transcriptsThen[id] = t;
      }
      const ids = Object.keys(transcriptsThen);
      const now = this.snapshot(ids);
      const transcripts = { ...this.transcripts };
      for (const id of ids) {
        const t = transcriptsThen[id];
        if (t) transcripts[id] = t;
        else delete transcripts[id];
      }
      await this.commit({ ...structuredClone(steps[0].snap.project), revision: this.project.revision + 1 }, transcripts, ids, source);
      this.undoStack.splice(first);
      this.redoStack.push({ id: newStepId(), snap: now });
      await this.saveUndoState();
      await appendFile(this.paths.history, JSON.stringify({ ts: new Date().toISOString(), source, revision: this.project.revision, undoTo: revision }) + '\n');
      this.emitChange('undo', source, ids);
      return { ok: true as const, revision: this.project.revision };
    }));
  }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  mediaPath(asset: Pick<MediaAsset, 'path'>) {
    return mediaAbsPath(this.dir, asset);
  }

  /** Ids of media being denoised now. */
  get denoisingIds(): string[] {
    return [...this.denoising.keys()];
  }

  /**
   * Make the noise-free audio file of a media ("Ruis weg"), once: a second call while it runs gets the same
   * answer. Emits 'denoise' { mediaId, status: 'running' | 'done' | 'error' }. Resolves true when the file
   * is there; false when it failed, was stopped by close(), or there is nothing to clean (no audio). It
   * never rejects: preview and export use the original audio when the file is missing. `run` replaces FFmpeg (tests).
   */
  ensureDenoised(mediaId: string, run?: FfmpegRunner): Promise<boolean> {
    const asset = this.project.media.find((m) => m.id === mediaId);
    if (!asset || !asset.probe.hasAudio || this.closed) return Promise.resolve(false);
    const out = this.paths.denoised(mediaId);
    // keep `denoised` (and the studio's copy of it) true to the disk: tell when a file turns up or is gone
    if (existsSync(out)) {
      if (!this.denoised.has(mediaId)) {
        this.denoised.add(mediaId);
        this.emit('denoise', { mediaId, status: 'done' });
      }
      return Promise.resolve(true);
    }
    if (this.denoised.delete(mediaId)) this.emit('denoise', { mediaId, status: 'error', error: 'The cleaned audio file is gone.' });
    const running = this.denoising.get(mediaId);
    if (running) return running;
    this.emit('denoise', { mediaId, status: 'running' });
    const job = (async () => {
      try {
        await denoiseAudio(this.mediaPath(asset), out, this.closing.signal, run ?? this.denoiseRunner);
        this.denoised.add(mediaId);
        this.denoiseFailed.delete(mediaId);
        this.emit('denoise', { mediaId, status: 'done' });
        return true;
      } catch (e) {
        // stopped by the close: nothing to tell, and the next open starts it again
        if (!this.closed) {
          this.denoiseFailed.set(mediaId, denoiseKey(asset));
          this.emit('denoise', { mediaId, status: 'error', error: (e as Error).message });
        }
        return false;
      } finally {
        this.denoising.delete(mediaId);
      }
    })();
    this.denoising.set(mediaId, job);
    this.runningAnalyses.add(job);
    void job.finally(() => this.runningAnalyses.delete(job));
    return job;
  }

  /**
   * Start the noise removal of every media a clip asks it for ("denoise": true), except media it failed
   * for until that media changes. Runs when the project opens and after every change (edit, undo, reload),
   * in a store opened for background work only.
   */
  ensureProjectDenoised(): void {
    if (this.closed || !this.backgroundWork) return;
    const wanted = new Set<string>();
    for (const t of this.project.tracks) for (const c of t.clips) if ((c.type === 'video' || c.type === 'audio') && c.denoise) wanted.add(c.mediaId);
    for (const id of wanted) {
      const asset = this.project.media.find((m) => m.id === id);
      if (asset && this.denoiseFailed.get(id) === denoiseKey(asset)) continue;
      void this.ensureDenoised(id);
    }
  }

  /**
   * Find the beats of music analysed before beat detection: audio media whose analysis has no `beats`,
   * one at a time. open() starts it for a long-lived opener; a call while it runs gets the same promise. Each
   * result is published as an analysis is (memory, file, an 'analysis' event with status 'done'). Never
   * rejects: a failure is a warning. close() stops it, and the next open tries again.
   */
  backfillBeats(): Promise<void> {
    if (this.beatsBackfill) return this.beatsBackfill;
    const job = (async () => {
      for (const asset of this.project.media) {
        const id = asset.id;
        // media being analysed (or waiting for it) gets its beats from that analysis
        const wanted = () => !this.closed && asset.kind === 'audio' && !!this.analysis[id] && !this.analysis[id].beats && !this.analyzing.has(id) && !this.queuedAnalyses.has(id);
        if (!wanted()) continue;
        try {
          const found = await beatsOf(this.mediaPath(asset), this.closing.signal);
          if (!wanted()) continue;
          const next: Analysis = { ...this.analysis[id], ...found };
          await writeAtomic(this.paths.analysis(id), JSON.stringify(next, null, 2));
          this.analysis[id] = next;
          this.emit('analysis', { mediaId: id, status: 'done' });
        } catch (e) {
          if (!this.closed) console.warn(`[lynk] ${asset.name}: beat detection skipped: ${(e as Error).message.split('\n')[0]}`);
        }
      }
    })();
    this.beatsBackfill = job;
    this.runningAnalyses.add(job);
    void job.finally(() => {
      this.runningAnalyses.delete(job);
      this.beatsBackfill = null;
    });
    return job;
  }

  /**
   * Copy (or reference) a file into the project, probe it, register it and analyse it. `source` says who
   * asked ('studio', 'mcp', 'cli'), so the studio can tell her own imports from an agent's; default 'import'.
   */
  async importMedia(file: string, opts: { copy?: boolean; move?: boolean; analyze?: boolean; faces?: boolean; id?: string; name?: string; source?: string } = {}): Promise<MediaAsset> {
    const src = resolve(file);
    if (!existsSync(src)) throw new Error(`File not found: ${src}`);
    let info = await probe(src);
    // Browsers (and so the preview and the export renderer) cannot decode these; keep a PNG copy instead.
    const convert = info.kind === 'image' && BROWSER_UNSAFE_IMAGE_EXT.has(extname(src).toLowerCase());
    let rel = src;
    if (opts.copy !== false || convert) {
      await mkdir(this.paths.media, { recursive: true });
      const ext = convert ? '.png' : extname(src).toLowerCase();
      const stem = basename(src, extname(src)).replace(/[^\w.-]+/g, '-').slice(0, 60) || 'media';
      // a name is taken by creating its file, never by looking first: two imports at once each get their own
      let dest = '';
      for (let i = 1; ; i++) {
        dest = join(this.paths.media, i === 1 ? `${stem}${ext}` : `${stem}-${i}${ext}`);
        try {
          if (convert) await (await open(dest, 'wx')).close();
          else await this.bringIn(src, dest, opts.move === true);
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
      }
      if (convert) {
        try {
          await ffmpeg(['-v', 'error', '-y', '-i', src, '-frames:v', '1', dest]);
          info = await probe(dest);
        } catch (e) {
          await rm(dest, { force: true });
          throw e;
        }
      }
      rel = relative(this.dir, dest).split('\\').join('/');
    }
    const { kind, ...p } = info;
    const asset: MediaAsset = { id: opts.id ?? newId('m'), kind, path: rel, name: opts.name ?? basename(src), probe: p };
    const r = await this.apply([{ op: 'media.add', asset }], { source: opts.source ?? 'import' });
    if (!r.ok) throw new Error(r.error.message);
    if (opts.analyze !== false) {
      await this.analyze(asset.id, { faces: opts.faces });
      // the job has its own limits (per batch); the import reports its faces, as before
      await this.faces(asset.id, { timeoutMs: Infinity });
    }
    return asset;
  }

  /**
   * Put a file into media/ under a name no other file has: EEXIST when `dest` is taken. `move` links it
   * and removes the original (an upload's temporary file, on the same disk; unlike a rename, a link never
   * replaces a file), and copies it when that cannot be done (another volume, no links). A copy is a clone
   * where the file system can (APFS, Btrfs).
   */
  private async bringIn(src: string, dest: string, move: boolean) {
    if (move) {
      let linked = false;
      try {
        await link(src, dest);
        linked = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw e;
      }
      if (linked) {
        // the file is in media/: the move is done. An original still held open (Windows) stays behind; the
        // callers remove their temporary files themselves
        await rm(src, { force: true }).catch(() => undefined);
        return;
      }
    }
    await copyFile(src, dest, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
    if (move) await rm(src, { force: true }).catch(() => undefined);
  }

  /**
   * (Re)run analysis for a media asset and store it in analysis/<id>.json. Resolves once the analysis is
   * published (memory, file, an 'analysis' event with status 'done'); face detection then runs in the
   * background for video and images, unless `faces` is false or LYNK_FACES=0 (an explicit `faces: true`
   * wins), and publishes again with status 'faces'. `faces()` waits for it. `faces: "only"` reruns just
   * that step and resolves when it is done. A failed face step leaves a warning, not an error.
   */
  async analyze(mediaId: string, opts: { faces?: boolean | 'only' } = {}): Promise<Analysis> {
    const asset = this.project.media.find((m) => m.id === mediaId);
    // a place in the queue whose media was removed meanwhile stays the queue's to withdraw
    if (!asset) throw new Error(`Media ${mediaId} not found`);
    const place = this.queuedAnalyses.get(mediaId)?.shift();
    if (place) place.taken = true;
    if (!this.queuedAnalyses.get(mediaId)?.length) this.queuedAnalyses.delete(mediaId);
    const wantFaces = facesWanted(opts.faces) && (asset.kind === 'video' || asset.kind === 'image');
    // From now until the faces job ends, a marker says faces are coming, so an edit that needs them (here
    // or in another process) waits instead of failing. A file from the studio's queue brings its own.
    const queued = this.queuedFaces.get(mediaId);
    this.queuedFaces.delete(mediaId);
    let faceJob = wantFaces ? queued ?? this.markFacesPending(mediaId) : undefined;
    if (queued && !faceJob) await this.endFacesPending(mediaId, queued);
    this.analyzing.add(mediaId);
    this.emit('analysis', { mediaId, status: 'running' });
    try {
      const prev = this.analysis[mediaId];
      if (opts.faces === 'only' && prev) {
        if (faceJob) {
          const job = faceJob;
          faceJob = undefined;
          await this.startFaces(asset, job);
        }
        this.emit('analysis', { mediaId, status: 'done' });
        return this.analysis[mediaId];
      }
      if (this.closed) throw new Error('The project was closed.');
      const running = this.analyzeIntoCache(asset);
      this.runningAnalyses.add(running);
      const a = await running.finally(() => this.runningAnalyses.delete(running));
      await mkdir(this.paths.analysisDir, { recursive: true });
      await writeAtomic(this.paths.analysis(mediaId), JSON.stringify(a, null, 2));
      this.analysis[mediaId] = a;
      await this.endAnalysisPending(mediaId);
      this.analyzing.delete(mediaId);
      this.emit('analysis', { mediaId, status: 'done' });
      if (faceJob) {
        const job = faceJob;
        faceJob = undefined;
        void this.startFaces(asset, job);
      }
      return a;
    } catch (e) {
      // the analysis failed before faces could start: nothing is coming
      if (faceJob) await this.endFacesPending(mediaId, faceJob);
      // failed: not run again when the project opens. Stopped by the close: run again then.
      if (!this.closed) await this.endAnalysisPending(mediaId);
      this.emit('analysis', { mediaId, status: 'error', error: (e as Error).message });
      throw e;
    } finally {
      this.analyzing.delete(mediaId);
    }
  }

  /**
   * Run the analysis passes into a folder of their own in .cache/analysing, then move the files into place,
   * so a run that is stopped (the project closed) or fails never leaves a part-written proxy, filmstrip
   * or waveform where a finished analysis keeps its files, nor overwrites those of an earlier one.
   */
  private async analyzeIntoCache(asset: MediaAsset): Promise<Analysis> {
    const id = asset.id;
    // in the media's folder, which says its analysis is not finished until analyze() removes it
    const run = `${process.pid}-${newStepId()}`;
    const work = join(this.paths.analysisPending(id), run);
    const files = [
      { key: 'proxy', temp: join(work, 'proxy.mp4'), final: this.paths.proxy(id) },
      { key: 'waveform', temp: join(work, 'waveform.json'), final: this.paths.waveform(id) },
      { key: 'filmstrip', temp: join(work, 'filmstrip.jpg'), final: this.paths.filmstrip(id) },
      { key: 'filmstripMeta', temp: join(work, 'filmstrip.json'), final: this.paths.filmstripMeta(id) },
    ] as const;
    liveAnalysisRuns.add(run);
    try {
      for (const f of files) await removeAside(f.final);
      await mkdir(work, { recursive: true });
      const temp = Object.fromEntries(files.map((f) => [f.key, f.temp])) as Record<(typeof files)[number]['key'], string>;
      const a = await analyzeMedia(asset, this.mediaPath(asset), temp, this.closing.signal);
      // the proxy first: if it cannot take the old one's place, the old files all stay, with their analysis
      for (const f of files) {
        if (!existsSync(f.temp)) continue;
        await mkdir(dirname(f.final), { recursive: true });
        // on Windows nothing can replace a proxy the face step's FFmpeg is reading
        if (f.key === 'proxy') await proxyReadsDone(f.final);
        await replaceFile(f.temp, f.final, run);
      }
      return a;
    } finally {
      // the passes have ended (a stopped FFmpeg has exited), so nothing holds these files open
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
      liveAnalysisRuns.delete(run);
    }
  }

  /** The media's analysis is finished, failed, or no longer wanted: nothing marks it as interrupted. */
  private async endAnalysisPending(mediaId: string) {
    // not recursive: a run of another process may still be writing in it
    await rmdir(this.paths.analysisPending(mediaId)).catch(() => undefined);
  }

  /**
   * Media whose analysis was interrupted: queued or running when its project closed, or when its process
   * was killed (its folder is still in .cache/analysing). Removes what their runs left there. Leaves out
   * media still being analysed, in this process or another, and forgets media no longer in the project.
   * The studio server queues these when it opens the project. Never-analysed media (imported without
   * analysis) and media whose analysis failed have no folder, and are left as they are.
   */
  interruptedAnalyses(): string[] {
    let ids: string[];
    try {
      ids = readdirSync(this.paths.analysing);
    } catch {
      return [];
    }
    const interrupted: string[] = [];
    for (const id of ids) {
      const pending = this.paths.analysisPending(id);
      let runs: string[];
      try {
        runs = readdirSync(pending);
      } catch {
        continue;
      }
      let live = this.analyzing.has(id);
      for (const run of runs) {
        const pid = Number(run.split('-')[0]);
        const recent = Date.now() - runStartedAt(run) < ANALYSIS_RUN_MAX_AGE_MS;
        if (pid === process.pid ? liveAnalysisRuns.has(run) : Number.isInteger(pid) && pid > 0 && recent && processAlive(pid)) {
          live = true;
          continue;
        }
        try {
          rmSync(join(pending, run), { recursive: true, force: true });
        } catch {
          // still held open (on Windows, by an FFmpeg its killed process left running): not yet
          live = true;
        }
      }
      if (live) continue;
      if (!this.project.media.some((m) => m.id === id)) {
        // a later open tries again: a cleanup must never stop a project from opening
        try {
          rmSync(pending, { recursive: true, force: true });
        } catch { /* held open (on Windows, by a scanner or indexer) */ }
        continue;
      }
      interrupted.push(id);
    }
    return interrupted;
  }

  /**
   * A file waits in the studio's analysis queue: it shows as analysing, and an edit that needs its faces
   * waits for them (a marker is written, as when the analysis runs). Returns a function that withdraws
   * it when it leaves the queue without being analysed: the project closed, or the media was removed
   * before its turn. Once analyze() has taken its place, analyze() reports the end and withdrawing does nothing.
   */
  analysisQueued(mediaId: string): () => void {
    this.analyzing.add(mediaId);
    this.emit('analysis', { mediaId, status: 'running' });
    const asset = this.project.media.find((m) => m.id === mediaId);
    if (asset && facesWanted(undefined) && (asset.kind === 'video' || asset.kind === 'image') && !this.queuedFaces.has(mediaId)) {
      this.queuedFaces.set(mediaId, this.markFacesPending(mediaId));
    }
    // queued, and not finished until analyze() says so: if the project closes first, the next open queues it again
    mkdirSync(this.paths.analysisPending(mediaId), { recursive: true });
    const place = { taken: false };
    this.queuedAnalyses.set(mediaId, [...(this.queuedAnalyses.get(mediaId) ?? []), place]);
    return () => {
      if (place.taken) return;
      place.taken = true;
      const left = (this.queuedAnalyses.get(mediaId) ?? []).filter((p) => p !== place);
      if (left.length) {
        // another place in the queue still brings this media's analysis
        this.queuedAnalyses.set(mediaId, left);
        return;
      }
      this.queuedAnalyses.delete(mediaId);
      const token = this.queuedFaces.get(mediaId);
      this.queuedFaces.delete(mediaId);
      if (token) void this.endFacesPending(mediaId, token);
      const removed = !this.project.media.some((m) => m.id === mediaId);
      if (removed) void this.endAnalysisPending(mediaId);
      const why = removed ? 'it was removed from the project' : 'the project was closed';
      if (this.analyzing.delete(mediaId)) this.emit('analysis', { mediaId, status: 'error', error: `Not analysed: ${why}.` });
    };
  }

  /** Note in .cache/faces that this process is finding faces for the media, until the job ends. Returns the job's token. */
  private markFacesPending(mediaId: string): string {
    const job = `${mediaId}-${newStepId()}`;
    liveFaceJobs.add(job);
    mkdirSync(join(this.paths.cache, 'faces'), { recursive: true });
    writeFileSync(this.paths.facesPending(mediaId), JSON.stringify({ pid: process.pid, at: Date.now(), job }));
    return job;
  }

  private readFacesMarker(mediaId: string): { pid: number; at: number; job?: string } | null {
    try {
      const m = JSON.parse(readFileSync(this.paths.facesPending(mediaId), 'utf8')) as { pid?: unknown; at?: unknown; job?: unknown };
      return typeof m.pid === 'number' && typeof m.at === 'number' ? { pid: m.pid, at: m.at, job: typeof m.job === 'string' ? m.job : undefined } : null;
    } catch {
      return null;
    }
  }

  /** Whether a running job, in another process or another store of this one, is finding faces for this media. */
  private facesPendingElsewhere(mediaId: string): boolean {
    const m = this.readFacesMarker(mediaId);
    if (!m || Date.now() - m.at > FACES_MARKER_MAX_AGE_MS) return false;
    return m.pid === process.pid ? !!m.job && liveFaceJobs.has(m.job) : processAlive(m.pid);
  }

  /** The job ended: remove its marker, unless a newer job has written its own. `keepFile` leaves it for the next open. */
  private async endFacesPending(mediaId: string, job: string, keepFile = false) {
    liveFaceJobs.delete(job);
    if (keepFile || this.readFacesMarker(mediaId)?.job !== job) return;
    await rm(this.paths.facesPending(mediaId), { force: true }).catch(() => undefined);
  }

  /** Find the faces for one media asset and publish them. Never rejects: a failure is a warning. */
  private startFaces(asset: MediaAsset, token: string): Promise<Faces | undefined> {
    const running = this.faceJobs.get(asset.id);
    const job = (async (): Promise<Faces | undefined> => {
      await running?.catch(() => undefined);
      let faces: Faces | undefined;
      let warning: string | undefined;
      try {
        faces = await detectFaces(this, asset, this.renderHost, this.closing.signal);
      } catch (e) {
        // closing the project stops the browser: leave the marker, so the next open finishes the job
        if (this.closed) {
          await this.endFacesPending(asset.id, token, true);
          return undefined;
        }
        warning = `Face detection skipped: ${(e as Error).message.split('\n')[0]}`;
        console.warn(`[lynk] ${asset.name}: ${warning}`);
      }
      const cur = this.analysis[asset.id];
      try {
        if (cur) {
          const next: Analysis = { ...cur, warnings: (cur.warnings ?? []).filter((w) => !w.startsWith('Face detection')) };
          if (faces) next.faces = faces;
          else delete next.faces;
          if (warning) next.warnings!.push(warning);
          if (!next.warnings!.length) delete next.warnings;
          await writeAtomic(this.paths.analysis(asset.id), JSON.stringify(next, null, 2));
          this.analysis[asset.id] = next;
        }
      } catch (e) {
        console.warn(`[lynk] ${asset.name}: could not save the faces: ${(e as Error).message}`);
      } finally {
        await this.endFacesPending(asset.id, token);
      }
      if (!this.closed) this.emit('analysis', { mediaId: asset.id, status: 'faces' });
      return faces;
    })();
    this.faceJobs.set(asset.id, job);
    void job.finally(() => { if (this.faceJobs.get(asset.id) === job) this.faceJobs.delete(asset.id); });
    return job;
  }

  /**
   * The faces of a media asset, once they exist. Resolves with undefined, and never hangs, when there are
   * none: detection is off, failed, or the media has no picture. It waits for faces this store is finding,
   * for media still waiting for or in its analysis, and for faces another process is finding (its marker
   * in .cache/faces), which are read from disk once written. It waits at most `timeoutMs` (default: see
   * facesWaitMs, minutes and more for long media), then logs a warning and goes on without them.
   */
  async faces(mediaId: string, opts: { timeoutMs?: number } = {}): Promise<Faces | undefined> {
    if (!this.faceJobs.has(mediaId) && this.analysis[mediaId]?.faces) return this.analysis[mediaId].faces;
    const asset = this.project.media.find((m) => m.id === mediaId);
    const limit = opts.timeoutMs ?? facesWaitMs(asset);
    const deadline = Date.now() + limit;
    const giveUp = (why: string) => {
      console.warn(`[lynk] faces for ${asset?.name ?? mediaId}: ${why} after ${Math.round(limit / 1000)} s; going on without them`);
      return undefined;
    };
    for (;;) {
      const job = this.faceJobs.get(mediaId);
      if (job) {
        const left = deadline - Date.now();
        if (!Number.isFinite(left)) return job;
        let timer: NodeJS.Timeout | undefined;
        const timedOut = Symbol('timeout');
        const r = await Promise.race([job, new Promise<typeof timedOut>((done) => { timer = setTimeout(() => done(timedOut), Math.max(0, left)); })]);
        clearTimeout(timer);
        return r === timedOut ? giveUp('detection is still running') : r;
      }
      // the marker first: a process removes it after it has written the faces
      const pending = this.facesPendingElsewhere(mediaId) || (this.analyzing.has(mediaId) && facesWanted(undefined));
      if (this.analysis[mediaId]?.faces) return this.analysis[mediaId].faces;
      try {
        const a = AnalysisSchema.parse(JSON.parse(await readFile(this.paths.analysis(mediaId), 'utf8')));
        if (a.faces) {
          this.analysis[mediaId] = a;
          return a.faces;
        }
      } catch { /* not analysed (yet) */ }
      if (!pending || this.closed) return undefined;
      if (Date.now() > deadline) return giveUp('they are still being found');
      await sleep(100);
    }
  }

  /** Wait for the faces the ops read, for media whose faces are still being found; null when the ops read none. */
  private facesFor(ops: readonly (Op | OpInput)[]): Promise<unknown> | null {
    const needs = ops.map(clipsNeedingFaces).filter((x) => x !== null);
    if (!needs.length) return null;
    const clipMedia = new Map<string, string>();
    for (const t of this.project.tracks) for (const c of t.clips) if ('mediaId' in c) clipMedia.set(c.id, c.mediaId);
    for (const op of ops as { op?: unknown; clip?: { id?: unknown; mediaId?: unknown } }[]) {
      if (op.op === 'clip.add' && typeof op.clip?.id === 'string' && typeof op.clip.mediaId === 'string') clipMedia.set(op.clip.id, op.clip.mediaId);
    }
    const ids = new Set<string>();
    for (const n of needs) {
      const known = n === 'track' ? [] : n.map((c) => clipMedia.get(c));
      // a clip it cannot tell (a whole track, a clip added without an id): every picture in the project
      if (n === 'track' || known.some((m) => m === undefined)) for (const m of this.project.media) if (m.kind === 'video' || m.kind === 'image') ids.add(m.id);
      for (const m of known) if (m) ids.add(m);
    }
    return Promise.all([...ids].map((id) => this.faces(id)));
  }

  /**
   * Finish face detection a stopped process left unfinished (its marker is still in .cache/faces). The
   * studio server calls this when it opens a project.
   */
  resumeFaces() {
    if (process.env.LYNK_FACES === '0') return;
    let files: string[] = [];
    try {
      files = readdirSync(join(this.paths.cache, 'faces'));
    } catch {
      return;
    }
    for (const f of files) {
      const id = f.replace(/\.pending$/, '');
      if (f === id || this.faceJobs.has(id) || this.facesPendingElsewhere(id)) continue;
      const asset = this.project.media.find((m) => m.id === id);
      if (!asset || !this.analysis[id] || this.analysis[id].faces) {
        rmSync(this.paths.facesPending(id), { force: true });
        continue;
      }
      void this.startFaces(asset, this.markFacesPending(id));
    }
  }

  async saveTranscript(mediaId: string, transcript: Transcript, source = 'transcribe'): Promise<void> {
    const t = TranscriptSchema.parse({ ...transcript, mediaId });
    await this.serial(async () => {
      await mkdir(this.paths.transcripts, { recursive: true });
      const path = this.paths.transcript(mediaId);
      this.sideFiles.set(path, { sig: await writeAtomic(path, transcriptText(t)), mediaId });
      this.transcripts[mediaId] = t;
      this.emitChange('ops', source, [mediaId]);
    });
  }

  /** Set the plan or advance the step. Kept in memory and mirrored to .cache/progress.json; not undoable. */
  setProgress(p: Omit<Progress, 'source'>, source: string): Progress {
    const parsed = ProgressSchema.safeParse({ ...p, source });
    if (!parsed.success) {
      throw new ProgressError('INVALID', parsed.error.issues.map((i) => `${i.path.join('.') || 'progress'}: ${i.message}`).join('; '),
        'Send 1 to 12 non-empty steps of at most 80 characters, current as a whole number of 0 or more, and etaSeconds (if any) as whole seconds of at most 86400.');
    }
    const progress = parsed.data;
    const n = progress.steps.length;
    if (progress.current > n || (!progress.done && progress.current >= n)) {
      throw new ProgressError(
        'PROGRESS_STEP_OUT_OF_RANGE',
        `current is ${progress.current} but there are only ${n} steps (the last index is ${n - 1}).`,
        'Send current as a 0-based index of a step, or pass done: true when the last step is finished.',
      );
    }
    if (progress.done) progress.current = n;
    // Strictly increasing, so a repeated identical report still counts as a new update.
    const at = Math.max(Date.now(), (this.progressAt ?? 0) + 1);
    this.progress = progress;
    this.progressAt = at;
    mkdirSync(this.paths.cache, { recursive: true });
    const tmp = `${this.paths.progress}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ progress, at }));
    renameRetrySync(tmp, this.paths.progress);
    this.emit('progress', { progress, at });
    return progress;
  }

  /**
   * A long tool is still running: report the open plan again, unchanged, so its time moves on and the
   * studio does not take the silence for a stop. Returns false when there is no open plan.
   */
  heartbeat(): boolean {
    this.syncProgress();
    const p = this.progress;
    if (!p || p.done || p.stopped) return false;
    const { source, ...rest } = p;
    this.setProgress(rest, source);
    return true;
  }

  /** The work ended before the plan was done: the plan ends as stopped, not done. False when no plan is open. */
  stopProgress(): boolean {
    this.syncProgress();
    const p = this.progress;
    if (!p || p.done || p.stopped) return false;
    const { source, ...rest } = p;
    this.setProgress({ ...rest, stopped: true }, source);
    return true;
  }

  clearProgress(): void {
    if (this.progress === null && !existsSync(this.paths.progress)) return;
    this.progress = null;
    this.progressAt = null;
    rmSync(this.paths.progress, { force: true });
    this.emit('progress', { progress: null, at: Date.now() });
  }

  /**
   * Pick up progress written by another process (CLI while the studio is open). Emits when the
   * content or its timestamp changed, so a repeated report (a heartbeat) refreshes `progressAt`.
   * A missing file means cleared; a corrupt or half-written one keeps the last good value.
   */
  syncProgress(): void {
    let next: Progress | null = null;
    let at: number | null = null;
    try {
      const raw = JSON.parse(readFileSync(this.paths.progress, 'utf8')) as { progress?: unknown; at?: unknown };
      const parsed = ProgressSchema.safeParse(raw.progress);
      if (!parsed.success) return;
      next = parsed.data;
      at = typeof raw.at === 'number' ? raw.at : 0;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    if (JSON.stringify(next) === JSON.stringify(this.progress) && at === this.progressAt) return;
    this.progress = next;
    this.progressAt = at;
    this.emit('progress', { progress: next, at: at ?? Date.now() });
  }

  /** Add a line to the activity log; every store watching the folder (the studio's too) then emits 'activity'. */
  recordActivity(e: ActivityEntry): void {
    appendActivity(this.paths.activity, e);
  }

  /**
   * Emit the activity lines written since the last look. The log is read whole and its tail compared
   * with the last entry seen (id and status), so a rewrite that dropped old lines does not repeat any.
   */
  private syncActivity() {
    if (this.closed) return;
    const all = readActivity(this.paths.activity, 400);
    const last = this.lastActivity;
    let from = 0;
    if (last) {
      const i = all.findLastIndex((e) => e.id === last.id && e.status === last.status && e.at === last.at);
      from = i >= 0 ? i + 1 : all.findIndex((e) => e.at > last.at);
      if (from < 0) from = all.length;
    }
    const fresh = all.slice(from);
    if (all.length) this.lastActivity = all[all.length - 1];
    if (fresh.length) this.emit('activity', fresh);
  }

  /** Watch project.json for edits made by other processes (CLI, agents, text editors). */
  watch() {
    if (this.watcher) return;
    let timer: NodeJS.Timeout | null = null;
    this.watcher = watch(this.dir, { persistent: false }, (_ev, file) => {
      if (file !== 'project.json') return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void this.serial(async () => {
          // our own write: the file is still exactly what this store wrote
          if (this.lastWrittenRevision === this.project.revision && sameSig(await fileSig(this.paths.project), this.projectSig)) return false;
          return this.reloadFromDisk();
        });
      }, 120);
    });
    // Progress is not in project.json; agents in other processes write .cache/progress.json.
    mkdirSync(this.paths.cache, { recursive: true });
    this.syncProgress();
    // what is in the log now is old news: only lines written from here on are emitted
    const seen = readActivity(this.paths.activity, 1);
    this.lastActivity = seen[0] ?? null;
    this.cacheWatcher = watch(this.paths.cache, { persistent: false }, (_ev, file) => {
      if (file === 'progress.json') this.syncProgress();
      else if (file === 'activity.jsonl') this.syncActivity();
    });
    // Transcripts are not in project.json either: another process (`lynk transcribe`, MCP) writes them here.
    mkdirSync(this.paths.transcripts, { recursive: true });
    this.transcriptsWatcher = watch(this.paths.transcripts, { persistent: false }, (_ev, file) => {
      const name = file ? basename(String(file)) : '';
      if (!name.endsWith('.json')) return;
      const id = name.slice(0, -'.json'.length);
      clearTimeout(this.transcriptTimers.get(id));
      this.transcriptTimers.set(id, setTimeout(() => {
        this.transcriptTimers.delete(id);
        void this.serial(() => this.reloadTranscript(id));
      }, 120));
    });
    // Windows reports a removed folder as an error; unheard it would end the process
    this.transcriptsWatcher.on('error', () => { this.transcriptsWatcher?.close(); this.transcriptsWatcher = null; });
  }

  /** Take a transcript another process wrote (or removed); its own writes are the text it holds and change nothing. */
  private async reloadTranscript(mediaId: string): Promise<boolean> {
    if (this.closed) return false;
    let text: string | null = null;
    try {
      text = await readFile(this.paths.transcript(mediaId), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    const held = this.transcripts[mediaId];
    if (text === null) {
      if (!held) return false;
      const { [mediaId]: _gone, ...rest } = this.transcripts;
      this.transcripts = rest;
    } else {
      if (held && transcriptText(held) === text) return false;
      let t: Transcript;
      try {
        t = TranscriptSchema.parse({ ...JSON.parse(text), mediaId });
      } catch {
        return false; // half-written or not a transcript: the next write is seen again
      }
      if (held && JSON.stringify(held) === JSON.stringify(t)) return false;
      this.transcripts = { ...this.transcripts, [mediaId]: t };
    }
    this.emitChange('reload', 'disk', [mediaId]);
    return true;
  }

  async customFonts(): Promise<{ family: string; file: string }[]> {
    if (!existsSync(this.paths.fonts)) return [];
    return (await readdir(this.paths.fonts))
      .filter((f) => /\.(ttf|otf|woff2?)$/i.test(f))
      .map((f) => ({ family: basename(f, extname(f)), file: f }));
  }

  /**
   * Stop watching, stop the analyses running in this store, and close the project's render pages and
   * faces page (and the browsers once no project uses them). The store is closed when this returns;
   * the promise resolves once the analyses' and face jobs' FFmpeg processes have exited and the pages are closed.
   */
  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.closing.abort(new Error('The project was closed.'));
    }
    const pages = closeRenderSession(this);
    this.watcher?.close();
    this.watcher = null;
    this.cacheWatcher?.close();
    this.cacheWatcher = null;
    this.transcriptsWatcher?.close();
    this.transcriptsWatcher = null;
    for (const t of this.transcriptTimers.values()) clearTimeout(t);
    this.transcriptTimers.clear();
    this.removeAllListeners();
    return Promise.allSettled([pages, ...this.runningAnalyses, ...this.faceJobs.values()]).then(() => undefined);
  }
}
