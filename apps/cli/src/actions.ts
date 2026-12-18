/**
 * The actions behind every interface (CLI, MCP, studio HTTP API), so an agent
 * and a person get exactly the same behaviour and the same messages.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  checkIntegrity, generateContext, OpFailure, parseTime, ProgressError, projectDuration, validateProject,
  type ApplyResult, type ContextOptions, type OpError, type OpInput, type Progress, type SilenceReport,
} from '@lynkmotion/core';
import {
  CUTOUT_PROVIDERS, cutoutMedia, exportProject, PLATFORM_PRESETS, ProjectStore, QUALITY_LEVELS, renderContactSheet, renderStill,
  TRANSCRIPTION_PROVIDERS, transcribeMedia, type ExportOptions, type ExportProgress, type ExportResult, type RenderRoutes,
} from '@lynkmotion/engine';

/** Render pages reuse the studio server when one is running in this process. */
export type RenderHost = { routes: RenderRoutes; baseUrl: string } | undefined;

/** Opened projects, one store per folder (stores keep undo history and locks straight). */
export class Workspace {
  private stores = new Map<string, Promise<ProjectStore>>();

  /** `background`: a long-lived process (`lynk mcp`), whose stores start noise removal and the beat backfill. */
  constructor(readonly defaultDir?: string, private readonly opts: { background?: boolean } = {}) {}

  resolveDir(dir?: string): string {
    const d = dir ?? this.defaultDir;
    if (!d) throw new Error('No project given. Pass a project folder (create one with `lynk init <folder>` or the create_project tool).');
    return resolve(d);
  }

  async open(dir?: string): Promise<ProjectStore> {
    const abs = this.resolveDir(dir);
    let s = this.stores.get(abs);
    if (!s) {
      s = ProjectStore.open(abs, { background: this.opts.background });
      this.stores.set(abs, s);
      s.catch(() => this.stores.delete(abs));
    }
    const store = await s;
    // Another process (studio, CLI, a text editor) may have changed the project; in turn with this
    // store's edits, as another tool call may be editing now.
    await store.refresh();
    return store;
  }

  adopt(store: ProjectStore) {
    this.stores.set(store.dir, Promise.resolve(store));
  }

  /** Close the open projects; resolves once their analyses have stopped and their pages and browsers are closed. */
  async close() {
    for (const s of this.stores.values()) {
      try { await (await s).close(); } catch { /* ignore */ }
    }
    this.stores.clear();
  }
}

/** Accepts `[op, …]`, `{ "ops": [op, …] }` or a single op object. */
export function parseOpsInput(input: unknown): OpInput[] {
  let v = input;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch (e) {
      throw new Error(`Ops are not valid JSON: ${(e as Error).message}`);
    }
  }
  if (Array.isArray(v)) return v as OpInput[];
  if (v && typeof v === 'object') {
    if (Array.isArray((v as { ops?: unknown }).ops)) return (v as { ops: OpInput[] }).ops;
    if (typeof (v as { op?: unknown }).op === 'string') return [v as OpInput];
  }
  throw new Error('Expected a JSON array of ops, {"ops": [...]}, or one op object.');
}

export function formatOpError(e: OpError): string {
  return [
    `✗ op ${e.opIndex}${e.op ? ` (${e.op})` : ''} failed: ${e.code}${e.path ? ` at ${e.path}` : ''}`,
    `  ${e.message}`,
    e.hint ? `  hint: ${e.hint}` : '',
    '  Nothing was applied (batches are atomic).',
  ].filter(Boolean).join('\n');
}

export type OpsOutcome =
  | { ok: true; revision: number; created: string[]; warnings: string[]; silences?: SilenceReport; duration: number }
  | { ok: false; error: OpError };

export async function applyOpsAction(store: ProjectStore, ops: unknown, source: string): Promise<OpsOutcome> {
  const r: ApplyResult = await store.apply(parseOpsInput(ops), { source });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, revision: store.project.revision, created: r.created, warnings: r.warnings, ...(r.silences ? { silences: r.silences } : {}), duration: projectDuration(store.project) };
}

export function contextAction(store: ProjectStore, opts: ContextOptions = {}): string {
  return generateContext(store.project, { transcripts: store.transcripts, analysis: store.analysis }, opts);
}

export async function importAction(store: ProjectStore, files: string[], opts: { analyze?: boolean; copy?: boolean; faces?: boolean; source?: string } = {}) {
  const out = [];
  for (const f of files) {
    const asset = await store.importMedia(f, { analyze: opts.analyze, copy: opts.copy, faces: opts.faces, source: opts.source });
    const a = store.analysis[asset.id];
    const faces = a?.faces ? Math.max(0, ...a.faces.frames.map((fr) => fr.faces.length)) : undefined;
    out.push({ ...asset, analysis: a ? { silences: a.silences?.length ?? 0, scenes: a.scenes?.length ?? 0, loudness: a.loudness?.integrated, faces, warnings: a.warnings } : undefined });
  }
  return out;
}

export interface TranscribeResult { mediaId: string; provider: string; language?: string; words: number; preview: string; skipped?: boolean }

/** Transcribe one media id, or "all" (which skips media that already has a transcript unless forced). */
export async function transcribeAction(store: ProjectStore, mediaId: string, opts: { provider?: string; language?: string; from?: string; model?: string; force?: boolean; source?: string } = {}): Promise<TranscribeResult[]> {
  const ids = mediaId === 'all'
    ? store.project.media.filter((m) => m.probe.hasAudio && m.kind !== 'image').map((m) => m.id)
    : [mediaId];
  if (!ids.length) throw new Error('No media with audio to transcribe.');
  const results: TranscribeResult[] = [];
  for (const id of ids) {
    const existing = store.transcripts[id];
    if (mediaId === 'all' && existing && !opts.force) {
      results.push({ mediaId: id, provider: existing.provider, language: existing.language, words: existing.words.length, preview: existing.words.slice(0, 20).map((w) => w.text).join(' '), skipped: true });
      continue;
    }
    const t = await transcribeMedia(store, id, opts);
    results.push({ mediaId: id, provider: t.provider, language: t.language, words: t.words.length, preview: t.words.slice(0, 20).map((w) => w.text).join(' ') });
  }
  return results;
}

