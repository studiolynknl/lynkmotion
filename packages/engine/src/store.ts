import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { renameRetry, renameRetrySync } from './fs-retry.ts';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher, type Stats } from 'node:fs';
import { appendFile, copyFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import {
  AnalysisSchema, applyOps, createProject, newId, ProgressError, ProgressSchema, ProjectSchema, TranscriptSchema,
  type Analysis, type ApplyResult, type MediaAsset, type Op, type OpInput, type Progress, type Project, type Transcript,
} from '@lynkmotion/core';
import { analyzeMedia } from './analysis.ts';
import { detectFaces } from './faces.ts';
import { probe } from './probe.ts';
import { ffmpeg } from './ffmpeg.ts';
import { mediaAbsPath, projectPaths, type ProjectPaths } from './paths.ts';

/** Image formats Chromium cannot draw; they are converted to PNG on import. */
const BROWSER_UNSAFE_IMAGE_EXT = new Set(['.tif', '.tiff']);

/**
 * The state before (undo stack) or after (redo stack) one step. `transcripts` holds only the transcripts
 * that step changed: their value then, or null when the transcript did not exist.
 */
interface Snapshot { project: Project; transcripts: Record<string, Transcript | null> }

/** .cache/undo.json. A file without this version (full transcript maps per step) is ignored. */
interface UndoFile { version: typeof UNDO_VERSION; at: number; undo: Snapshot[]; redo: Snapshot[] }
const UNDO_VERSION = 2;

export interface ChangeEvent { project: Project; source: string; revision: number; transcriptsChanged: string[]; kind: 'ops' | 'undo' | 'redo' | 'reload' }

const PROJECT_README = `# Lynk Motion project

- \`project.json\` — the timeline (edit with \`lynk ops\`, MCP \`apply_ops\` or the studio)
- \`media/\` — imported media · \`transcripts/\` — editable word-level transcripts · \`analysis/\` — silences, scenes, loudness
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
  await renameRetry(tmp, path);
  return sig;
}

function writeAtomicSync(path: string, data: string): FileSig {
  const tmp = tmpName(path);
  const fd = openSync(tmp, 'w');
  let sig: FileSig;
  try {
    writeFileSync(fd, data);
    sig = sigOf(fstatSync(fd));
  } finally {
    closeSync(fd);
  }
  renameRetrySync(tmp, path);
  return sig;
}

const UNDO_LIMIT = 100;
/** undo.json is written in the background, at most this often (ms). */
const UNDO_SAVE_INTERVAL = 1000;
/** How long an edit waits for the process that wrote the current revision to write its undo history (ms). */
const UNDO_WAIT = 2000;

/** Each step as JSON. A step does not change once it is on a stack, so it is serialized once, not on every write. */
const stepJson = new WeakMap<Snapshot, string>();
function jsonOfStep(step: Snapshot): string {
  let json = stepJson.get(step);
  if (json === undefined) stepJson.set(step, json = JSON.stringify(step));
  return json;
}

const hashOf = (text: string) => createHash('sha1').update(text).digest('hex');

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

/** Owns one project folder: loading, atomic saving, undo/redo, imports, and change events. */
export class ProjectStore extends EventEmitter {
  readonly paths: ProjectPaths;
  project!: Project;
  transcripts: Record<string, Transcript> = {};
  analysis: Record<string, Analysis> = {};
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  /** Revision the in-memory undo/redo stacks belong to. */
  private undoAt = -1;
  private watcher: FSWatcher | null = null;
  private cacheWatcher: FSWatcher | null = null;
  /** Transient agent progress. Lives in memory and in .cache/progress.json (so other processes see it), never in project.json. */
  progress: Progress | null = null;
  /** When the progress was last reported (ms since epoch, from the file); 0 if the file has no time; null when there is none. */
  progressAt: number | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Revision of project.json as this store last wrote or read it, and the file's signature then. */
  private lastWrittenRevision = -1;
  private projectSig: FileSig | null = null;
  /** undo.json as this store last wrote or read it: another signature means another process wrote it. */
  private undoSig: FileSig | null = null;
  /** The revision undo.json was written for, as last read or written here; null when there is none. */
  private undoDiskAt: number | null = null;
  /** The history in memory is newer than undo.json; a timer writes it. */
  private undoDirty = false;
  private undoTimer: NodeJS.Timeout | null = null;
  private undoSavedAt = 0;
  /** The history was dropped because undo.json was behind project.json; its writer may still be writing it. */
  private undoStale = false;
  /** Stores with a history not written yet: written on exit, and before another store of this process reads undo.json. */
  private static unsaved = new Set<ProjectStore>();
  private static exitHooked = false;
  readonly analyzing = new Set<string>();

  private constructor(readonly dir: string) {
    super();
    this.paths = projectPaths(dir);
  }

  static async init(dir: string, opts: { name?: string; width?: number; height?: number; fps?: number }): Promise<ProjectStore> {
    const abs = resolve(dir);
    if (existsSync(join(abs, 'project.json'))) throw new Error(`${abs} already contains a project.json`);
    const s = new ProjectStore(abs);
    for (const d of [abs, s.paths.media, s.paths.transcripts, s.paths.analysisDir, s.paths.scenes, s.paths.fonts, s.paths.exports]) await mkdir(d, { recursive: true });
    s.project = createProject({ name: opts.name ?? basename(abs), width: opts.width, height: opts.height, fps: opts.fps });
    s.projectSig = await writeAtomic(s.paths.project, JSON.stringify(s.project, null, 2));
    await writeFile(join(abs, 'README.md'), PROJECT_README);
    await writeFile(join(abs, '.gitignore'), '.cache/\nexports/\n.lynk.lock\n');
    s.lastWrittenRevision = s.project.revision;
    s.undoAt = s.project.revision;
    return s;
  }

  static async open(dir: string): Promise<ProjectStore> {
    const abs = resolve(dir);
    if (!existsSync(join(abs, 'project.json'))) throw new Error(`No project.json in ${abs}. Create one with \`lynk init ${dir}\`.`);
    const s = new ProjectStore(abs);
    await s.loadAll();
    await s.loadUndoState();
    s.syncProgress();
    return s;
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

  private async loadAll() {
    const { project, sig } = await this.readProjectFileText();
    this.project = project;
    this.projectSig = sig;
    this.lastWrittenRevision = this.project.revision;
    this.transcripts = {};
    this.analysis = {};
    for (const [dir, target, schema] of [[this.paths.transcripts, this.transcripts, TranscriptSchema], [this.paths.analysisDir, this.analysis, AnalysisSchema]] as const) {
      if (!existsSync(dir)) continue;
      for (const f of await readdir(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const v = (schema as typeof TranscriptSchema).parse(JSON.parse(await readFile(join(dir, f), 'utf8')));
          (target as Record<string, unknown>)[v.mediaId] = v;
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

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const h = await open(this.paths.lock, 'wx');
        await h.writeFile(String(process.pid));
        await h.close();
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        try {
          const st = await stat(this.paths.lock);
          if (Date.now() - st.mtimeMs > 15_000) await rm(this.paths.lock, { force: true });
        } catch { /* gone */ }
        if (Date.now() > deadline) throw new Error(`Project is locked (${this.paths.lock}). Remove the file if no other lynk process is running.`);
        await sleep(25);
      }
    }
    try {
      return await fn();
    } finally {
      await rm(this.paths.lock, { force: true });
    }
  }

  /** Re-read files if another process changed project.json. Returns true when something changed. */
  async reloadFromDisk(): Promise<boolean> {
    this.syncProgress();
    if (!existsSync(this.paths.project)) return false;
    let disk: Project;
    let text: string;
    try {
      ({ project: disk, text } = await this.readProjectFileText());
    } catch {
      return false;
    }
    if (disk.revision === this.project.revision && JSON.stringify(disk) === JSON.stringify(this.project)) return false;
    const source = await this.writerOf(text);
    const prev = { project: this.project, transcripts: this.transcripts };
    await this.loadAll();
    // An older file put back (git checkout, an editor) must not go back in revision: clients
    // keep the newest revision they have seen, and shared undo is keyed by revision.
    if (this.project.revision <= prev.project.revision) this.project.revision = prev.project.revision + 1;
    if (!(await this.loadUndoState())) {
      // Edited outside this store (text editor, git checkout, or a process whose history is not on disk yet):
      // make the change itself undoable here.
      const ids = [...new Set([...Object.keys(prev.transcripts), ...Object.keys(this.transcripts)])]
        .filter((id) => JSON.stringify(prev.transcripts[id]) !== JSON.stringify(this.transcripts[id]));
      this.undoStack.push({ project: structuredClone(prev.project), transcripts: Object.fromEntries(ids.map((id) => [id, prev.transcripts[id] ?? null])) });
      this.redoStack = [];
      this.undoAt = this.project.revision;
    }
    this.emitChange('reload', source, []);
    return true;
  }

  /**
   * Adopt the shared undo history when it belongs to the current revision. undo.json is read only when
   * it is not the file this store last wrote or read. Returns true when the on-disk history was adopted.
   */
  private async loadUndoState(): Promise<boolean> {
    // Another store of this process may hold a newer history than the file.
    for (const other of ProjectStore.unsaved) if (other !== this && other.paths.undo === this.paths.undo) other.flushUndo();
    const sig = await fileSig(this.paths.undo);
    if (!sameSig(sig, this.undoSig)) {
      this.undoSig = sig;
      this.undoDiskAt = null;
      try {
        const raw = JSON.parse(await readFile(this.paths.undo, 'utf8')) as Partial<UndoFile>;
        if (typeof raw.at === 'number') this.undoDiskAt = raw.at;
        // An older format (every transcript in every step) is ignored rather than adopted.
        if (raw.version === UNDO_VERSION && raw.at === this.project.revision && Array.isArray(raw.undo) && Array.isArray(raw.redo)) {
          this.undoStack = raw.undo;
          this.redoStack = raw.redo;
          this.undoAt = raw.at;
          this.undoStale = false;
          this.cancelUndoSave();
          return true;
        }
      } catch { /* no shared history yet */ }
    }
    if (this.undoAt !== this.project.revision) {
      // Our history belongs to another state of the file: it would undo the wrong thing.
      this.undoStack = [];
      this.redoStack = [];
      this.undoAt = this.project.revision;
      this.undoStale = true;
      this.cancelUndoSave();
    }
    return false;
  }

  /**
   * After loadUndoState dropped the history: when a lynk process wrote the current revision
   * (last-edit.json says so) and undo.json is still behind it, that process writes its history
   * within a second. Wait for it, rather than lose the history.
   */
  private async waitForUndoState() {
    this.undoStale = false;
    if ((this.undoDiskAt ?? -1) >= this.project.revision) return;
    try {
      const last = JSON.parse(await readFile(this.paths.lastEdit, 'utf8')) as { revision?: unknown };
      if (last.revision !== this.project.revision) return;
    } catch {
      return;
    }
    // Until then the history in memory stays: empty, or the change itself when reloadFromDisk recorded it.
    for (const deadline = Date.now() + UNDO_WAIT; Date.now() < deadline;) {
      await sleep(25);
      if (await this.loadUndoState()) return;
    }
  }

  /** Make sure undo.json matches project.json before a step changes either. */
  private async syncForEdit() {
    await this.syncFromDiskIfNewer();
    await this.loadUndoState();
    if (this.undoStale) await this.waitForUndoState();
  }

  /** Record the history as belonging to the current revision and write it to undo.json soon. */
  private saveUndoLater() {
    while (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    while (this.redoStack.length > UNDO_LIMIT) this.redoStack.shift();
    this.undoAt = this.project.revision;
    this.undoStale = false;
    this.undoDirty = true;
    ProjectStore.unsaved.add(this);
    if (!ProjectStore.exitHooked) {
      ProjectStore.exitHooked = true;
      // A CLI command ends without close(): write what is left. 'exit' allows only synchronous work.
      process.on('exit', () => { for (const s of [...ProjectStore.unsaved]) s.flushUndo(); });
    }
    if (this.undoTimer) return;
    this.undoTimer = setTimeout(() => this.flushUndo(), Math.max(0, this.undoSavedAt + UNDO_SAVE_INTERVAL - Date.now()));
    // never keeps a process alive: the exit hook writes it
    this.undoTimer.unref();
  }

  private cancelUndoSave() {
    if (this.undoTimer) clearTimeout(this.undoTimer);
    this.undoTimer = null;
    this.undoDirty = false;
    ProjectStore.unsaved.delete(this);
  }

  /** Write the history now if it changed. Synchronous, so it can run on exit and never interleaves with an edit. */
  private flushUndo() {
    const dirty = this.undoDirty;
    this.cancelUndoSave();
    if (!dirty) return;
    this.undoSavedAt = Date.now();
    // the project folder was removed (or never finished): nothing to keep a history for
    if (!existsSync(this.paths.project)) return;
    try {
      mkdirSync(this.paths.cache, { recursive: true });
      // the same JSON as JSON.stringify of an UndoFile
      const steps = (stack: Snapshot[]) => `[${stack.map(jsonOfStep).join(',')}]`;
      this.undoSig = writeAtomicSync(this.paths.undo, `{"version":${UNDO_VERSION},"at":${this.undoAt},"undo":${steps(this.undoStack)},"redo":${steps(this.redoStack)}}`);
      this.undoDiskAt = this.undoAt;
    } catch (e) {
      console.warn(`[lynk] could not save the undo history: ${(e as Error).message}`);
    }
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
  }

  private async persist(changedTranscripts: string[], source: string) {
    const text = JSON.stringify(this.project, null, 2);
    // first the writer, then the file: a watcher that sees the new file finds who wrote it
    await mkdir(this.paths.cache, { recursive: true });
    await writeAtomic(this.paths.lastEdit, JSON.stringify({ source, revision: this.project.revision, hash: hashOf(text), at: Date.now() }));
    this.projectSig = await writeAtomic(this.paths.project, text);
    this.lastWrittenRevision = this.project.revision;
    for (const id of changedTranscripts) {
      const t = this.transcripts[id];
      if (t) await writeAtomic(this.paths.transcript(id), JSON.stringify(t, null, 2));
      else await rm(this.paths.transcript(id), { force: true });
    }
  }

  /** Apply an atomic batch of ops, persist it and record it for undo. */
  apply(ops: readonly (Op | OpInput)[], meta: { source: string } = { source: 'api' }): Promise<ApplyResult> {
    return this.serial(() => this.withLock(async () => {
      await this.syncForEdit();
      const r = applyOps(this.project, ops, { transcripts: this.transcripts, analysis: this.analysis });
      if (!r.ok) return r;
      const before = this.snapshot(r.changedTranscripts);
      this.project = r.project;
      this.transcripts = r.transcripts;
      await this.persist(r.changedTranscripts, meta.source);
      this.undoStack.push(before);
      this.redoStack = [];
      this.saveUndoLater();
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
      await this.syncForEdit();
      const from = kind === 'undo' ? this.undoStack : this.redoStack;
      const to = kind === 'undo' ? this.redoStack : this.undoStack;
      const snap = from.at(-1);
      if (!snap) return false;
      // The step's own transcripts, as they are now: what the opposite stack needs to go back.
      const ids = Object.keys(snap.transcripts);
      const now = this.snapshot(ids);
      this.project = { ...snap.project, revision: this.project.revision + 1 };
      const transcripts = { ...this.transcripts };
      for (const id of ids) {
        const t = snap.transcripts[id];
        if (t) transcripts[id] = t;
        else delete transcripts[id];
      }
      this.transcripts = transcripts;
      await this.persist(ids, source);
      // The stacks change together with undoAt, so a write of undo.json in between sees one consistent history.
      from.pop();
      to.push(now);
      this.saveUndoLater();
      await appendFile(this.paths.history, JSON.stringify({ ts: new Date().toISOString(), source, revision: this.project.revision, [kind]: true }) + '\n');
      this.emitChange(kind, source, ids);
      return true;
    }));
  }

  undo(source = 'api') { return this.restore('undo', source); }
  redo(source = 'api') { return this.restore('redo', source); }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  mediaPath(asset: Pick<MediaAsset, 'path'>) {
    return mediaAbsPath(this.dir, asset);
  }

  /**
   * Copy (or reference) a file into the project, probe it, register it and analyse it. `source` says who
   * asked ('studio', 'mcp', 'cli'), so the studio can tell her own imports from an agent's; default 'import'.
   */
  async importMedia(file: string, opts: { copy?: boolean; analyze?: boolean; faces?: boolean; id?: string; name?: string; source?: string } = {}): Promise<MediaAsset> {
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
      let name = `${stem}${ext}`;
      for (let i = 2; existsSync(join(this.paths.media, name)); i++) name = `${stem}-${i}${ext}`;
      const dest = join(this.paths.media, name);
      if (convert) {
        await ffmpeg(['-v', 'error', '-y', '-i', src, '-frames:v', '1', dest]);
        info = await probe(dest);
      } else if (resolve(dest) !== src) {
        await copyFile(src, dest);
      }
      rel = relative(this.dir, dest).split('\\').join('/');
    }
    const { kind, ...p } = info;
    const asset: MediaAsset = { id: opts.id ?? newId('m'), kind, path: rel, name: opts.name ?? basename(src), probe: p };
    const r = await this.apply([{ op: 'media.add', asset }], { source: opts.source ?? 'import' });
    if (!r.ok) throw new Error(r.error.message);
    if (opts.analyze !== false) await this.analyze(asset.id, { faces: opts.faces });
    return asset;
  }

  /**
   * (Re)run analysis for a media asset and store it in analysis/<id>.json. Face detection runs
   * for video and images unless `faces` is false or LYNK_FACES=0 (an explicit `faces: true` wins);
   * `faces: "only"` reruns just that step. A failed face step leaves a warning, not an error.
   */
  async analyze(mediaId: string, opts: { faces?: boolean | 'only' } = {}): Promise<Analysis> {
    const asset = this.project.media.find((m) => m.id === mediaId);
    if (!asset) throw new Error(`Media ${mediaId} not found`);
    this.analyzing.add(mediaId);
    this.emit('analysis', { mediaId, status: 'running' });
    try {
      const prev = this.analysis[mediaId];
      const a: Analysis = opts.faces === 'only' && prev ? structuredClone(prev) : await analyzeMedia(asset, this.mediaPath(asset), {
        proxy: this.paths.proxy(mediaId), waveform: this.paths.waveform(mediaId),
        filmstrip: this.paths.filmstrip(mediaId), filmstripMeta: this.paths.filmstripMeta(mediaId),
      });
      const wantFaces = opts.faces === true || opts.faces === 'only' || (opts.faces !== false && process.env.LYNK_FACES !== '0');
      if (wantFaces && (asset.kind === 'video' || asset.kind === 'image')) {
        a.warnings = (a.warnings ?? []).filter((w) => !w.startsWith('Face detection'));
        try {
          a.faces = await detectFaces(this, asset);
        } catch (e) {
          delete a.faces;
          a.warnings.push(`Face detection skipped: ${(e as Error).message.split('\n')[0]}`);
        }
        if (!a.warnings.length) delete a.warnings;
      }
      await mkdir(this.paths.analysisDir, { recursive: true });
      await writeAtomic(this.paths.analysis(mediaId), JSON.stringify(a, null, 2));
      this.analysis[mediaId] = a;
      this.emit('analysis', { mediaId, status: 'done' });
      return a;
    } catch (e) {
      this.emit('analysis', { mediaId, status: 'error', error: (e as Error).message });
      throw e;
    } finally {
      this.analyzing.delete(mediaId);
    }
  }

  async saveTranscript(mediaId: string, transcript: Transcript, source = 'transcribe'): Promise<void> {
    const t = TranscriptSchema.parse({ ...transcript, mediaId });
    await this.serial(async () => {
      await mkdir(this.paths.transcripts, { recursive: true });
      await writeAtomic(this.paths.transcript(mediaId), JSON.stringify(t, null, 2));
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
    this.cacheWatcher = watch(this.paths.cache, { persistent: false }, (_ev, file) => {
      if (file === 'progress.json') this.syncProgress();
    });
  }

  async customFonts(): Promise<{ family: string; file: string }[]> {
    if (!existsSync(this.paths.fonts)) return [];
    return (await readdir(this.paths.fonts))
      .filter((f) => /\.(ttf|otf|woff2?)$/i.test(f))
      .map((f) => ({ family: basename(f, extname(f)), file: f }));
  }

  /** Stop watching and write the undo history that is still in memory. */
  close() {
    this.flushUndo();
    this.watcher?.close();
    this.watcher = null;
    this.cacheWatcher?.close();
    this.cacheWatcher = null;
    this.removeAllListeners();
  }
}
