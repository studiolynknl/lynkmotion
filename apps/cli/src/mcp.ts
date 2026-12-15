/**
 * `lynk mcp`: Lynk Motion as MCP tools. An agent reads the project with
 * get_context, edits with apply_ops (atomic JSON ops), looks at the result
 * with render_frame / render_contact_sheet, and exports.
 */
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { MAX_ETA_SECONDS, referenceMarkdown } from '@lynkmotion/core';
import { closeRenderers, ProjectStore } from '@lynkmotion/engine';
import {
  applyOpsAction, contextAction, cutoutAction, exportAction, formatOpError, frameAction, importAction,
  presetsAction, progressAction, providersAction, sheetAction, transcribeAction, Workspace,
} from './actions.ts';
import { currentProjectFile, readCurrentProject } from './current.ts';
import { VERSION } from './version.ts';

const INSTRUCTIONS = `Lynk Motion edits short social videos as data.
Workflow: get_context (ids, times, transcript, silences) → apply_ops (atomic JSON ops; see get_reference section "ops") → render_frame or render_contact_sheet to check → export.
Call report_progress with all your steps before your first edit, again after each step, and with done: true at the end; the person watches these steps in the studio.
The context lists "Notes from the person" (markers of kind "note"): act on each one, then remove it with the marker.remove op.
Times are seconds on the timeline (snapped to frames). Track 0 is the bottom layer. A failed batch changes nothing and returns the failing op index, a code and a hint.
Every tool takes an optional "project" folder; without it the folder \`lynk mcp\` was started with is used, else the project open in the Lynk Motion studio.`;

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

const text = (t: string): { content: Content[] } => ({ content: [{ type: 'text', text: t }] });
const json = (v: unknown) => text(JSON.stringify(v, null, 2));

/** Errors become tool results the model can read and act on, not protocol errors. */
function tool<A>(fn: (args: A) => Promise<{ content: Content[]; isError?: boolean }>) {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      return { content: [{ type: 'text' as const, text: `Error: ${(e as Error).message}` }], isError: true };
    }
  };
}

const project = z.string().optional().describe('Project folder. Default: the folder the server was started with (or the last created project), else the project open in the Lynk Motion studio.');
const time = z.union([z.number(), z.string()]).describe('Seconds (1.5) or a timecode ("00:00:01:15", "0:01.5").');

