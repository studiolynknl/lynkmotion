/**
 * The project open in the studio, for `lynk mcp` without a folder: the studio server (`lynk studio`, the
 * desktop app) writes a small file in the user config folder on open and clears it on close.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectStore } from '@lynkmotion/engine';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { clearCurrentProject, currentProjectFile, readCurrentProject, userConfigDir, writeCurrentProject } from '../src/current.ts';
import { createMcpServer } from '../src/mcp.ts';
import { startStudioServer } from '../src/server.ts';

type TextContent = { type: 'text'; text: string };
const LYNK = resolve(import.meta.dirname, '..', 'bin', 'lynk.mjs');

let config: string;
const saved = process.env.LYNK_CONFIG_DIR;
beforeEach(() => { config = tempDir('lynk-config-'); process.env.LYNK_CONFIG_DIR = config; });
afterEach(() => { if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved; });

async function project(name: string) {
  const dir = join(tempDir(), name);
  (await ProjectStore.init(dir, { name })).close();
  return dir;
}

async function mcp(opts: { project?: string } = {}) {
  const server = createMcpServer(opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const context = async (args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name: 'get_context', arguments: args }) as { content: TextContent[]; isError?: boolean };
    return { text: r.content[0].text, isError: !!r.isError };
  };
  return { context, close: () => client.close() };
}

describe('current project file', () => {
  it('lives in the user config folder, the same one the desktop app uses for its data', () => {
    expect(currentProjectFile()).toBe(join(config, 'current-project.json'));
    const env = { XDG_CONFIG_HOME: '/x' } as NodeJS.ProcessEnv;
    // spelled as on that platform, whatever system the test runs on
    expect(userConfigDir(env, 'linux', '/home/a')).toBe('/x/Lynk Motion');
    expect(userConfigDir({}, 'linux', '/home/a')).toBe('/home/a/.config/Lynk Motion');
    expect(userConfigDir({}, 'darwin', '/Users/a')).toBe('/Users/a/Library/Application Support/Lynk Motion');
    expect(userConfigDir({ APPDATA: 'C:\\R' }, 'win32', 'C:\\U')).toBe('C:\\R\\Lynk Motion');
  });

  it('names the open project while its process runs, and clears only its own entry', async () => {
    const a = await project('A');
    const b = await project('B');
    const file = currentProjectFile();
    expect(readCurrentProject(file)).toBeNull();
    writeCurrentProject(file, a);
    expect(readCurrentProject(file)).toBe(resolve(a));
    writeCurrentProject(file, b);
    clearCurrentProject(file, a);
    expect(readCurrentProject(file)).toBe(resolve(b));
    clearCurrentProject(file, b);
    expect(existsSync(file)).toBe(false);
  });

  it('ignores a file left by a process that is gone, or naming a folder without a project', async () => {
    const a = await project('A');
    const file = currentProjectFile();
    const dead = spawn(process.execPath, ['-e', '']);
    await new Promise((r) => dead.on('exit', r));
    mkdirSync(config, { recursive: true });
    writeFileSync(file, JSON.stringify({ dir: a, pid: dead.pid }));
    expect(readCurrentProject(file)).toBeNull();
    writeFileSync(file, JSON.stringify({ dir: tempDir(), pid: process.pid }));
    expect(readCurrentProject(file)).toBeNull();
    writeFileSync(file, '{ broken');
    expect(readCurrentProject(file)).toBeNull();
  });

  it('the studio server writes it on open and clears it on close', async () => {
    const a = await project('A');
    const file = currentProjectFile();
    const srv = await startStudioServer({ dir: a, port: 0, currentProjectFile: file });
    expect(readCurrentProject(file)).toBe(resolve(a));
    await srv.close();
    expect(readCurrentProject(file)).toBeNull();
    // without the option (tests, embedders) nothing is written
    const quiet = await startStudioServer({ dir: a, port: 0 });
    expect(existsSync(file)).toBe(false);
    await quiet.close();
  });
});

describe('lynk mcp without a project folder', () => {
  it('uses the project open in the studio', async () => {
    const a = await project('Open in de studio');
    const srv = await startStudioServer({ dir: a, port: 0, currentProjectFile: currentProjectFile() });
    const m = await mcp();
    try {
      expect((await m.context()).text).toContain('Open in de studio');
    } finally {
      await m.close();
      await srv.close();
    }
  });

  it('explicit folders keep winning: the tool argument and the folder `lynk mcp` was started with', async () => {
    const open = await project('Open');
    const other = await project('Ander');
    const started = await project('Gestart');
    const srv = await startStudioServer({ dir: open, port: 0, currentProjectFile: currentProjectFile() });
    const m = await mcp();
    const s = await mcp({ project: started });
    try {
      expect((await m.context({ project: other })).text).toContain('Ander');
      expect((await s.context()).text).toContain('Gestart');
    } finally {
      await m.close();
      await s.close();
      await srv.close();
    }
  });

  it('says in plain words that no project is open', async () => {
    const m = await mcp();
    try {
      const r = await m.context();
      expect(r.isError).toBe(true);
      expect(r.text).toContain('No project is open in Lynk Motion');
      expect(r.text).toMatch(/open a project.*or pass/i);
    } finally {
      await m.close();
    }
  });

  it('over stdio with the config from the Connect dialog (no folder in args)', async () => {
    const a = await project('Via de koppeling');
    const srv = await startStudioServer({ dir: a, port: 0, currentProjectFile: currentProjectFile() });
    const { config: c } = await (await fetch(`${srv.url}/api/agent-config`)).json() as { config: { mcpServers: { lynkmotion: { command: string; args: string[] } } } };
    const client = new Client({ name: 'claude', version: '0' });
    await client.connect(new StdioClientTransport({ ...c.mcpServers.lynkmotion, env: { ...process.env, LYNK_CONFIG_DIR: config } as Record<string, string>, stderr: 'pipe' }));
    try {
      expect(c.mcpServers.lynkmotion.args).toEqual([LYNK, 'mcp']);
      const r = await client.callTool({ name: 'get_context', arguments: {} }) as { content: TextContent[] };
      expect(r.content[0].text).toContain('Via de koppeling');
    } finally {
      await client.close();
      await srv.close();
    }
  });
});
