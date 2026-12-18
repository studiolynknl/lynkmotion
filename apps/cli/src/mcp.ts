/**
 * `lynk mcp`: Lynk Motion as MCP tools. An agent reads the project with
 * get_context, edits with apply_ops (atomic JSON ops), looks at the result
 * with render_frame / render_contact_sheet, and exports.
 *
 * Started without a folder (the Connect dialog's config), the agent asks the person which project to
 * work on before it touches one: a tool that takes a project refuses without it and names the project
 * open in the studio, and get_context without it lists that one and the recent ones. The folder `lynk mcp`
 * was started with, or a project the agent created, needs no asking. The in-app assistant is not
 * affected: it always works on its own open project (see assistant/loop.ts).
 */
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { randomBytes } from 'node:crypto';
import { closeRenderers, type ProjectStore } from '@lynkmotion/engine';
import { activityLabel } from './activity-label.ts';
import { classifyClient, cleanName, clientsDir, PRESENCE_REFRESH_MS, removePresence, writePresence } from './clients.ts';
import { Workspace } from './actions.ts';
import { currentProjectFile, projectName, readCurrentProject, readRecentProjects, settingsFile } from './current.ts';
import { INSTRUCTIONS, runTool, TOOLS, type ToolContext, type ToolDef, type ToolResult } from './tools.ts';
import { VERSION } from './version.ts';

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** A tool's result as MCP content: its images first, then its text. */
function toMcp(r: ToolResult): { content: Content[]; isError?: boolean } {
  const content: Content[] = [
    ...(r.images ?? []).map((img) => ({ type: 'image' as const, data: img.png.toString('base64'), mimeType: 'image/png' })),
    ...(r.text !== undefined ? [{ type: 'text' as const, text: r.text }] : []),
  ];
  return r.isError ? { content, isError: true } : { content };
}

/** The refusal of a tool called without a project: ask her first, naming the project open in the studio. */
export function askWhichProject(open: string | null): string {
  return open
    ? `Ask the person which project to edit. Open in the studio: ${projectName(open)} (${open}). Then pass project: '${open}'`
    : "Ask the person which project to edit. No project is open in the studio. Then pass project: '<folder>' (get_context lists the recent projects)";
}

/** get_context without a project: what the agent needs to ask her, the open project and the recent ones. */
export function projectChoice(open: string | null, recent: string[]): string {
  const others = recent.filter((d) => d !== open);
  return [
    "No project chosen. Ask the person which project to edit, then pass project: '<folder>' to every tool.",
    `Open in the studio: ${open ? `${projectName(open)} (${open})` : 'none'}`,
    others.length ? `Recent projects:\n${others.map((d) => `- ${projectName(d)} (${d})`).join('\n')}` : 'Recent projects: none',
  ].join('\n');
}

/**
 * runTool, with a 'start' line in the project's activity log before and a 'done' or 'error' line after, so
 * the studio can say what the AI app is doing. No line without a project (nothing to show it in), and none
 * for report_progress (the plan has its own place). A log that cannot be written never fails the call.
 */
async function runLogged(t: ToolDef, ctx: ToolContext, args: unknown, defaultDir: string | undefined): Promise<ToolResult> {
  if (t.name === 'report_progress') return runTool(t, ctx, args, true);
  let store: ProjectStore | undefined;
  try {
    const dir = (args as { project?: string } | undefined)?.project || defaultDir;
    if (dir) store = await ctx.open(dir);
  } catch {
    // the tool itself reports a project that cannot be opened
  }
  if (!store) return runTool(t, ctx, args, true);
  const id = randomBytes(4).toString('hex');
  const base = {
    id,
    app: ctx.client?.app ?? 'other',
    name: ctx.client?.label ?? 'AI-app',
    tool: t.name,
    label: activityLabel(t.name, args, store),
  } as const;
  const record = (status: 'start' | 'done' | 'error') => {
    try {
      store.recordActivity({ ...base, at: Date.now(), status });
    } catch {
      // see above
    }
  };
  record('start');
  const r = await runTool(t, ctx, args, true);
  record(r.isError ? 'error' : 'done');
  return r;
}

export function createMcpServer(opts: { project?: string } = {}) {
  // a long-lived process: its projects run their background work (noise removal, beats)
  const ws = new Workspace(opts.project ? resolve(opts.project) : undefined, { background: true });
  // the folder `lynk mcp` was started with, or the project the agent created: chosen, so no need to ask
  let defaultDir = ws.defaultDir;
  const ctx: ToolContext = {
    source: 'mcp',
    open: (dir) => ws.open(dir || defaultDir),
    created(s) {
      ws.adopt(s);
      defaultDir = s.dir;
    },
  };
  const server = new McpServer({ name: 'lynk-motion', version: VERSION }, { instructions: INSTRUCTIONS });

  // every tool of the shared table (the in-app assistant gets the same ones, see tools.ts)
  for (const t of TOOLS) {
    const takesProject = 'project' in t.input.shape;
    server.registerTool(t.name, { description: t.description, inputSchema: t.input.shape }, async (a: unknown) => {
      if (takesProject && !defaultDir && !(a as { project?: string }).project) {
        // read on every call: Claude starts this server long before she opens a project
        const open = readCurrentProject(currentProjectFile());
        if (t.name === 'get_context') return toMcp({ text: projectChoice(open, readRecentProjects(settingsFile())) });
        return toMcp({ text: askWhichProject(open), isError: true });
      }
      return toMcp(await runLogged(t, ctx, a, defaultDir));
    });
  }

  // note who connected once the handshake is done; the studio shows it. The note is refreshed while this
  // process runs: one not refreshed is left by a process that was killed, even if its pid is in use again.
  const presenceDir = clientsDir();
  let refresh: NodeJS.Timeout | undefined;
  server.server.oninitialized = () => {
    const name = server.server.getClientVersion()?.name ?? '';
    const { app, label } = classifyClient(name);
    ctx.client = { app, label };
    const at = Date.now();
    const presence = { app, name: cleanName(name), label, pid: process.pid, at, since: at };
    writePresence(presenceDir, presence);
    clearInterval(refresh);
    refresh = setInterval(() => writePresence(presenceDir, { ...presence, at: Date.now() }), PRESENCE_REFRESH_MS);
    refresh.unref();
  };

  const close = server.close.bind(server);
  server.close = async () => {
    clearInterval(refresh);
    removePresence(presenceDir, process.pid);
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
  // once: server.close closes the transport, which fires onclose again
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await server.close();
    await closeRenderers();
    process.exit(0);
  };
  transport.onclose = () => { void shutdown(); };
  process.stdin.on('end', () => { void shutdown(); });
  await server.connect(transport);
}