export function createMcpServer(opts: { project?: string } = {}) {
  const ws = new Workspace(opts.project ? resolve(opts.project) : undefined);
  let defaultDir = ws.defaultDir;
  // read on every call: Claude starts this server long before she opens a project
  const openInStudio = () => {
    const dir = readCurrentProject(currentProjectFile());
    if (!dir) throw new Error('No project is open in Lynk Motion. Ask the person to open a project in Lynk Motion (or run `lynk studio <folder>`), or pass a project folder.');
    return dir;
  };
  const open = (dir?: string) => ws.open(dir ?? defaultDir ?? openInStudio());
  const server = new McpServer({ name: 'lynk-motion', version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool('create_project', {
    description: 'Create a project folder (default 1080×1920 9:16 @ 30 fps) and make it the default project.',
    inputSchema: {
      dir: z.string().describe('Folder to create.'),
      name: z.string().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      fps: z.number().positive().optional(),
    },
  }, tool(async (a: { dir: string; name?: string; width?: number; height?: number; fps?: number }) => {
    const s = await ProjectStore.init(a.dir, a);
    ws.adopt(s);
    defaultDir = s.dir;
    return text(`Created ${s.project.name} in ${s.dir}. Tracks: ${s.project.tracks.map((t) => `${t.id} (${t.name}, ${t.kind})`).join(', ')}. Next: import_media.`);
  }));

  server.registerTool('get_context', {
    description: 'Compact Markdown overview: settings, tracks and clips (ids, timecodes, source ranges, text), the transcript on the timeline as sentences with word ids, silences, scene changes and available presets. Read this before editing.',
    inputSchema: {
      project,
      words: z.boolean().optional().describe('Also list every timeline word with its id and time (for word-level cuts and caption fixes).'),
      catalogue: z.boolean().optional().describe('Include presets, templates, fonts and scenes (default true).'),
    },
  }, tool(async (a: { project?: string; words?: boolean; catalogue?: boolean }) => text(contextAction(await open(a.project), { words: a.words, catalogue: a.catalogue }))));

  server.registerTool('get_project', {
    description: 'The full project.json (exact values of every field).',
    inputSchema: { project },
  }, tool(async (a: { project?: string }) => json((await open(a.project)).project)));

  server.registerTool('get_reference', {
    description: 'Reference generated from the schemas: "ops" (every operation and its fields, error codes), "clips" (clip types), "project" (file format, styles, keyframes), "presets" (animations, text/caption styles, templates, 3D scenes, fonts).',
    inputSchema: { section: z.enum(['ops', 'clips', 'project', 'presets']).optional() },
  }, tool(async (a: { section?: 'ops' | 'clips' | 'project' | 'presets' }) => text(referenceMarkdown(a.section))));

  server.registerTool('apply_ops', {
    description: 'Apply a batch of edit operations atomically (all or nothing; one undo step). Example: [{"op":"clip.add","trackId":"t_…","clip":{"type":"text","text":"3 tips","start":0,"duration":2,"style":{"preset":"bold-pop"},"animations":[{"preset":"popIn"}]}}, {"op":"timeline.removeSilences","minDuration":0.4}]. See get_reference("ops").',
    inputSchema: {
      project,
      ops: z.array(z.record(z.string(), z.unknown())).min(1).describe('Operations, each with an "op" name.'),
    },
  }, tool(async (a: { project?: string; ops: Record<string, unknown>[] }) => {
    const r = await applyOpsAction(await open(a.project), a.ops, 'mcp');
    if (!r.ok) return { content: [{ type: 'text', text: `${formatOpError(r.error)}\n\n${JSON.stringify({ ok: false, error: r.error }, null, 2)}` }], isError: true };
    return json(r);
  }));

  for (const kind of ['undo', 'redo'] as const) {
    server.registerTool(kind, {
      description: kind === 'undo' ? 'Undo the last batch (shared history with the studio and CLI).' : 'Redo the last undone batch.',
      inputSchema: { project },
    }, tool(async (a: { project?: string }) => {
      const s = await open(a.project);
      const done = await s[kind]('mcp');
      return done ? text(`${kind === 'undo' ? 'Undone' : 'Redone'}; revision ${s.project.revision}.`) : { ...text(`Nothing to ${kind}.`), isError: true };
    }));
  }

  server.registerTool('import_media', {
    description: 'Copy video/audio/image files into the project, probe and analyse them (silences, scene changes, loudness). Returns media ids for clips.',
    inputSchema: {
      project,
      files: z.array(z.string()).min(1).describe('Absolute file paths.'),
      analyze: z.boolean().optional().describe('Default true.'),
    },
  }, tool(async (a: { project?: string; files: string[]; analyze?: boolean }) => json(await importAction(await open(a.project), a.files, { analyze: a.analyze, source: 'mcp' }))));

  server.registerTool('transcribe', {
    description: 'Word-level transcript for a media id (or "all"). Providers: whisper (local), openai, deepgram, elevenlabs; or import a .srt/.vtt/.json with "from". Then use captions.generate and timeline.removeWords.',
    inputSchema: {
      project,
      mediaId: z.string(),
      provider: z.string().optional(),
      language: z.string().optional().describe('e.g. "en", "nl".'),
      from: z.string().optional().describe('Path of an existing subtitle/transcript file to import.'),
      force: z.boolean().optional().describe('Replace an existing transcript. Without it, media that already has one is refused ("all" skips it), so hand corrections are kept.'),
    },
  }, tool(async (a: { project?: string; mediaId: string; provider?: string; language?: string; from?: string; force?: boolean }) => json(await transcribeAction(await open(a.project), a.mediaId, { ...a, source: 'mcp' }))));

  server.registerTool('render_frame', {
    description: 'Render the frame at a time exactly as the export will look, returned as a PNG image.',
    inputSchema: { project, time, width: z.number().int().positive().max(2160).optional().describe('Image width (default 720 or less).') },
  }, tool(async (a: { project?: string; time: number | string; width?: number }) => {
    const png = await frameAction(await open(a.project), a.time, a.width);
    return { content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }, { type: 'text', text: `Frame at ${a.time}.` }] };
  }));

  server.registerTool('render_contact_sheet', {
    description: 'A grid of frames with timecodes (default 12 evenly spaced) to review pacing, captions and layout of the whole edit in one image.',
    inputSchema: {
      project,
      times: z.array(time).optional(),
      count: z.number().int().min(1).max(48).optional(),
      columns: z.number().int().min(1).max(12).optional(),
      cellWidth: z.number().int().min(64).max(640).optional(),
    },
  }, tool(async (a: { project?: string; times?: (number | string)[]; count?: number; columns?: number; cellWidth?: number }) => {
    const png = await sheetAction(await open(a.project), a);
    return { content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] };
  }));

  server.registerTool('export', {
    description: 'Render and encode an H.264 MP4 tuned for a platform (smallest file at high quality). Returns file, size, bitrate and warnings.',
    inputSchema: {
      project,
      preset: z.string().optional().describe('tiktok, instagram-reels, instagram-feed, youtube-shorts, youtube, linkedin, x, whatsapp, custom (see list_presets). Default tiktok.'),
      quality: z.enum(['small', 'balanced', 'high']).optional(),
      targetSizeMB: z.number().positive().optional().describe('Two-pass encode to hit this size.'),
      out: z.string().optional().describe('Output path (default: exports/).'),
      range: z.object({ start: z.number().min(0), end: z.number().positive() }).optional(),
    },
  }, tool(async (a: { project?: string; preset?: string; quality?: 'small' | 'balanced' | 'high'; targetSizeMB?: number; out?: string; range?: { start: number; end: number } }) => {
    const r = await exportAction(await open(a.project), { preset: a.preset ?? 'tiktok', quality: a.quality, targetSizeMB: a.targetSizeMB, out: a.out ? resolve(a.out) : undefined, range: a.range });
    return json({ file: r.file, sizeMB: +(r.size / 1048576).toFixed(2), duration: r.duration, bitrateKbps: r.bitrateKbps, width: r.width, height: r.height, fps: r.fps, preset: r.preset, warnings: r.warnings });
  }));

  server.registerTool('report_progress', {
    description: 'Tell the person what you are about to do. Call once with all steps before your first edit, then after each step.',
    inputSchema: {
      project,
      steps: z.array(z.string().min(1).max(80)).min(1).max(12).optional().describe('Your plan: 1 to 12 short step names, each at most 80 characters. Required on the first call and for new work after a finished plan; later calls of the same plan may leave it out.'),
      current: z.number().int().min(0).describe('0-based index of the step you are on now.'),
      done: z.boolean().optional().describe('Set true when everything is finished.'),
      etaSeconds: z.number().int().min(0).max(MAX_ETA_SECONDS).optional().describe('Rough seconds left, if you know (at most 86400).'),
    },
  }, tool(async (a: { project?: string; steps?: string[]; current: number; done?: boolean; etaSeconds?: number }) => json(progressAction(await open(a.project), a, 'mcp'))));

  server.registerTool('list_presets', {
    description: 'Export platform presets and quality levels, plus configured transcription and cut-out providers.',
    inputSchema: {},
  }, tool(async () => json({ ...presetsAction(), providers: await providersAction() })));

  server.registerTool('cutout', {
    description: 'Cut out the subject (person/product) of an image (remove.bg) or video (Replicate matting → green screen + chroma key). Imports the result and explains how to place it.',
    inputSchema: { project, mediaId: z.string(), provider: z.enum(['removebg', 'replicate']).optional() },
  }, tool(async (a: { project?: string; mediaId: string; provider?: string }) => json(await cutoutAction(await open(a.project), a.mediaId, a.provider, 'mcp'))));

  const close = server.close.bind(server);
  server.close = async () => {
    await close();
    await ws.close();
  };
  return server;
}

export async function runMcpStdio(dir?: string) {
  // stdout carries the protocol: route stray logs to stderr.
  console.log = (...args: unknown[]) => console.error(...args);
  const server = createMcpServer({ project: dir });
  const transport = new StdioServerTransport();
  const shutdown = async () => {
    await server.close();
    await closeRenderers();
    process.exit(0);
  };
  transport.onclose = () => { void shutdown(); };
  process.stdin.on('end', () => { void shutdown(); });
  await server.connect(transport);
}
