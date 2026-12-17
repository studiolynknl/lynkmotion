import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { agentConfigFor, insideFolder } from '../src/agent.ts';
import { desktopBridge, testBridge } from '../src/bridge.ts';
import { aiAppRequest } from '../src/ai-apps.ts';
import { displaySwitches } from '../src/display.ts';
import { loadSettings, setAutoUpdate, setCompatibleDisplay, setStudioPrefs } from '../src/settings.ts';
import { startUpdates } from '../src/updates.ts';

describe('desktop bridge', () => {
  it('exposes the calls the studio uses, each on its own channel', async () => {
    const calls: unknown[][] = [];
    const ipc = Object.assign(new EventEmitter(), { invoke: async (...a: unknown[]) => { calls.push(a); return a[0]; } });
    const api = desktopBridge(ipc, 'win32');
    expect(api.platform).toBe('win32');
    expect(Object.keys(api).sort()).toEqual(['agentConfig', 'assistant', 'forget', 'getAutoUpdate', 'getCompatibleDisplay', 'getPrefs', 'importFiles', 'info', 'newProject', 'onOpenConnect', 'openAiApp', 'openKeyPage', 'openProject', 'platform', 'relaunch', 'setAutoUpdate', 'setCompatibleDisplay', 'setPrefs', 'showItemInFolder', 'welcome'].sort());
    await api.showItemInFolder('/p/exports/a.mp4');
    await api.getAutoUpdate();
    await api.setAutoUpdate(false);
    await api.getPrefs();
    await api.setPrefs({ lang: 'en' });
    await api.assistant.get();
    await api.assistant.get({ fresh: true });
    await api.assistant.setKey('claude', 'sk-ant-x');
    await api.assistant.setProvider('chatgpt');
    await api.openKeyPage('chatgpt');
    await api.agentConfig();
    await api.getCompatibleDisplay();
    await api.setCompatibleDisplay(true);
    await api.relaunch();
    await api.openAiApp('claude');
    expect(calls).toEqual([
      ['lynk:show-item', '/p/exports/a.mp4'], ['lynk:get-auto-update'], ['lynk:set-auto-update', false], ['lynk:get-prefs'], ['lynk:set-prefs', { lang: 'en' }],
      ['lynk:assistant-get', { fresh: false }], ['lynk:assistant-get', { fresh: true }], ['lynk:assistant-set-key', { provider: 'claude', key: 'sk-ant-x' }], ['lynk:assistant-set-provider', { provider: 'chatgpt' }],
      ['lynk:open-key-page', { provider: 'chatgpt' }], ['lynk:agent-config'],
      ['lynk:get-compatible-display'], ['lynk:set-compatible-display', true], ['lynk:relaunch'], ['lynk:open-ai-app', 'claude'],
    ]);
    let opened = 0;
    const off = api.onOpenConnect(() => opened++);
    ipc.emit('lynk:open-connect', {});
    off();
    ipc.emit('lynk:open-connect', {});
    expect(opened).toBe(1);
  });

  it('imports dropped files by their paths, which the page never sees', async () => {
    const calls: unknown[][] = [];
    const ipc = Object.assign(new EventEmitter(), { invoke: async (...a: unknown[]) => { calls.push(a); return { ok: true }; } });
    // what webUtils.getPathForFile gives: the path of a dropped file, '' for a File the page made itself
    const api = desktopBridge(ipc, 'darwin', (f) => (f as { path?: string }).path ?? '');
    expect(await api.importFiles([{ path: '/Users/lars/a.mp4' }, { path: '/Users/lars/b.mov' }])).toEqual({ ok: true });
    expect(calls).toEqual([['lynk:import', ['/Users/lars/a.mp4', '/Users/lars/b.mov']]]);
    // a file without a path is uploaded instead
    expect(await api.importFiles([{ path: '/Users/lars/a.mp4' }, {}])).toEqual({ ok: false, noPath: true });
    expect(calls).toHaveLength(1);
  });

  it('keeps the test-only event-loop probe on its own channel, outside the bridge the pages always get', async () => {
    const calls: unknown[][] = [];
    const ipc = Object.assign(new EventEmitter(), { invoke: async (...a: unknown[]) => { calls.push(a); return a[0]; } });
    expect(Object.keys(desktopBridge(ipc, 'darwin'))).not.toContain('loopDelay');
    const probe = testBridge(ipc);
    await probe.loopDelay('start');
    await probe.loopDelay('stop');
    expect(calls).toEqual([['lynk:test:loop-delay', 'start'], ['lynk:test:loop-delay', 'stop']]);
  });

  it('builds the MCP config from how the app starts lynk', () => {
    const packaged = agentConfigFor({ command: 'C:\\Lynk\\Lynk Motion.exe', args: ['C:\\Lynk\\cli.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' }, shell: '"C:\\Lynk\\bin\\lynk.cmd"' });
    expect(packaged).toMatchObject({
      config: { mcpServers: { lynkmotion: { command: 'C:\\Lynk\\Lynk Motion.exe', args: ['C:\\Lynk\\cli.mjs', 'mcp'], env: { ELECTRON_RUN_AS_NODE: '1' } } } },
      command: '"C:\\Lynk\\bin\\lynk.cmd"',
    });
    expect(agentConfigFor({ command: 'node', args: ['/x/lynk.mjs'], shell: 'node "/x/lynk.mjs"' }).config).toEqual({ mcpServers: { lynkmotion: { command: 'node', args: ['/x/lynk.mjs', 'mcp'] } } });
  });

  it('gives ChatGPT the same launch data as the Claude config: command, args ending in mcp, and the packaged env', () => {
    const packaged = agentConfigFor({ command: 'C:\\Lynk\\Lynk Motion.exe', args: ['C:\\Lynk\\cli.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' }, shell: 'x' });
    expect(packaged.chatgpt).toEqual({ command: 'C:\\Lynk\\Lynk Motion.exe', args: ['C:\\Lynk\\cli.mjs', 'mcp'], env: { ELECTRON_RUN_AS_NODE: '1' } });
    // outside the packaged app there is no env to set
    expect(agentConfigFor({ command: 'node', args: ['/x/lynk.mjs'], shell: 'node' }).chatgpt).toEqual({ command: 'node', args: ['/x/lynk.mjs', 'mcp'], env: {} });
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
    expect(loadSettings(data)).toEqual({ recent: [], autoUpdate: false, compatibleDisplay: false, prefs: {}, assistant: { provider: 'claude' }, keys: {} });
  });
});

