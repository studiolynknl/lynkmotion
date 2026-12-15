import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { agentConfigFor, insideFolder } from '../src/agent.ts';
import { desktopBridge } from '../src/bridge.ts';
import { loadSettings, setAutoUpdate } from '../src/settings.ts';
import { startUpdates } from '../src/updates.ts';

describe('desktop bridge', () => {
  it('exposes the calls the studio uses, each on its own channel', async () => {
    const calls: unknown[][] = [];
    const ipc = Object.assign(new EventEmitter(), { invoke: async (...a: unknown[]) => { calls.push(a); return a[0]; } });
    const api = desktopBridge(ipc, 'win32');
    expect(api.platform).toBe('win32');
    expect(Object.keys(api).sort()).toEqual(['forget', 'getAutoUpdate', 'info', 'newProject', 'onOpenConnect', 'openProject', 'platform', 'setAutoUpdate', 'showItemInFolder', 'welcome'].sort());
    await api.showItemInFolder('/p/exports/a.mp4');
    await api.getAutoUpdate();
    await api.setAutoUpdate(false);
    expect(calls).toEqual([['lynk:show-item', '/p/exports/a.mp4'], ['lynk:get-auto-update'], ['lynk:set-auto-update', false]]);
    let opened = 0;
    const off = api.onOpenConnect(() => opened++);
    ipc.emit('lynk:open-connect', {});
    off();
    ipc.emit('lynk:open-connect', {});
    expect(opened).toBe(1);
  });

  it('builds the MCP config from how the app starts lynk', () => {
    const packaged = agentConfigFor({ command: 'C:\\Lynk\\Lynk Motion.exe', args: ['C:\\Lynk\\cli.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' }, shell: '"C:\\Lynk\\bin\\lynk.cmd"' });
    expect(packaged).toEqual({
      config: { mcpServers: { lynkmotion: { command: 'C:\\Lynk\\Lynk Motion.exe', args: ['C:\\Lynk\\cli.mjs', 'mcp'], env: { ELECTRON_RUN_AS_NODE: '1' } } } },
      command: '"C:\\Lynk\\bin\\lynk.cmd"',
    });
    expect(agentConfigFor({ command: 'node', args: ['/x/lynk.mjs'], shell: 'node "/x/lynk.mjs"' }).config).toEqual({ mcpServers: { lynkmotion: { command: 'node', args: ['/x/lynk.mjs', 'mcp'] } } });
  });

  it('only shows files inside the open project', () => {
    const dir = join(tempDir(), 'Mijn tuin');
    expect(insideFolder(dir, join(dir, 'exports', 'a.mp4'))).toBe(true);
    expect(insideFolder(dir, join(dir, '..', 'other', 'a.mp4'))).toBe(false);
    expect(insideFolder(dir, `${dir} kopie/a.mp4`)).toBe(false);
  });
});

describe('automatic updates setting', () => {
  it('is on by default and persists next to the recent projects', () => {
    const data = tempDir();
    expect(loadSettings(data).autoUpdate).toBe(true);
    setAutoUpdate(data, false);
    expect(loadSettings(data)).toEqual({ recent: [], autoUpdate: false });
  });

  it('skips the check on start when switched off, a manual check still runs', async () => {
    const updater = Object.assign(new EventEmitter(), { autoDownload: false, autoInstallOnAppQuit: false, checks: 0, async checkForUpdates() { this.checks++; } });
    const u = startUpdates({ updater, isPackaged: true, notify: () => {}, enabled: () => false });
    await new Promise((r) => setImmediate(r));
    expect(updater.checks).toBe(0);
    await u.check({ manual: true });
    expect(updater.checks).toBe(1);
  });
});
