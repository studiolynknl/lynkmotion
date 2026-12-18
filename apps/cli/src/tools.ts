/**
 * One table of tools for both AI paths: the MCP server (`lynk mcp`, for Claude Desktop and other agent
 * apps) registers every entry, and the in-app assistant gets every entry but `create_project` (its project
 * is already open). A tool runs the same shared action either way, so an agent outside the app and the
 * assistant inside it get the same behaviour and the same messages.
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve, win32 } from 'node:path';
import { z } from 'zod';
import { MAX_ETA_SECONDS, parseTime, referenceMarkdown } from '@lynkmotion/core';
import { ProjectStore, type AiApp } from '@lynkmotion/engine';
import {
  applyOpsAction, contextAction, cutoutAction, exportAction, formatOpError, frameAction, importAction,
  presetsAction, progressAction, providersAction, sheetAction, transcribeAction, type RenderHost,
} from './actions.ts';

/** The lines of the MCP instructions that hold for any agent, the in-app assistant too. */
export const WORKFLOW = [
  'Lynk Motion edits short social videos as data.',
  'Workflow: get_context (ids, times, transcript, silences) → apply_ops (atomic JSON ops; see get_reference section "ops") → render_frame or render_contact_sheet to check → export.',
  'Call report_progress with all your steps before your first edit, again after each step, and with done: true at the end; the person watches these steps in the studio.',
  'The context lists "Notes from the person" (markers of kind "note"): act on each one, then remove it with the marker.remove op.',
  'Use scene cuts and beats from the context to place cuts on natural moments; music clips can dip under speech with clip.update and set: { duckUnderSpeech: -12 }.',
  'Times are seconds on the timeline (snapped to frames). Track 0 is the bottom layer. A failed batch changes nothing and returns the failing op index, a code and a hint.',
];

/** The MCP server's instructions: the workflow, and which project a tool works on. */
export const INSTRUCTIONS = [
  ...WORKFLOW,
  'Every tool that works on a project takes a "project" folder. Ask the person which project to edit before your first edit, then pass its folder with every call; get_context without a project names the project open in the Lynk Motion studio and the recent ones, so you can ask. A call without a project uses the folder `lynk mcp` was started with, or the project you created; with neither, it refuses and names the open project.',
].join('\n');

/** What a tool returned: text, PNG images, and whether it failed (the model reads the text and tries again). */
export interface ToolResult {
  text?: string;
  images?: { png: Buffer }[];
  isError?: boolean;
}

/** Where and for whom a tool runs. */
export interface ToolContext {
  /** The project for a tool's `project` argument (the assistant has none: its own project). */
  open(dir?: string): Promise<ProjectStore>;
  /** Who edits: 'mcp' or 'assistant'. */
  source: string;
  /** Render pages reuse the studio server when the tool runs in its process. */
  host?: RenderHost;
  /** Stops an export (the assistant's stop); other tools finish what they started. */
  signal?: AbortSignal;
  /** The widest image a tool may return (the assistant's: 540 px). */
  maxImageWidth?: number;
  /** The most characters of text a result should hold (the assistant's): get_context fits its spoken text to it. */
  maxTextChars?: number;
  /** How often a long tool reports the open plan again (default HEARTBEAT_MS). */
  heartbeatMs?: number;
  /** A project was created (create_project): the MCP server makes it its default. */
  created?(store: ProjectStore): void;
  /** The AI app on the other end of the MCP connection, once it has said hello. */
  client?: { app: AiApp; label: string };
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  input: z.ZodObject<S>;
  /** Runs for minutes (transcribe, cutout, export): it reports the open plan again while it runs. */
  long?: boolean;
  run(ctx: ToolContext, input: z.infer<z.ZodObject<S>>): Promise<ToolResult>;
}

/** How often a long tool refreshes `progressAt`: well inside the studio's 30 s and 120 s windows. */
export const HEARTBEAT_MS = 10_000;

/** The widest image the in-app assistant gets from render_frame and render_contact_sheet. */
export const ASSISTANT_IMAGE_WIDTH = 540;

function tool<S extends z.ZodRawShape>(def: Omit<ToolDef<S>, 'input'> & { input: S }): ToolDef {
  return { ...def, input: z.object(def.input) } as unknown as ToolDef;
}

const text = (t: string): ToolResult => ({ text: t });
const json = (v: unknown) => text(JSON.stringify(v, null, 2));

