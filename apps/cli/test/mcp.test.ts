import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { closeRenderers, getBrowser, ProjectStore } from '@lynkmotion/engine';
import { longTranscriptProject, tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';
import { contextAction } from '../src/actions.ts';
import { currentProjectFile, writeCurrentProject, clearCurrentProject } from '../src/current.ts';
import { readActivity } from '@lynkmotion/engine';
import { readPresence, clientsDir } from '../src/clients.ts';
import { createMcpServer } from '../src/mcp.ts';
import { assistantTools } from '../src/tools.ts';

// the servers started here write in the user config folder (who is connected, keys): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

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

  it('get_context over MCP stays whole on a long project; from and to ask for a part', async () => {
    // the assistant's budget is the assistant's: an agent outside the app gets the whole context, as before
    const dir = tempDir();
    const { store } = await longTranscriptProject(dir, 6000, { full: true });
    const whole = contextAction(store);
    store.close();
    const server = createMcpServer({ project: dir });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const got = await client.callTool({ name: 'get_context', arguments: {} });
    expect((got.content as TextContent[])[0].text).toBe(whole);
    expect(whole.length).toBeGreaterThan(100_000);
    const part = await client.callTool({ name: 'get_context', arguments: { from: '1:00:00', to: 3700 } });
    const text = (part.content as TextContent[])[0].text;
    expect(text).toContain('(only from 3600.00 to 3700.00)');
    expect(text.length).toBeLessThan(10_000);
    await client.close();
  });

  it('starts the background work a long-lived opener does: noise removal of "Ruis weg" clips', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Ruis' });
    const m = await s.importMedia(testMedia().music, { analyze: false });
    await s.apply([{ op: 'clip.add', trackId: s.project.tracks[2].id, clip: { type: 'audio', mediaId: m.id, start: 0, duration: 2, denoise: true } }]);
    await s.close();
    expect(existsSync(s.paths.denoised(m.id))).toBe(false);
    const server = createMcpServer({ project: dir });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    await client.callTool({ name: 'get_context', arguments: {} });
    await expect.poll(() => existsSync(s.paths.denoised(m.id)), { timeout: 20_000 }).toBe(true);
    await client.close();
    await server.close();
  });

  it('closing the server closes its projects and the browser they rendered in before it returns', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Closing reel', width: 540, height: 960 });
    await closeRenderers();
    const server = createMcpServer({ project: dir });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const frame = await client.callTool({ name: 'render_frame', arguments: { time: 0 } });
    expect(frame.isError).toBeFalsy();
    const browser = await getBrowser();
    expect(browser.isConnected()).toBe(true);
    // `lynk mcp` exits right after this (closeRenderers has nothing left to close): a browser still
    // closing would outlive it, as it does on Windows
    await server.close();
    expect(browser.isConnected()).toBe(false);
  });

  it('runs over stdio as `lynk mcp <dir>`', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Stdio reel' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [resolve(import.meta.dirname, '..', 'bin', 'lynk.mjs'), 'mcp', dir], stderr: 'pipe', env: { ...process.env } as Record<string, string> });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    expect(tools.length).toBeGreaterThanOrEqual(14);
    const ctx = await client.callTool({ name: 'get_context', arguments: {} });
    expect((ctx.content as TextContent[])[0].text).toContain('Stdio reel');
    await client.close();
  });

  it('shuts down once when stdin closes (no stack overflow on stderr)', async () => {
    const { spawn } = await import('node:child_process');
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Shutdown reel' });
    const child = spawn(process.execPath, [resolve(import.meta.dirname, '..', 'bin', 'lynk.mjs'), 'mcp', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } } };
    child.stdin.write(JSON.stringify(init) + '\n');
    await new Promise((r) => setTimeout(r, 1500));
    child.stdin.end();
    const code = await new Promise((r) => child.on('exit', r));
    expect(code).toBe(0);
    expect(err).not.toMatch(/RangeError|Maximum call stack/);
  }, 30000);

  it('export out from MCP: a relative path lands in the project\'s exports folder, ~ is the home folder, a missing folder is made', async () => {
    const dir = tempDir();
    const store = await ProjectStore.init(dir, { name: 'Out reel', width: 160, height: 120 });
    await store.apply([{ op: 'clip.add', trackId: store.project.tracks[1].id, clip: { type: 'text', text: 'Hi', start: 0, duration: 1 } }], { source: 'test' });
    store.close();
    const server = createMcpServer({ project: dir });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const home = tempDir();
    const oldHome = process.env.HOME;
    const oldProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      for (const [out, expected] of [['drafts/one.mp4', join(dir, 'exports', 'drafts', 'one.mp4')], ['~/Movies/two.mp4', join(home, 'Movies', 'two.mp4')]] as const) {
        const r = await client.callTool({ name: 'export', arguments: { preset: 'custom', quality: 'small', out, range: { start: 0, end: 0.5 } } });
        expect(r.isError, (r.content as TextContent[])[0].text).toBeFalsy();
        expect(JSON.parse((r.content as TextContent[])[0].text).file).toBe(expected);
        expect(existsSync(expected)).toBe(true);
      }
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
    }
    await client.close();
  }, 120_000);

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

  describe('activity', () => {
    const saved = process.env.LYNK_CONFIG_DIR;
    afterEach(() => { if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved; });

    it('logs a start and a done line per call, and an error line for a failed one', async () => {
      process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');
      const dir = join(tempDir(), 'p');
      const store = await ProjectStore.init(dir, { name: 'p', width: 540, height: 960 });
      const server = createMcpServer({ project: dir });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'chatgpt', version: '1' });
      await Promise.all([server.connect(a), client.connect(b)]);
      await vi.waitFor(() => expect(readPresence(clientsDir())).toHaveLength(1));

      const ops = [1, 2, 3].map((n) => ({ op: 'project.update', name: `N${n}` }));
      const ok = await client.callTool({ name: 'apply_ops', arguments: { ops } });
      expect(ok.isError).toBeFalsy();
      const log = readActivity(store.paths.activity);
      expect(log.map((e) => e.status)).toEqual(['start', 'done']);
      expect(log[0].id).toBe(log[1].id);
      expect(log[0]).toMatchObject({ app: 'chatgpt', name: 'ChatGPT', tool: 'apply_ops', label: { key: 'ops', count: 3 } });

      const bad = await client.callTool({ name: 'apply_ops', arguments: { ops: [{ op: 'clip.remove', id: 'c_missing' }] } });
      expect(bad.isError).toBe(true);
      const all = readActivity(store.paths.activity);
      expect(all.slice(2).map((e) => e.status)).toEqual(['start', 'error']);
      expect(all[2].id).toBe(all[3].id);
      expect(all[2].id).not.toBe(log[0].id);

      // the plan has its own place: report_progress writes nothing here
      await client.callTool({ name: 'report_progress', arguments: { steps: ['Cut'], current: 0 } });
      expect(readActivity(store.paths.activity)).toHaveLength(4);
      await client.close();
      await server.close();
      await store.close();
    });
  });

  describe('presence', () => {
    const saved = process.env.LYNK_CONFIG_DIR;
    afterEach(() => { if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved; });

    it('notes which AI app connected, and forgets it on close', async () => {
      process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');
      const dir = join(tempDir(), 'p');
      (await ProjectStore.init(dir, { name: 'p', width: 540, height: 960 })).close();
      const server = createMcpServer({ project: dir });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'claude-ai', version: '1' });
      await Promise.all([server.connect(a), client.connect(b)]);
      const file = join(clientsDir(), `${process.pid}.json`);
      await vi.waitFor(() => expect(existsSync(file)).toBe(true));
      expect(readPresence(clientsDir())).toMatchObject([{ app: 'claude', label: 'Claude', name: 'claude-ai', pid: process.pid }]);
      await client.close();
      await server.close();
      expect(existsSync(file)).toBe(false);
    });

    it('says every 30 s that it is still there, so the studio can tell it from a killed one', async () => {
      process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const server = createMcpServer();
        const [a, b] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'claude-ai', version: '1' });
        await Promise.all([server.connect(a), client.connect(b)]);
        const file = join(clientsDir(), `${process.pid}.json`);
        await vi.waitFor(() => expect(existsSync(file)).toBe(true));
        const first = JSON.parse(readFileSync(file, 'utf8')) as { at: number; since: number };
        expect(first.since).toBe(first.at);
        await new Promise((r) => setTimeout(r, 5));
        vi.advanceTimersByTime(30_000);
        const later = JSON.parse(readFileSync(file, 'utf8')) as { at: number; since: number };
        expect(later.at).toBeGreaterThan(first.at);
        expect(later.since).toBe(first.since);
        await client.close();
        await server.close();
        // closed: no refresh brings the file back
        vi.advanceTimersByTime(60_000);
        expect(existsSync(file)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('asks which project before it edits', () => {
    const saved = process.env.LYNK_CONFIG_DIR;
    afterEach(() => { if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved; });

    /** `lynk mcp` without a folder (the Connect dialog's config), with `name` open in the studio. */
    async function openInStudio(name: string) {
      process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');
      const dir = join(tempDir(), name);
      (await ProjectStore.init(dir, { name, width: 540, height: 960 })).close();
      writeCurrentProject(currentProjectFile(), dir);
      const server = createMcpServer();
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '0' });
      await Promise.all([server.connect(a), client.connect(b)]);
      return {
        dir: resolve(dir), client,
        // the client, the server and the stores it opened
        close: async () => { clearCurrentProject(currentProjectFile(), dir); await client.close(); await server.close(); },
      };
    }

    /** project.json as the store reads it; the store is closed again, so no watcher outlives the test. */
    async function readProject(dir: string) {
      const store = await ProjectStore.open(dir);
      try {
        return store.project;
      } finally {
        store.close();
      }
    }

    it('the instructions tell the agent to ask which project first', async () => {
      const { client, close } = await openInStudio('Mijn tuin');
      try {
        const instructions = client.getInstructions() ?? '';
        expect(instructions).toMatch(/ask the person which project[^\n]*before[^\n]*get_context without a project/i);
        expect(instructions).not.toContain('else the project open in the Lynk Motion studio');
        const apply = (await client.listTools()).tools.find((t) => t.name === 'apply_ops')!;
        expect((apply.inputSchema.properties as Record<string, { description?: string }>).project.description).toMatch(/ask the person/i);
      } finally {
        await close();
      }
    });

    it('apply_ops without a project refuses and names the open project', async () => {
      const { dir, client, close } = await openInStudio('Mijn tuin');
      try {
        const before = await readProject(dir);
        const ask = `Ask the person which project to edit. Open in the studio: Mijn tuin (${dir}). Then pass project: '${dir}'`;
        const r = await client.callTool({ name: 'apply_ops', arguments: { ops: [{ op: 'clip.add', trackId: before.tracks[1].id, clip: { type: 'text', text: 'Niet gevraagd', start: 0, duration: 2 } }] } });
        expect(r.isError).toBe(true);
        expect((r.content as TextContent[])[0].text).toBe(ask);
        expect((await readProject(dir)).revision).toBe(before.revision);
        // tools that only read ask too; get_context is how the agent finds out what to ask
        for (const [name, args] of [['get_project', {}], ['render_frame', { time: 0 }], ['undo', {}], ['report_progress', { steps: ['Knippen'], current: 0 }]] as const) {
          const refused = await client.callTool({ name, arguments: args });
          expect(refused.isError, name).toBe(true);
          expect((refused.content as TextContent[])[0].text, name).toBe(ask);
        }
        // tools that take no project are not affected
        expect((await client.callTool({ name: 'get_reference', arguments: { section: 'ops' } })).isError).toBeFalsy();
      } finally {
        await close();
      }
    });

    it('with project set it edits that project', async () => {
      const { dir, client, close } = await openInStudio('Mijn tuin');
      try {
        const project = await readProject(dir);
        const r = await client.callTool({ name: 'apply_ops', arguments: { project: dir, ops: [{ op: 'clip.add', trackId: project.tracks[1].id, clip: { type: 'text', text: 'Gevraagd', start: 0, duration: 2 } }] } });
        expect(r.isError).toBeFalsy();
        expect((await readProject(dir)).tracks[1].clips.map((c) => (c as { text?: string }).text)).toEqual(['Gevraagd']);
        // one call with the folder does not choose it for the next: each call names its project
        const again = await client.callTool({ name: 'get_project', arguments: {} });
        expect(again.isError).toBe(true);
        expect((again.content as TextContent[])[0].text).toContain('Ask the person which project to edit.');
        // another folder than the one open in the studio: the agent asked, so it is used
        const other = tempDir();
        const o = await ProjectStore.init(other, { name: 'Ander' });
        const trackId = o.project.tracks[1].id;
        o.close();
        expect((await client.callTool({ name: 'apply_ops', arguments: { project: other, ops: [{ op: 'clip.add', trackId, clip: { type: 'text', text: 'Elders', start: 0, duration: 2 } }] } })).isError).toBeFalsy();
        expect((await readProject(other)).tracks[1].clips).toHaveLength(1);
        expect((await readProject(dir)).tracks[1].clips).toHaveLength(1);
      } finally {
        await close();
      }
    });
  });
});
