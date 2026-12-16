import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { closeRenderers, ProjectStore } from '@lynkmotion/engine';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { createMcpServer } from '../src/mcp.ts';
import { assistantTools } from '../src/tools.ts';

afterAll(async () => { await closeRenderers(); });

type TextContent = { type: 'text'; text: string };

describe('MCP server', () => {
  it('lists the editing tools and applies ops atomically', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'MCP reel', width: 540, height: 960 });
    const server = createMcpServer({ project: dir });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);

    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const name of ['get_context', 'get_project', 'get_reference', 'apply_ops', 'undo', 'redo', 'import_media', 'transcribe', 'render_frame', 'render_contact_sheet', 'export', 'list_presets', 'cutout', 'create_project']) {
      expect(tools).toContain(name);
    }

    const ctx = await client.callTool({ name: 'get_context', arguments: {} });
    expect((ctx.content as TextContent[])[0].text).toContain('MCP reel');

    const project = JSON.parse((await client.callTool({ name: 'get_project', arguments: {} }) as { content: TextContent[] }).content[0].text);
    const ok = await client.callTool({ name: 'apply_ops', arguments: { ops: [{ op: 'clip.add', trackId: project.tracks[1].id, clip: { type: 'text', text: 'Agent text', start: 0, duration: 2 } }] } });
    expect(ok.isError).toBeFalsy();
    expect((ok.content as TextContent[])[0].text).toMatch(/c_[a-z0-9]{8}/);

    const bad = await client.callTool({ name: 'apply_ops', arguments: { ops: [{ op: 'project.update', name: 'X' }, { op: 'clip.remove', id: 'c_missing' }] } });
    expect(bad.isError).toBe(true);
    const text = (bad.content as TextContent[])[0].text;
    expect(text).toContain('NOT_FOUND');
    expect(text).toContain('"opIndex": 1');

    const frame = await client.callTool({ name: 'render_frame', arguments: { time: 1 } });
    const img = (frame.content as { type: string; mimeType?: string; data?: string }[]).find((c) => c.type === 'image');
    expect(img?.mimeType).toBe('image/png');
    expect(Buffer.from(img!.data!, 'base64').subarray(1, 4).toString()).toBe('PNG');

    const undo = await client.callTool({ name: 'undo', arguments: {} });
    expect(undo.isError).toBeFalsy();
    const after = JSON.parse((await client.callTool({ name: 'get_project', arguments: {} }) as { content: TextContent[] }).content[0].text);
    expect(after.tracks[1].clips).toHaveLength(0);
    await client.close();
  });

  it('MCP and the assistant list the same tools, minus create_project', async () => {
    const server = createMcpServer({ project: tempDir() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const mcp = (await client.listTools()).tools;
    const assistant = assistantTools();
    expect(assistant.map((t) => t.name).sort()).toEqual(mcp.map((t) => t.name).filter((n) => n !== 'create_project').sort());
    expect(mcp.map((t) => t.name)).toContain('create_project');
    // export included: she may ask the assistant to export
    expect(assistant.map((t) => t.name)).toContain('export');
    // the same descriptions; the assistant edits the open project only, so its tools take no project folder
    for (const t of assistant) {
      const m = mcp.find((x) => x.name === t.name)!;
      expect(t.description).toBe(m.description);
      expect(Object.keys(t.input.shape)).not.toContain('project');
      expect(Object.keys(t.input.shape).sort()).toEqual(Object.keys(m.inputSchema.properties ?? {}).filter((k) => k !== 'project').sort());
    }
    await client.close();
  });

  it('keeps the tool names, descriptions, schemas and instructions Claude Desktop already uses', async () => {
    const server = createMcpServer({ project: tempDir() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const before = JSON.parse(readFileSync(join(import.meta.dirname, 'mcp-tools.snapshot.json'), 'utf8')) as { instructions: string; tools: unknown[] };
    expect(client.getInstructions()).toBe(before.instructions);
    expect((await client.listTools()).tools).toEqual(before.tools);
    await client.close();
  });

  it('runs over stdio as `lynk mcp <dir>`', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Stdio reel' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [resolve(import.meta.dirname, '..', 'bin', 'lynk.mjs'), 'mcp', dir], stderr: 'pipe' });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    expect(tools.length).toBeGreaterThanOrEqual(14);
    const ctx = await client.callTool({ name: 'get_context', arguments: {} });
    expect((ctx.content as TextContent[])[0].text).toContain('Stdio reel');
    await client.close();
  });

  it('instructions name report_progress in the workflow and say to act on notes, then remove them', async () => {
    const server = createMcpServer({ project: tempDir() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toMatch(/report_progress[^\n]*before your first edit/);
    expect(instructions).toMatch(/Notes from the person[^\n]*marker\.remove/);
    const ops = (await client.callTool({ name: 'get_reference', arguments: { section: 'ops' } }) as { content: TextContent[] }).content[0].text;
    const markerAdd = ops.slice(ops.indexOf('## `marker.add`'), ops.indexOf('## `marker.remove`'));
    expect(markerAdd).toContain('marker.remove');
    await client.close();
  });

  it('report_progress sets steps then advances current', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Progress' });
    const server = createMcpServer({ project: dir });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const t = (await client.listTools()).tools.find((x) => x.name === 'report_progress');
    expect(t?.description).toBe('Tell the person what you are about to do. Call once with all steps before your first edit, then after each step.');

    const noPlan = await client.callTool({ name: 'report_progress', arguments: { current: 0 } });
    expect(noPlan.isError).toBe(true);
    const first = await client.callTool({ name: 'report_progress', arguments: { steps: ['Cut', 'Captions', 'Export'], current: 0 } });
    expect(first.isError).toBeFalsy();
    const next = await client.callTool({ name: 'report_progress', arguments: { current: 1, etaSeconds: 30 } });
    expect(JSON.parse((next.content as TextContent[])[0].text)).toMatchObject({ steps: ['Cut', 'Captions', 'Export'], current: 1, done: false, etaSeconds: 30, source: 'mcp' });
    const over = await client.callTool({ name: 'report_progress', arguments: { current: 3 } });
    expect(over.isError).toBe(true);
    expect((over.content as TextContent[])[0].text).toContain('PROGRESS_STEP_OUT_OF_RANGE');
    const done = await client.callTool({ name: 'report_progress', arguments: { current: 2, done: true } });
    expect(JSON.parse((done.content as TextContent[])[0].text).done).toBe(true);
    // a finished plan is not reused: new work needs its own steps
    const stale = await client.callTool({ name: 'report_progress', arguments: { current: 0 } });
    expect(stale.isError).toBe(true);
    expect((stale.content as TextContent[])[0].text).toContain('PROGRESS_PLAN_DONE');
    expect((stale.content as TextContent[])[0].text).toContain('hint: Send steps');
    // the same "done" again, without steps, changes nothing (an agent that repeats its last report)
    const at = (await ProjectStore.open(dir)).progressAt;
    const again = await client.callTool({ name: 'report_progress', arguments: { current: 2, done: true } });
    expect(again.isError).toBeFalsy();
    expect(JSON.parse((again.content as TextContent[])[0].text)).toMatchObject({ steps: ['Cut', 'Captions', 'Export'], done: true });
    expect((await ProjectStore.open(dir)).progressAt).toBe(at);
    const fresh = await client.callTool({ name: 'report_progress', arguments: { steps: ['Music'], current: 0 } });
    expect(JSON.parse((fresh.content as TextContent[])[0].text)).toMatchObject({ steps: ['Music'], current: 0, done: false });
    const eta = await client.callTool({ name: 'report_progress', arguments: { current: 0, etaSeconds: 86_401 } });
    expect(eta.isError).toBe(true);
    await server.close();
  });
});