const project = z.string().optional().describe('Project folder. Ask the person which project to edit, then pass its folder. Default: the folder the server was started with (or the last created project); otherwise required.');
const time = z.union([z.number(), z.string()]).describe('Seconds (1.5) or a timecode ("00:00:01:15", "0:01.5").');

/** Report the open plan again every `ms` while `fn` runs, so a long tool does not look like a stop. */
async function withHeartbeat<T>(store: ProjectStore, ctx: ToolContext, fn: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => {
    try {
      store.heartbeat();
    } catch { /* a report that cannot be written now is tried again next time */ }
  }, ctx.heartbeatMs ?? HEARTBEAT_MS);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

/**
 * Where an export goes. The assistant's export always goes into the project's exports/ folder: its `out`
 * is a file name there (a folder inside it is fine). An absolute path, or one that leads out of the
 * folder with `..`, is refused, since text in her footage reaches the model and could ask for any file.
 * From MCP, an absolute path is used as given, `~` is the home folder, and a relative path is read
 * against the project's exports/ folder (the MCP process's own working folder is wherever the AI app
 * started it).
 */
function exportOut(store: ProjectStore, ctx: ToolContext, out: string | undefined): string | undefined {
  if (!out) return undefined;
  if (ctx.source !== 'assistant') {
    const home = out === '~' || /^~[\\/]/.test(out) ? resolve(homedir(), out.slice(2)) : undefined;
    return home ?? resolve(store.paths.exports, out);
  }
  const exports = resolve(store.paths.exports);
  const file = resolve(exports, out);
  const inside = relative(exports, file);
  if (isAbsolute(out) || win32.isAbsolute(out) || !inside || inside.startsWith('..') || isAbsolute(inside)) {
    throw new Error(`out "${out}" leads outside the project's exports folder, where every export goes. Give a file name, such as "reel.mp4".`);
  }
  // a folder inside exports/ is made when it is not there yet
  mkdirSync(dirname(file), { recursive: true });
  return file;
}

/** Contact sheet cells narrow enough for the whole sheet to fit `max` px (8 px between and around them). */
function sheetCells(store: ProjectStore, a: { columns?: number; cellWidth?: number }, max?: number) {
  const { width, height } = store.project.settings;
  const columns = a.columns ?? (height > width ? 6 : 4);
  const cellWidth = a.cellWidth ?? (height > width ? 180 : 320);
  if (!max) return { columns: a.columns, cellWidth: a.cellWidth };
  return { columns, cellWidth: Math.max(16, Math.min(cellWidth, Math.floor((max - (columns + 1) * 8) / columns))) };
}

