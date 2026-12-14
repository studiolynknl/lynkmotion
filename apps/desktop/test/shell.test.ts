import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { addRecent, loadSettings, removeRecent } from '../src/settings.ts';
import { toolEnv } from '../src/paths.ts';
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

describe('window options', () => {
  it('creates the window with a hidden title bar and an overlay on Windows', async () => {
    const { windowOptions } = await import('../src/window.ts');
    const win = windowOptions('win32');
    expect(win.titleBarStyle).toBe('hidden');
    expect(win.titleBarOverlay).toEqual({ color: '#00000000', symbolColor: '#b4b9c0', height: 52 });
    expect(windowOptions('linux').titleBarOverlay).toEqual(win.titleBarOverlay);
    const mac = windowOptions('darwin');
    expect(mac.titleBarStyle).toBe('hidden');
    expect(mac.trafficLightPosition).toEqual({ x: 16, y: 18 });
    expect(mac.titleBarOverlay).toBeUndefined();
    for (const o of [win, mac]) {
      expect(o.width).toBe(1600);
      expect(o.minWidth).toBe(1100);
      expect(o.backgroundColor).toBe('#0d0e10');
    }
  });
});