describe('Compatibele weergave', () => {
  it('is off by default, persists in settings.json, and reads only true as on', () => {
    const data = tempDir();
    expect(loadSettings(data).compatibleDisplay).toBe(false);
    setCompatibleDisplay(data, true);
    expect(loadSettings(data).compatibleDisplay).toBe(true);
    // the other settings stay
    expect(loadSettings(data).autoUpdate).toBe(true);
    setCompatibleDisplay(data, false);
    expect(loadSettings(data).compatibleDisplay).toBe(false);
    writeFileSync(join(data, 'settings.json'), JSON.stringify({ compatibleDisplay: 'yes' }));
    expect(loadSettings(data).compatibleDisplay).toBe(false);
  });

  it('turns DirectComposition off on Windows only, and only when it is on', () => {
    expect(displaySwitches('win32', true)).toEqual(['disable-direct-composition']);
    expect(displaySwitches('win32', false)).toEqual([]);
    expect(displaySwitches('darwin', true)).toEqual([]);
    expect(displaySwitches('linux', true)).toEqual([]);
  });
});

describe('studio preferences', () => {
  it('keeps language, Rustige beweging and safe zones in settings.json, for every project', () => {
    const data = tempDir();
    expect(loadSettings(data).prefs).toEqual({});
    setStudioPrefs(data, { lang: 'en' });
    setStudioPrefs(data, { motion: 'on', safeZones: false });
    expect(loadSettings(data).prefs).toEqual({ lang: 'en', motion: 'on', safeZones: false });
    // the other settings stay
    expect(loadSettings(data).autoUpdate).toBe(true);
  });

  it('ignores values it does not know, from the page or a hand-edited file', () => {
    const data = tempDir();
    setStudioPrefs(data, { lang: 'de', motion: 'fast', safeZones: 'no', extra: 1 } as never);
    expect(loadSettings(data).prefs).toEqual({});
    setStudioPrefs(data, null as never);
    expect(loadSettings(data).prefs).toEqual({});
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

describe('open-ai-app request guard', () => {
  it('lets only a trusted sender ask for claude or chatgpt', () => {
    expect(aiAppRequest(true, 'claude')).toBe('claude');
    expect(aiAppRequest(true, 'chatgpt')).toBe('chatgpt');
    expect(aiAppRequest(false, 'claude')).toBeNull();
    expect(aiAppRequest(true, 'foo')).toBeNull();
    expect(aiAppRequest(true, undefined)).toBeNull();
    expect(aiAppRequest(true, { app: 'claude' })).toBeNull();
  });
});