export const TOOLS: ToolDef[] = [
  tool({
    name: 'create_project',
    description: 'Create a project folder (default 1080×1920 9:16 @ 30 fps) and make it the default project.',
    input: {
      dir: z.string().describe('Folder to create.'),
      name: z.string().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      fps: z.number().positive().optional(),
    },
    async run(ctx, a) {
      // only `lynk mcp` offers this tool: a long-lived process, so the project runs its background work
      const s = await ProjectStore.init(a.dir, { ...a, background: true });
      ctx.created?.(s);
      return text(`Created ${s.project.name} in ${s.dir}. Tracks: ${s.project.tracks.map((t) => `${t.id} (${t.name}, ${t.kind})`).join(', ')}. Next: import_media.`);
    },
  }),

  tool({
    name: 'get_context',
    description: 'Compact Markdown overview: settings, tracks and clips (ids, timecodes, source ranges, text), the transcript on the timeline as sentences with word ids, silences, scene changes and available presets. Read this before editing.',
    input: {
      project,
      words: z.boolean().optional().describe('Also list every timeline word with its id and time (for word-level cuts and caption fixes).'),
      catalogue: z.boolean().optional().describe('Include presets, templates, fonts and scenes (default true).'),
      from: time.optional().describe('Only the spoken text and silences from this time on: seconds (1.5) or a timecode ("00:00:01:15", "0:01.5"). Default: the start.'),
      to: time.optional().describe('Only the spoken text and silences before this time. Default: the end.'),
    },
    async run(ctx, a) {
      const s = await ctx.open(a.project);
      const fps = s.project.settings.fps;
      return text(contextAction(s, {
        words: a.words, catalogue: a.catalogue, maxChars: ctx.maxTextChars,
        from: a.from === undefined ? undefined : parseTime(a.from, fps), to: a.to === undefined ? undefined : parseTime(a.to, fps),
      }));
    },
  }),

  tool({
    name: 'get_project',
    description: 'The full project.json (exact values of every field).',
    input: { project },
    run: async (ctx, a) => json((await ctx.open(a.project)).project),
  }),

  tool({
    name: 'get_reference',
    description: 'Reference generated from the schemas: "ops" (every operation and its fields, error codes), "clips" (clip types), "project" (file format, styles, keyframes), "presets" (animations, text/caption styles, templates, 3D scenes, fonts).',
    input: { section: z.enum(['ops', 'clips', 'project', 'presets']).optional() },
    run: async (_ctx, a) => text(referenceMarkdown(a.section)),
  }),

  tool({
    name: 'apply_ops',
    description: 'Apply a batch of edit operations atomically (all or nothing; one undo step). Example: [{"op":"clip.add","trackId":"t_…","clip":{"type":"text","text":"3 tips","start":0,"duration":2,"style":{"preset":"bold-pop"},"animations":[{"preset":"popIn"}]}}, {"op":"timeline.removeSilences","minDuration":0.4}]. See get_reference("ops").',
    input: {
      project,
      ops: z.array(z.record(z.string(), z.unknown())).min(1).describe('Operations, each with an "op" name.'),
    },
    async run(ctx, a) {
      const r = await applyOpsAction(await ctx.open(a.project), a.ops, ctx.source);
      if (!r.ok) return { text: `${formatOpError(r.error)}\n\n${JSON.stringify({ ok: false, error: r.error }, null, 2)}`, isError: true };
      return json(r);
    },
  }),

  ...(['undo', 'redo'] as const).map((kind) => tool({
    name: kind,
    description: kind === 'undo' ? 'Undo the last batch (shared history with the studio and CLI).' : 'Redo the last undone batch.',
    input: { project },
    async run(ctx, a) {
      const s = await ctx.open(a.project);
      const done = await s[kind](ctx.source);
      return done ? text(`${kind === 'undo' ? 'Undone' : 'Redone'}; revision ${s.project.revision}.`) : { text: `Nothing to ${kind}.`, isError: true };
    },
  })),

  tool({
    name: 'import_media',
    description: 'Copy video/audio/image files into the project, probe and analyse them (silences, scene changes, loudness). Returns media ids for clips.',
    input: {
      project,
      files: z.array(z.string()).min(1).describe('Absolute file paths.'),
      analyze: z.boolean().optional().describe('Default true.'),
    },
    run: async (ctx, a) => json(await importAction(await ctx.open(a.project), a.files, { analyze: a.analyze, source: ctx.source })),
  }),

  tool({
    name: 'transcribe',
    description: 'Word-level transcript for a media id (or "all"). Providers: whisper (local), openai, deepgram, elevenlabs; or import a .srt/.vtt/.json with "from". Then use captions.generate and timeline.removeWords.',
    long: true,
    input: {
      project,
      mediaId: z.string(),
      provider: z.string().optional(),
      language: z.string().optional().describe('e.g. "en", "nl".'),
      from: z.string().optional().describe('Path of an existing subtitle/transcript file to import.'),
      force: z.boolean().optional().describe('Replace an existing transcript. Without it, media that already has one is refused ("all" skips it), so hand corrections are kept.'),
    },
    async run(ctx, a) {
      const s = await ctx.open(a.project);
      return json(await withHeartbeat(s, ctx, () => transcribeAction(s, a.mediaId, { provider: a.provider, language: a.language, from: a.from, force: a.force, source: ctx.source })));
    },
  }),

  tool({
    name: 'render_frame',
    description: 'Render the frame at a time exactly as the export will look, returned as a PNG image.',
    input: { project, time, width: z.number().int().positive().max(2160).optional().describe('Image width (default 720 or less).') },
    async run(ctx, a) {
      const s = await ctx.open(a.project);
      const max = ctx.maxImageWidth;
      const width = max ? Math.min(a.width ?? max, max, s.project.settings.width) : a.width;
      const png = await frameAction(s, a.time, width, ctx.host);
      return { images: [{ png }], text: `Frame at ${a.time}.` };
    },
  }),

  tool({
    name: 'render_contact_sheet',
    description: 'A grid of frames with timecodes (default 12 evenly spaced) to review pacing, captions and layout of the whole edit in one image.',
    input: {
      project,
      times: z.array(time).optional(),
      count: z.number().int().min(1).max(48).optional(),
      columns: z.number().int().min(1).max(12).optional(),
      cellWidth: z.number().int().min(64).max(640).optional(),
    },
    async run(ctx, a) {
      const s = await ctx.open(a.project);
      const png = await sheetAction(s, { times: a.times, count: a.count, ...sheetCells(s, a, ctx.maxImageWidth) }, ctx.host);
      return { images: [{ png }] };
    },
  }),

  tool({
    name: 'export',
    description: 'Render and encode an H.264 MP4 tuned for a platform (smallest file at high quality). Returns file, size, bitrate and warnings.',
    long: true,
    input: {
      project,
      preset: z.string().optional().describe('tiktok, instagram-reels, instagram-feed, youtube-shorts, youtube, linkedin, x, whatsapp, custom (see list_presets). Default tiktok.'),
      quality: z.enum(['small', 'balanced', 'high']).optional(),
      targetSizeMB: z.number().positive().optional().describe('Two-pass encode to hit this size.'),
      out: z.string().optional().describe('Output .mp4 path (default: a file in the project\'s exports/ folder). A relative path is read from that folder, ~ is your home folder, and missing folders are created.'),
      range: z.object({ start: z.number().min(0), end: z.number().positive() }).optional(),
    },
    async run(ctx, a) {
      const s = await ctx.open(a.project);
      const out = exportOut(s, ctx, a.out);
      const r = await withHeartbeat(s, ctx, () => exportAction(s, {
        preset: a.preset ?? 'tiktok', quality: a.quality, targetSizeMB: a.targetSizeMB, out, range: a.range, signal: ctx.signal,
      }, undefined, ctx.host));
      return json({ file: r.file, sizeMB: +(r.size / 1048576).toFixed(2), duration: r.duration, bitrateKbps: r.bitrateKbps, width: r.width, height: r.height, fps: r.fps, preset: r.preset, warnings: r.warnings });
    },
  }),

  tool({
    name: 'report_progress',
    description: 'Tell the person what you are about to do. Call once with all steps before your first edit, then after each step.',
    input: {
      project,
      steps: z.array(z.string().min(1).max(80)).min(1).max(12).optional().describe('Your plan: 1 to 12 short step names, each at most 80 characters. Required on the first call and for new work after a finished plan; later calls of the same plan may leave it out.'),
      current: z.number().int().min(0).describe('0-based index of the step you are on now.'),
      done: z.boolean().optional().describe('Set true when everything is finished.'),
      etaSeconds: z.number().int().min(0).max(MAX_ETA_SECONDS).optional().describe('Rough seconds left, if you know (at most 86400).'),
    },
    run: async (ctx, a) => json(progressAction(await ctx.open(a.project), { steps: a.steps, current: a.current, done: a.done, etaSeconds: a.etaSeconds }, ctx.source)),
  }),

  tool({
    name: 'list_presets',
    description: 'Export platform presets and quality levels, plus configured transcription and cut-out providers.',
    input: {},
    run: async () => json({ ...presetsAction(), providers: await providersAction() }),
  }),

  tool({
    name: 'cutout',
    description: 'Cut out the subject (person/product) of an image (remove.bg) or video (Replicate matting → green screen + chroma key). Imports the result and explains how to place it.',
    long: true,
    input: { project, mediaId: z.string(), provider: z.enum(['removebg', 'replicate']).optional() },
    async run(ctx, a) {
      const s = await ctx.open(a.project);
      return json(await withHeartbeat(s, ctx, () => cutoutAction(s, a.mediaId, a.provider, ctx.source)));
    },
  }),
];

/**
 * The assistant's tools: every tool but create_project, without the `project` folder (it edits the open
 * project, never another folder). Descriptions and the other fields are the MCP server's own.
 */
export function assistantTools(): ToolDef[] {
  return TOOLS.filter((t) => t.name !== 'create_project').map((t) => (
    'project' in t.input.shape ? { ...t, input: t.input.omit({ project: true }) as ToolDef['input'] } : t
  ));
}

/**
 * Run a tool. Input that does not fit its schema and thrown errors become a result the model can read
 * and act on (`Error: …`), never an exception. `checked`: the input was validated already (MCP does).
 */
export async function runTool(t: ToolDef, ctx: ToolContext, input: unknown, checked = false): Promise<ToolResult> {
  let args = input;
  if (!checked) {
    const parsed = t.input.safeParse(input ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
      return { text: `Error: the input of ${t.name} is not valid: ${issues}`, isError: true };
    }
    args = parsed.data;
  }
  try {
    return await t.run(ctx, args as never);
  } catch (e) {
    return { text: `Error: ${(e as Error).message}`, isError: true };
  }
}
