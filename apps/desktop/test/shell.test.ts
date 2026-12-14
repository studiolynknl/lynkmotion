import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { addRecent, loadSettings, removeRecent } from '../src/settings.ts';
import { lynkCommand, toolEnv } from '../src/paths.ts';
import { platformMenu } from '../src/menu.ts';
import { loadAutoUpdater, startUpdates, type UpdateEvent } from '../src/updates.ts';

function project(name: string) {
  const dir = join(tempDir(), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'project.json'), '{}');
  return dir;
}

describe('recent projects', () => {
  it('keeps the ten most recent existing projects, newest first, without duplicates', () => {
    const data = tempDir();
    expect(loadSettings(data).recent).toEqual([]);
    const dirs = Array.from({ length: 12 }, (_, i) => project(`p${i}`));
    for (const d of dirs) addRecent(data, d);
    addRecent(data, dirs[3]);
    const recent = loadSettings(data).recent;
    expect(recent).toHaveLength(10);
    expect(recent[0]).toBe(dirs[3]);
    expect(recent[1]).toBe(dirs[11]);
    expect(new Set(recent).size).toBe(10);
    removeRecent(data, dirs[3]);
    expect(loadSettings(data).recent[0]).toBe(dirs[11]);
  });

  it('drops folders that no longer hold a project, and survives a broken settings file', () => {
    const data = tempDir();
    const gone = join(tempDir(), 'deleted');
    writeFileSync(join(data, 'settings.json'), JSON.stringify({ recent: [gone] }));
    expect(loadSettings(data).recent).toEqual([]);
    writeFileSync(join(data, 'settings.json'), '{ not json');
    expect(loadSettings(data).recent).toEqual([]);
  });
});

describe('bundled tools', () => {
  it('points the engine at the bundled tools that exist', () => {
    const res = tempDir();
    const user = join(tempDir(), 'Jan de Vries');
    for (const f of ['tools/ffmpeg/ffmpeg.exe', 'tools/ffmpeg/ffprobe.exe', 'tools/chromium/chrome-headless-shell.exe', 'tools/whisper/whisper-cli.exe', 'studio/render.html']) {
      mkdirSync(join(res, f, '..'), { recursive: true });
      writeFileSync(join(res, f), '');
    }
    expect(toolEnv(res, 'win32', user)).toEqual({
      LYNK_FFMPEG: join(res, 'tools/ffmpeg/ffmpeg.exe'),
      LYNK_FFPROBE: join(res, 'tools/ffmpeg/ffprobe.exe'),
      LYNK_CHROMIUM_PATH: join(res, 'tools/chromium/chrome-headless-shell.exe'),
      LYNK_WHISPER_BIN: join(res, 'tools/whisper/whisper-cli.exe'),
      LYNK_WHISPER_MODELS: join(user, 'whisper-models'),
      LYNK_STUDIO_DIST: join(res, 'studio'),
    });
  });

  it('sets nothing for tools that are not bundled (development runs use the system tools)', () => {
    expect(toolEnv(tempDir(), 'linux', tempDir())).toEqual({});
  });
});

class FakeUpdater extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  checks = 0;
  fail = false;
  async checkForUpdates() {
    this.checks++;
    if (this.fail) throw new Error('offline');
    return null;
  }
}

describe('updates', () => {
  it('does nothing in a development build', async () => {
    const updater = new FakeUpdater();
    const u = startUpdates({ updater, isPackaged: false, notify: () => {} });
    await u.check();
    expect(updater.checks).toBe(0);
  });

  it('checks on start, downloads in the background and reports progress', async () => {
    const updater = new FakeUpdater();
    const events: UpdateEvent[] = [];
    startUpdates({ updater, isPackaged: true, notify: (e) => events.push(e) });
    await new Promise((r) => setImmediate(r));
    expect(updater.checks).toBe(1);
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(true);
    updater.emit('update-available', { version: '0.2.0' });
    updater.emit('update-downloaded', { version: '0.2.0' });
    expect(events).toEqual([{ type: 'available', version: '0.2.0' }, { type: 'ready', version: '0.2.0' }]);
  });

  it('only announces a new version when the build cannot install updates itself (unsigned macOS)', async () => {
    const updater = new FakeUpdater();
    const events: UpdateEvent[] = [];
    startUpdates({ updater, isPackaged: true, autoInstall: false, notify: (e) => events.push(e) });
    await new Promise((r) => setImmediate(r));
    expect(updater.checks).toBe(1);
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    updater.emit('update-available', { version: '0.3.0' });
    expect(events).toEqual([{ type: 'download', version: '0.3.0' }]);
  });

  it('reports a failed check instead of throwing', async () => {
    const updater = new FakeUpdater();
    updater.fail = true;
    const events: UpdateEvent[] = [];
    const u = startUpdates({ updater, isPackaged: true, notify: (e) => events.push(e) });
    await expect(u.check({ manual: true })).resolves.toBeUndefined();
    expect(events).toContainEqual({ type: 'error', message: 'offline', manual: true });
  });

  it('reports a failed check once when the updater both emits an error and rejects', async () => {
    const updater = new FakeUpdater();
    updater.checkForUpdates = async () => {
      updater.emit('error', new Error('rate limited'));
      throw new Error('rate limited');
    };
    const events: UpdateEvent[] = [];
    const u = startUpdates({ updater, isPackaged: true, notify: (e) => events.push(e) });
    await new Promise((r) => setImmediate(r));
    events.length = 0;
    await u.check({ manual: true });
    expect(events).toEqual([{ type: 'error', message: 'rate limited', manual: true }]);
  });
});

describe('loading electron-updater from the ES module bundle', () => {
  it('finds autoUpdater on the CommonJS default export, where Node puts it', async () => {
    const updater = new FakeUpdater();
    // electron-updater defines autoUpdater as a getter, which Node cannot see as a named export
    expect(await loadAutoUpdater(async () => ({ default: { autoUpdater: updater } }))).toBe(updater);
    expect(await loadAutoUpdater(async () => ({ autoUpdater: updater }))).toBe(updater);
  });

  it('says what is wrong when the package has no autoUpdater', async () => {
    await expect(loadAutoUpdater(async () => ({ default: {} }))).rejects.toThrow(/electron-updater/);
  });
});

describe('macOS', () => {
  const template = [
    { label: 'File', submenu: [{ label: 'New project…' }, { type: 'separator' as const }, { role: 'quit' as const }] },
    { label: 'Help', submenu: [{ label: 'Documentation' }] },
  ];

  it('puts the app menu first and takes Quit out of File, where macOS has it in the app menu', () => {
    const mac = platformMenu(template, 'darwin');
    expect(mac[0]).toEqual({ role: 'appMenu' });
    expect(mac[1]).toEqual({ label: 'File', submenu: [{ label: 'New project…' }] });
    expect(mac[2]).toBe(template[1]);
  });

  it('leaves the menu as it is on Windows', () => {
    expect(platformMenu(template, 'win32')).toEqual(template);
  });

  it('gives agents lynk.cmd on Windows and the lynk script on macOS', () => {
    expect(lynkCommand(join('C:', 'Lynk Motion', 'resources'), 'win32')).toBe(join('C:', 'Lynk Motion', 'resources', 'bin', 'lynk.cmd'));
    expect(lynkCommand('/Applications/Lynk Motion.app/Contents/Resources', 'darwin')).toBe('/Applications/Lynk Motion.app/Contents/Resources/bin/lynk');
  });
});