export function timeArg(store: ProjectStore, t: string | number): number {
  const v = parseTime(t, store.project.settings.fps);
  const dur = projectDuration(store.project);
  if (v < 0 || (dur > 0 && v > dur)) throw new Error(`Time ${t} is outside the timeline (0–${dur.toFixed(2)}s).`);
  return v;
}

export function frameAction(store: ProjectStore, t: string | number, width?: number, host?: RenderHost): Promise<Buffer> {
  return renderStill(store, timeArg(store, t), { width }, host);
}

export function sheetAction(store: ProjectStore, opts: { times?: (string | number)[]; count?: number; cellWidth?: number; columns?: number } = {}, host?: RenderHost): Promise<Buffer> {
  const dur = projectDuration(store.project);
  if (dur <= 0) throw new Error('The timeline is empty.');
  const n = opts.count ?? 12;
  const times = opts.times?.length ? opts.times.map((t) => timeArg(store, t)) : Array.from({ length: n }, (_, i) => (dur * (i + 0.5)) / n);
  return renderContactSheet(store, times, { cellWidth: opts.cellWidth, columns: opts.columns }, host);
}

export function exportAction(store: ProjectStore, opts: ExportOptions, onProgress?: (p: ExportProgress) => void, host?: RenderHost): Promise<ExportResult> {
  return exportProject(store, opts, onProgress, host);
}

export async function cutoutAction(store: ProjectStore, mediaId: string, provider?: string, source?: string) {
  return cutoutMedia(store, mediaId, provider, { source });
}

/** Validate project.json as written on disk (schema + timeline invariants). */
export async function validateAction(dir: string): Promise<{ ok: boolean; errors: { path: string; message: string; hint?: string }[]; warnings: string[] }> {
  const file = join(resolve(dir), 'project.json');
  if (!existsSync(file)) return { ok: false, errors: [{ path: '', message: `No project.json in ${resolve(dir)}.` }], warnings: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    return { ok: false, errors: [{ path: '', message: `project.json is not valid JSON: ${(e as Error).message}` }], warnings: [] };
  }
  const v = validateProject(raw);
  if (!v.ok) return { ok: false, errors: v.errors, warnings: [] };
  try {
    checkIntegrity(v.value);
  } catch (e) {
    if (e instanceof OpFailure) return { ok: false, errors: [{ path: e.path ?? '', message: `${e.code}: ${e.message}`, hint: e.hint }], warnings: [] };
    throw e;
  }
  const warnings: string[] = [];
  for (const m of v.value.media) {
    const p = m.path.startsWith('/') ? m.path : join(resolve(dir), m.path);
    if (!existsSync(p)) warnings.push(`Media ${m.id} is missing on disk: ${m.path}`);
  }
  return { ok: true, errors: [], warnings };
}

export function presetsAction() {
  return {
    platforms: Object.entries(PLATFORM_PRESETS).map(([id, p]) => ({ id, ...p })),
    quality: Object.entries(QUALITY_LEVELS).map(([id, q]) => ({ id, ...q })),
  };
}

export async function providersAction() {
  const transcription = await Promise.all(Object.values(TRANSCRIPTION_PROVIDERS).map(async (p) => ({ name: p.name, description: p.description, requires: p.requires, available: await p.available() })));
  const cutout = Object.values(CUTOUT_PROVIDERS).map((p) => ({ name: p.name, description: p.description, requires: p.requires, kinds: p.kinds, available: p.requires.split(',').every((v) => !!process.env[v.trim()]) }));
  return { transcription, cutout };
}

/**
 * Announce a plan or advance the current step. The first call needs `steps`; later calls may send
 * only `current` and/or `done` and keep the steps already announced, while that plan is not done.
 */
export function progressAction(
  store: ProjectStore,
  a: { steps?: string[]; current: number; done?: boolean; etaSeconds?: number },
  source: string,
): Progress {
  store.syncProgress();
  // the same "done" once more (an agent repeating its last report) changes nothing
  if (!a.steps && store.progress?.done && a.done) return store.progress;
  if (!a.steps && store.progress?.done) {
    throw new ProgressError('PROGRESS_PLAN_DONE', 'The last plan is already finished, so its steps are not reused.', 'Send steps (a list of short step names) for the new work you are starting.');
  }
  const steps = a.steps ?? store.progress?.steps;
  if (!steps) {
    throw new ProgressError('PROGRESS_NO_STEPS', 'No plan has been announced yet, so there are no steps to advance.', 'Send steps (a list of short step names) with your first progress call.');
  }
  return store.setProgress({ steps, current: a.current, done: a.done ?? false, etaSeconds: a.etaSeconds }, source);
}

/**
 * Where `lynk ops` reads its ops from. With no ops argument and no --file it reads stdin, which on a
 * terminal would wait for typing that never ends: that case is "usage" instead.
 */
export function opsInputSource(opsArg: string | undefined, file: string | undefined, stdinIsTTY: boolean): 'file' | 'stdin' | 'arg' | 'usage' {
  if (file) return 'file';
  if (opsArg === '-') return 'stdin';
  if (opsArg) return 'arg';
  return stdinIsTTY ? 'usage' : 'stdin';
}
