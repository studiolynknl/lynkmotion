/**
 * `lynk mcp`: Lynk Motion as MCP tools. An agent reads the project with
 * get_context, edits with apply_ops (atomic JSON ops), looks at the result
 * with render_frame / render_contact_sheet, and exports.
 */
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { closeRenderers } from '@lynkmotion/engine';
import { Workspace } from './actions.ts';
import { currentProjectFile, readCurrentProject } from './current.ts';
import { INSTRUCTIONS, runTool, TOOLS, type ToolContext, type ToolResult } from './tools.ts';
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

export function createMcpServer(opts: { project?: string } = {}) {
  const ws = new Workspace(opts.project ? resolve(opts.project) : undefined);
  let defaultDir = ws.defaultDir;
  // read on every call: Claude starts this server long before she opens a project
  const openInStudio = () => {
    const dir = readCurrentProject(currentProjectFile());
    if (!dir) throw new Error('No project is open in Lynk Motion. Ask the person to open a project in Lynk Motion (or run `lynk studio <folder>`), or pass a project folder.');
    return dir;
  };
  const ctx: ToolContext = {
    source: 'mcp',
    open: (dir) => ws.open(dir ?? defaultDir ?? openInStudio()),
    created(s) {
      ws.adopt(s);
      defaultDir = s.dir;
    },
  };
  const server = new McpServer({ name: 'lynk-motion', version: VERSION }, { instructions: INSTRUCTIONS });

  // every tool of the shared table (the in-app assistant gets the same ones, see tools.ts)
  for (const t of TOOLS) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.input.shape }, async (a: unknown) => toMcp(await runTool(t, ctx, a, true)));
  }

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
