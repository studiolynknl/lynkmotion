import { execFile, fork, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectStore } from '@lynkmotion/engine';
import { chromiumUnder, faceVideo, running, tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';
import { importPaths, killProcessTree, startServerProcess, type Fork } from '../src/server-host.ts';
import { addRecent, existingProjects, loadSettings, removeRecent, setAnnounced, setAutoUpdate, setCompatibleDisplay, setSettingsLog, setStudioPrefs } from '../src/settings.ts';
import { installedAt, lynkCommand, resolveResources, testHook, toolEnv, userDataDir } from '../src/paths.ts';
import { editMenu, platformMenu } from '../src/menu.ts';
import { loadAutoUpdater, startUpdates, type UpdateEvent } from '../src/updates.ts';
import { createLog } from '../src/log.ts';
import { openAiApp, type OpenDeps } from '../src/ai-apps.ts';
import { startFakeApi } from '../../cli/test/fake-providers.ts';

const execFileAsync = promisify(execFile);

// the server processes started here write in the user config folder (who is connected): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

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

  it('shows only folders that still hold a project, checked without blocking, and survives a broken settings file', async () => {
    const data = tempDir();
    const gone = join(tempDir(), 'deleted');
    const here = project('here');
    writeFileSync(join(data, 'settings.json'), JSON.stringify({ recent: [gone, here, 42] }));
    // stored as they are (a drive may come back); only the list she sees leaves the missing one out
    expect(loadSettings(data).recent).toEqual([gone, here]);
    const shown = existingProjects(loadSettings(data).recent);
    expect(shown).toBeInstanceOf(Promise);
    expect(await shown).toEqual([here]);
    writeFileSync(join(data, 'settings.json'), '{ not json');
    expect(loadSettings(data).recent).toEqual([]);
  });

  it('keeps a project on an unplugged drive when another setting changes', () => {
    const data = tempDir();
    const unplugged = join(tempDir(), 'Externe schijf', 'Reel');
    const here = project('here');
    writeFileSync(join(data, 'settings.json'), JSON.stringify({ recent: [unplugged], keys: { claude: 'YWJj' }, later: { kept: true } }));
    setAutoUpdate(data, false);
    setStudioPrefs(data, { lang: 'en' });
    setCompatibleDisplay(data, true);
    addRecent(data, here);
    const raw = JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8'));
    expect(raw.recent).toEqual([here, unplugged]);
    expect(raw.keys).toEqual({ claude: 'YWJj' });
    // a setter saves only what it changes: a field it does not know stays as it was
    expect(raw.later).toEqual({ kept: true });
    expect(raw).toMatchObject({ autoUpdate: false, compatibleDisplay: true, prefs: { lang: 'en' } });
    // the version the unsigned Mac build announced last
    expect(loadSettings(data).announced).toBeUndefined();
    setAnnounced(data, '0.4.0');
    expect(loadSettings(data).announced).toBe('0.4.0');
    expect(loadSettings(data).recent).toEqual([here, unplugged]);
  });
});

describe('settings file', () => {
  it('replaces settings.json in one step instead of writing into it', () => {
    const data = tempDir();
    setAutoUpdate(data, true);
    // a second name for the same file: writing into the file changes both, a rename leaves the other alone
    const other = join(tempDir(), 'other.json');
    linkSync(join(data, 'settings.json'), other);
    const before = readFileSync(other, 'utf8');
    setAutoUpdate(data, false);
    expect(readFileSync(other, 'utf8')).toBe(before);
    expect(loadSettings(data).autoUpdate).toBe(false);
    expect(readdirSync(data)).toEqual(['settings.json']);
  });

  it('keeps a settings file it cannot read as settings.json.bak, and says so in the log, before saving over it', () => {
    const data = tempDir();
    const lines: string[] = [];
    setSettingsLog((line) => lines.push(line));
    try {
      writeFileSync(join(data, 'settings.json'), '{ "recent": ["/a"], "keys": {"claude": "YWJj"');
      // reading it changes nothing
      expect(loadSettings(data).recent).toEqual([]);
      expect(existsSync(join(data, 'settings.json.bak'))).toBe(false);
      setAutoUpdate(data, false);
      expect(readFileSync(join(data, 'settings.json.bak'), 'utf8')).toBe('{ "recent": ["/a"], "keys": {"claude": "YWJj"');
      expect(loadSettings(data).autoUpdate).toBe(false);
      expect(lines).toEqual([expect.stringMatching(/settings\.json could not be read.*settings\.json\.bak/)]);
    } finally {
      setSettingsLog(undefined);
    }
  });
});

describe('user data folder', () => {
  it('is the folder where `lynk mcp` looks for the project open in the app', async () => {
    const { userDataDir } = await import('../src/paths.ts');
    const { userConfigDir } = await import('@lynkmotion/cli/current');
    for (const [platform, env, home] of [['win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a'], ['darwin', {}, '/Users/a'], ['linux', {}, '/home/a'], ['linux', { XDG_CONFIG_HOME: '/cfg' }, '/home/a']] as const) {
      expect(userConfigDir(env, platform, home)).toBe(userDataDir(platform, env, home));
    }
  });

  it('is spelled with the separators of the platform asked for, whatever system the code runs on', async () => {
    const { userDataDir } = await import('../src/paths.ts');
    const { userConfigDir } = await import('@lynkmotion/cli/current');
    const cases = [
      ['win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a', 'C:\\Users\\a\\AppData\\Roaming\\Lynk Motion'],
      ['win32', {}, 'C:\\Users\\a', 'C:\\Users\\a\\AppData\\Roaming\\Lynk Motion'],
      ['darwin', {}, '/Users/a', '/Users/a/Library/Application Support/Lynk Motion'],
      ['linux', {}, '/home/a', '/home/a/.config/Lynk Motion'],
      ['linux', { XDG_CONFIG_HOME: '/cfg' }, '/home/a', '/cfg/Lynk Motion'],
    ] as const;
    for (const [platform, env, home, want] of cases) {
      expect(userDataDir(platform, env, home), platform).toBe(want);
      expect(userConfigDir(env, platform, home), platform).toBe(want);
    }
  });
});

describe('test hooks', () => {
  it('reads LYNK_DESKTOP_USER_DATA and LYNK_DESKTOP_TEST_PICK only in the app\'s own tests (LYNK_DESKTOP_TEST=1)', () => {
    const env = { LYNK_DESKTOP_USER_DATA: '/tmp/u', LYNK_DESKTOP_TEST_PICK: '/tmp/p' };
    expect(testHook(env, 'LYNK_DESKTOP_USER_DATA')).toBeNull();
    expect(testHook(env, 'LYNK_DESKTOP_TEST_PICK')).toBeNull();
    expect(userDataDir('linux', env, '/home/a')).toBe('/home/a/.config/Lynk Motion');
    const testing = { ...env, LYNK_DESKTOP_TEST: '1' };
    expect(testHook(testing, 'LYNK_DESKTOP_USER_DATA')).toBe('/tmp/u');
    expect(testHook(testing, 'LYNK_DESKTOP_TEST_PICK')).toBe('/tmp/p');
    // the bundled lynk finds the same data folder as the app under test
    for (const platform of ['win32', 'darwin', 'linux'] as const) expect(userDataDir(platform, testing, '/home/a')).toBe('/tmp/u');
    // main reads them through the hook only
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).not.toMatch(/process\.env\.LYNK_DESKTOP_(USER_DATA|TEST_PICK)/);
  });
});

describe('resources', () => {
  /** A resources folder with tools (in each of `toolDirs`) and the studio, as electron-builder lays it out. */
  function resourcesAt(res: string, exe: string, toolDirs: string[]) {
    const tools = toolDirs.flatMap((d) => [`${d}/ffmpeg/ffmpeg${exe}`, `${d}/ffmpeg/ffprobe${exe}`, `${d}/chromium/chrome-headless-shell${exe}`, `${d}/whisper/whisper-cli${exe}`]);
    for (const f of [...tools, 'studio/render.html', 'app/dist/cli.mjs']) {
      mkdirSync(join(res, f, '..'), { recursive: true });
      writeFileSync(join(res, f), '');
    }
    return res;
  }

  it('main and the bundled lynk find the same resources', () => {
    const home = tempDir();
    const env = { XDG_CONFIG_HOME: join(home, 'cfg'), APPDATA: join(home, 'AppData') };
    // Windows has one tools folder; the universal Mac app a slice per architecture, of which it runs its own
    const layouts = [
      { platform: 'win32' as const, res: resourcesAt(join(tempDir(), 'Lynk Motion', 'resources'), '.exe', ['tools']), exe: '.exe', tools: 'tools' },
      { platform: 'darwin' as const, res: resourcesAt(join(tempDir(), 'Lynk Motion.app', 'Contents', 'Resources'), '', ['tools/darwin-x64', 'tools/darwin-arm64']), exe: '', tools: `tools/darwin-${process.arch}` },
    ];
    for (const { platform, res, exe, tools } of layouts) {
      const appPath = join(res, 'app');
      // main: Electron's app.getAppPath() and app.isPackaged; the bundled lynk: the folder above its dist/
      const main = resolveResources(appPath, true, env, platform, home);
      const lynk = resolveResources(appPath, installedAt(appPath), env, platform, home);
      expect(lynk, platform).toEqual(main);
      expect(main.dir).toBe(res);
      expect(main.env).toEqual({
        LYNK_FFMPEG: join(res, tools, 'ffmpeg', `ffmpeg${exe}`),
        LYNK_FFPROBE: join(res, tools, 'ffmpeg', `ffprobe${exe}`),
        LYNK_CHROMIUM_PATH: join(res, tools, 'chromium', `chrome-headless-shell${exe}`),
        LYNK_WHISPER_BIN: join(res, tools, 'whisper', `whisper-cli${exe}`),
        LYNK_WHISPER_MODELS: join(userDataDir(platform, env, home), 'whisper-models'),
        LYNK_STUDIO_DIST: join(res, 'studio'),
      });
    }
    // development: apps/desktop, tools fetched into vendor/ if any, and the studio of this checkout
    const desktop = resolve(import.meta.dirname, '..');
    expect(installedAt(desktop)).toBe(false);
    const dev = resolveResources(desktop, false, env, 'linux', home);
    expect(resolveResources(desktop, installedAt(desktop), env, 'linux', home)).toEqual(dev);
    expect(dev.dir).toBe(join(desktop, 'vendor'));
    expect(dev.env.LYNK_STUDIO_DIST).toBe(existsSync(join(desktop, 'vendor', 'studio', 'render.html')) ? join(desktop, 'vendor', 'studio') : resolve(desktop, '..', 'studio', 'dist'));
    // both use this one lookup, and no other
    for (const file of ['main.ts', 'cli.ts']) {
      const src = readFileSync(join(desktop, 'src', file), 'utf8');
      expect(src, file).toMatch(/resolveResources\(/);
      expect(src, file).not.toMatch(/toolEnv\(|LYNK_STUDIO_DIST|'vendor'/);
    }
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

  it('checks on start, downloads in the background and reports progress (a signed Mac installs on quit)', async () => {
    const updater = new FakeUpdater();
    const events: UpdateEvent[] = [];
    startUpdates({ updater, isPackaged: true, platform: 'darwin', notify: (e) => events.push(e) });
    await new Promise((r) => setImmediate(r));
    expect(updater.checks).toBe(1);
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(true);
    updater.emit('update-available', { version: '0.3.0' });
    updater.emit('update-downloaded', { version: '0.3.0' });
    expect(events).toEqual([{ type: 'available', version: '0.3.0' }, { type: 'ready', version: '0.3.0', installOnQuit: true }]);
  });

  it('on Windows (unsigned), downloads in the background but installs only when she asks, never on quit', async () => {
    // as electron-updater does: a download adds a quit handler (when autoInstallOnAppQuit is on), and at
    // quit the handler installs only if autoInstallOnAppQuit is still on
    class QuittingUpdater extends FakeUpdater {
      private onQuit: (() => boolean) | null = null;
      constructor() {
        super();
        this.on('update-downloaded', () => { if (this.autoInstallOnAppQuit) this.onQuit = () => this.autoInstallOnAppQuit; });
      }
      quit() { return this.onQuit?.() ?? false; }
    }
    for (const platform of ['win32', 'linux'] as const) {
      const updater = new QuittingUpdater();
      const events: UpdateEvent[] = [];
      const u = startUpdates({ updater, isPackaged: true, platform, notify: (e) => events.push(e), enabled: () => true });
      await new Promise((r) => setImmediate(r));
      // automatic updates on: checked and downloaded in the background
      expect(updater.checks).toBe(1);
      expect(updater.autoDownload).toBe(true);
      expect(updater.autoInstallOnAppQuit).toBe(false);
      u.setEnabled(true);
      await u.check({ manual: true });
      expect(updater.autoInstallOnAppQuit).toBe(false);
      updater.emit('update-downloaded', { version: '0.4.0' });
      // main asks: Nu installeren or Later; Later installs nothing when she quits
      expect(events.at(-1)).toEqual({ type: 'ready', version: '0.4.0', installOnQuit: false });
      expect(updater.quit()).toBe(false);
    }
    // switched off: no check on start, so nothing downloads in the background
    const off = new FakeUpdater();
    startUpdates({ updater: off, isPackaged: true, platform: 'win32', notify: () => {}, enabled: () => false });
    await new Promise((r) => setImmediate(r));
    expect(off.checks).toBe(0);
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

  it('skips the check on start when auto-update is switched off, and a manual check still announces', async () => {
    const updater = new FakeUpdater();
    const events: UpdateEvent[] = [];
    const u = startUpdates({ updater, isPackaged: true, autoInstall: false, enabled: () => false, notify: (e) => events.push(e) });
    await new Promise((r) => setImmediate(r));
    expect(updater.checks).toBe(0);
    await u.check({ manual: true });
    expect(updater.checks).toBe(1);
    updater.emit('update-available', { version: '0.3.0' });
    expect(events).toEqual([{ type: 'download', version: '0.3.0' }]);
  });

  it('on a signed Mac, an update she asks for while automatic updates are off is installed on quit', async () => {
    const asked = new FakeUpdater();
    const v = startUpdates({ updater: asked, isPackaged: true, platform: 'darwin', notify: () => {}, enabled: () => false });
    await new Promise((r) => setImmediate(r));
    expect(asked.autoInstallOnAppQuit).toBe(false);
    await v.check({ manual: true });
    expect(asked.autoInstallOnAppQuit).toBe(true);
  });

  it('announces a version once on an unsigned Mac, and again only when she checks herself', async () => {
    let last: string | undefined;
    const announced = { last: () => last, remember: (v: string) => { last = v; } };
    const start = async () => {
      const updater = new FakeUpdater();
      const events: UpdateEvent[] = [];
      const u = startUpdates({ updater, isPackaged: true, platform: 'darwin', autoInstall: false, announced, notify: (e) => events.push(e) });
      await new Promise((r) => setImmediate(r));
      updater.emit('update-available', { version: '0.4.0' });
      return { updater, events, u };
    };
    expect((await start()).events).toEqual([{ type: 'download', version: '0.4.0' }]);
    expect(last).toBe('0.4.0');
    // the next launches: the same version is not announced again
    expect((await start()).events).toEqual([]);
    // Help › Check for updates still says so
    const asked = await start();
    await asked.u.check({ manual: true });
    asked.updater.emit('update-available', { version: '0.4.0' });
    expect(asked.events).toEqual([{ type: 'download', version: '0.4.0' }]);
    // a newer version is announced once more
    const next = await start();
    next.updater.emit('update-available', { version: '0.5.0' });
    expect(next.events).toEqual([{ type: 'download', version: '0.5.0' }]);
    expect(last).toBe('0.5.0');
  });

  it('on macOS, keeps an update from Squirrel.Mac while switched off and says so when Squirrel already has one', async () => {
    // as electron-updater's MacUpdater does: when a download finishes it emits update-downloaded and then,
    // only if autoInstallOnAppQuit is on at that moment, hands the file to Squirrel.Mac, which installs it
    // when the app quits whatever the flag says afterwards
    class MacLikeUpdater extends FakeUpdater {
      staged: string | null = null;
      finishDownload(version: string) {
        this.emit('update-downloaded', { version });
        if (this.autoInstallOnAppQuit) this.staged = version;
      }
      quit() { return this.staged !== null; }
    }
    let on = true;
    const updater = new MacLikeUpdater();
    const u = startUpdates({ updater, isPackaged: true, platform: 'darwin', notify: () => {}, enabled: () => on });
    await new Promise((r) => setImmediate(r));
    // switched off while the download runs: Squirrel never gets it, nothing is installed on quit
    updater.emit('update-available', { version: '0.4.0' });
    on = false;
    expect(u.setEnabled(false)).toEqual({});
    updater.finishDownload('0.4.0');
    expect(updater.quit()).toBe(false);

    // downloaded while on: Squirrel has it, so switching off cannot stop it and main is told which version
    on = true;
    expect(u.setEnabled(true)).toEqual({});
    updater.finishDownload('0.5.0');
    on = false;
    expect(u.setEnabled(false)).toEqual({ installsOnQuit: '0.5.0' });
    expect(updater.quit()).toBe(true);

    // on Windows and Linux the flag is read at quit, so nothing is reported
    const win = new MacLikeUpdater();
    const w = startUpdates({ updater: win, isPackaged: true, platform: 'win32', notify: () => {}, enabled: () => true });
    win.emit('update-downloaded', { version: '0.5.0' });
    expect(w.setEnabled(false)).toEqual({});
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

  it('the macOS Edit menu has undo, redo and select all', () => {
    const roles = (m: ReturnType<typeof editMenu>) => (m.submenu as { role?: string; type?: string }[]).map((i) => i.role ?? i.type);
    // text fields on macOS only undo, redo and select all through these roles
    expect(roles(editMenu('darwin'))).toEqual(['undo', 'redo', 'separator', 'cut', 'copy', 'paste', 'selectAll']);
    // elsewhere the studio's own Ctrl+Z, Ctrl+Y and Ctrl+A do it
    expect(roles(editMenu('win32'))).toEqual(['cut', 'copy', 'paste']);
    expect(editMenu('darwin').label).toBe('Edit');
  });

  it('leaves the menu as it is on Windows', () => {
    expect(platformMenu(template, 'win32')).toEqual(template);
  });

  it('gives agents lynk.cmd on Windows and the lynk script on macOS', () => {
    expect(lynkCommand(join('C:', 'Lynk Motion', 'resources'), 'win32')).toBe(join('C:', 'Lynk Motion', 'resources', 'bin', 'lynk.cmd'));
    const mac = join('Applications', 'Lynk Motion.app', 'Contents', 'Resources');
    expect(lynkCommand(mac, 'darwin')).toBe(join(mac, 'bin', 'lynk'));
  });
});

describe('a crashed page', () => {
  it('reloads three times a minute, then goes back to the start screen, then says so, never a blank window', async () => {
    const { afterCrash } = await import('../src/window.ts');
    const t0 = 1_000_000;
    let crashes: number[] = [];
    const crash = (at: number, onWelcome = false, reason = 'crashed') => {
      const r = afterCrash(crashes, at, onWelcome, reason);
      crashes = r.crashes;
      return r.action;
    };
    expect([crash(t0), crash(t0 + 1_000), crash(t0 + 2_000)]).toEqual(['reload', 'reload', 'reload']);
    // the fourth within a minute: the studio keeps crashing, so the start screen instead
    expect(crash(t0 + 3_000)).toBe('welcome');
    // and if the start screen crashes too: a message, not a blank window
    expect(crash(t0 + 4_000, true)).toBe('message');
    // a minute later the count starts again
    expect(crash(t0 + 70_000)).toBe('reload');
    // a page that closed itself cleanly is not a crash
    expect(afterCrash([], t0, false, 'clean-exit').action).toBeNull();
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
    // the page's preload only sees the test flag when main passes it (LYNK_DESKTOP_TEST=1)
    expect(win.webPreferences?.additionalArguments).toBeUndefined();
    expect(windowOptions('darwin', 'p.cjs', ['--lynk-desktop-test']).webPreferences?.additionalArguments).toEqual(['--lynk-desktop-test']);
  });
});

describe('welcome screen', () => {
  const NOW = new Date(2026, 11, 15, 14, 0).getTime();

  function projectWith(name: string, extra: Record<string, unknown> = {}) {
    const dir = join(tempDir(), name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ name, settings: { width: 1080, height: 1920, fps: 30 }, media: [], tracks: [], ...extra }));
    return dir;
  }

  function filmstrip(dir: string, id: string, meta = { interval: 1, count: 6, tileWidth: 54, tileHeight: 96 }) {
    mkdirSync(join(dir, '.cache', 'filmstrips'), { recursive: true });
    writeFileSync(join(dir, '.cache', 'filmstrips', `${id}.jpg`), 'jpg');
    writeFileSync(join(dir, '.cache', 'filmstrips', `${id}.json`), JSON.stringify(meta));
  }

  const video = (id: string, mediaId: string, start: number, duration: number, inPoint = 0) => ({ id, type: 'video', mediaId, start, duration, in: inPoint });

  it('speaks English only on an English system and Dutch otherwise', async () => {
    const { welcomeLang } = await import('../src/welcome.ts');
    expect(welcomeLang('en-US')).toBe('en');
    expect(welcomeLang('en-GB')).toBe('en');
    expect(welcomeLang('nl')).toBe('nl');
    expect(welcomeLang('nl-BE')).toBe('nl');
    expect(welcomeLang('de-DE')).toBe('nl');
    expect(welcomeLang('')).toBe('nl');
  });

  it('the connect message box covers Claude and ChatGPT, with the studio dialog\'s names and texts', async () => {
    const { connectMessage } = await import('../src/welcome.ts');
    const { agentConfigFor } = await import('../src/agent.ts');
    const { en } = await import('../../studio/src/strings/en.ts');
    const { nl } = await import('../../studio/src/strings/nl.ts');
    const agent = agentConfigFor({ command: '/Applications/Lynk Motion.app/Contents/MacOS/Lynk Motion', args: ['/app/cli.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' }, shell: '"/app/lynk"' });
    for (const [lang, t] of [['en', en], ['nl', nl]] as const) {
      const m = connectMessage(lang, agent);
      // Claude: the JSON the dialog copies
      expect(m.detail).toContain(JSON.stringify(agent.config, null, 2));
      // ChatGPT: the steps and the three fields, named as in the dialog
      for (const text of [t.connect.chatgptStep1, t.connect.chatgptStep2, t.connect.chatgptStep3, t.connect.fields.command, t.connect.fields.args, t.connect.fields.env]) expect(m.detail).toContain(text);
      expect(m.detail).toContain(agent.chatgpt.command);
      expect(m.detail).toContain('ELECTRON_RUN_AS_NODE=1');
      expect(m.buttons.map((b) => b.copy)).toEqual([JSON.stringify(agent.config, null, 2), expect.stringContaining('/app/cli.mjs\nmcp'), '"/app/lynk"', undefined]);
      // the ChatGPT text to copy has the three fields in the dialog's order
      expect(m.buttons[1].copy).toBe(`${t.connect.fields.command}\n${agent.chatgpt.command}\n\n${t.connect.fields.args}\n/app/cli.mjs\nmcp\n\n${t.connect.fields.env}\nELECTRON_RUN_AS_NODE=1`);
      expect(m.buttons.at(-1)!.label).toBe(t.common.close);
    }
    // outside the installed app the environment is empty, as in the dialog
    expect(connectMessage('en', agentConfigFor({ command: 'node', args: ['/x/lynk.mjs'], shell: 'node "/x/lynk.mjs"' })).detail).toContain(`${en.connect.fields.env}\n${en.connect.fieldEmpty}`);
  });

  it('hands the page plain strings in both languages', async () => {
    const { welcomeStrings } = await import('../src/welcome.ts');
    const nl = welcomeStrings('nl');
    const en = welcomeStrings('en');
    expect(nl.title).toBe('Je projecten');
    expect(en.title).toBe('Your projects');
    expect(Object.keys(nl).sort()).toEqual(Object.keys(en).sort());
    // the strings travel over IPC: plain, non-empty text only
    for (const table of [nl, en]) {
      expect(JSON.parse(JSON.stringify(table))).toEqual(table);
      for (const v of Object.values(table)) expect(typeof v === 'string' && v.trim() !== '').toBe(true);
    }
  });

  it('describes a recent project: name, ratio and length, when it changed, and its first frame', async () => {
    const { recentCard } = await import('../src/welcome.ts');
    const dir = projectWith('Mijn tuin', {
      media: [{ id: 'm_a', kind: 'video' }, { id: 'm_b', kind: 'video' }],
      tracks: [
        { id: 't1', clips: [video('c2', 'm_b', 9.2, 28.8), video('c1', 'm_a', 0, 9.2, 3.4)] },
        { id: 't2', clips: [{ id: 'x', type: 'text', start: 0, duration: 3 }] },
      ],
    });
    filmstrip(dir, 'm_a');
    filmstrip(dir, 'm_b');
    utimesSync(join(dir, 'project.json'), new Date(NOW - 86_400_000), new Date(NOW - 86_400_000));
    const card = await recentCard(dir, 'nl', NOW);
    expect(card).toMatchObject({ dir, name: 'Mijn tuin', meta: '9:16 · 0:38', when: 'Gisteren' });
    expect(card.forget).toContain('Mijn tuin');
    // the earliest video clip, at its in point: tile 3 of the strip
    expect(card.thumb).toEqual({ file: join(dir, '.cache', 'filmstrips', 'm_a.jpg'), x: 162, width: 54, height: 96 });
    expect((await recentCard(dir, 'en', NOW)).when).toBe('Yesterday');
  });

  it('shows the ratio alone for an empty project and gives it no first frame', async () => {
    const { recentCard } = await import('../src/welcome.ts');
    const dir = projectWith('Leeg', { settings: { width: 1080, height: 1350, fps: 30 } });
    utimesSync(join(dir, 'project.json'), new Date(NOW - 60_000), new Date(NOW - 60_000));
    expect(await recentCard(dir, 'nl', NOW)).toMatchObject({ meta: '4:5', when: 'Vandaag', thumb: null });
  });

  it('gives no first frame when the filmstrip is missing or would sit outside the project', async () => {
    const { recentCard } = await import('../src/welcome.ts');
    const dir = projectWith('Zonder strook', { media: [{ id: 'm_a', kind: 'video' }], tracks: [{ id: 't', clips: [video('c', 'm_a', 0, 2)] }] });
    expect((await recentCard(dir, 'nl', NOW)).thumb).toBeNull();
    // a hand-edited media id must not point the page at a file next to the project
    const escape = '../../../outside';
    const evil = projectWith('Kwaad', { media: [{ id: escape, kind: 'video' }], tracks: [{ id: 't', clips: [video('c', escape, 0, 2)] }] });
    mkdirSync(join(evil, '.cache', 'filmstrips'), { recursive: true });
    writeFileSync(join(evil, '..', 'outside.jpg'), 'jpg');
    writeFileSync(join(evil, '..', 'outside.json'), JSON.stringify({ interval: 1, count: 1, tileWidth: 54, tileHeight: 96 }));
    expect((await recentCard(evil, 'nl', NOW)).thumb).toBeNull();
  });

  it('falls back to the folder name and survives a broken project file', async () => {
    const { recentCard } = await import('../src/welcome.ts');
    const dir = join(tempDir(), 'Kapot');
    mkdirSync(dir);
    writeFileSync(join(dir, 'project.json'), '{ not json');
    expect(await recentCard(dir, 'nl', NOW)).toMatchObject({ name: 'Kapot', meta: '', thumb: null });
  });

  it('survives a null clip or track in a hand-edited project', async () => {
    const { recentCard } = await import('../src/welcome.ts');
    const dir = projectWith('Gaten', { tracks: [null, { id: 't', clips: [null, video('c', 'm_a', 0, 12)] }] });
    expect(await recentCard(dir, 'nl', NOW)).toMatchObject({ name: 'Gaten', meta: '9:16 · 0:12', thumb: null });
  });

  it('one recent project that cannot be read does not take the others off the list', async () => {
    const { recentCards } = await import('../src/welcome.ts');
    const good = projectWith('Goed');
    const bad = projectWith('Slecht');
    const cards = await recentCards([bad, good], 'nl', NOW, (card) => {
      if (card.dir === bad) throw new Error('broken filmstrip');
      return 'data:image/png;base64,';
    });
    expect(cards.map((c) => [c.name, c.thumb])).toEqual([['Slecht', null], ['Goed', 'data:image/png;base64,']]);
    expect(cards[0].forget).toContain('Slecht');
  });

  it('lynk:info reads thumbnails without blocking', async () => {
    const { recentCards, thumbnails } = await import('../src/welcome.ts');
    const dirs = ['Een', 'Twee', 'Drie'].map((n) => {
      const dir = projectWith(n, { media: [{ id: 'm_a', kind: 'video' }], tracks: [{ id: 't', clips: [video('c', 'm_a', 0, 4)] }] });
      filmstrip(dir, 'm_a');
      return dir;
    });
    const cut: string[] = [];
    const thumbOf = thumbnails((strip, f) => { cut.push(f.file); return `data:image/jpeg;base64,${strip.toString('base64')}`; });
    const info = () => recentCards(dirs, 'nl', NOW, (card) => thumbOf(card.thumb));
    // the cards are read in the background: main's event loop goes on before they are all in
    let settled = false;
    const pending = info().then((c) => { settled = true; return c; });
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    const cards = await pending;
    const url = (text: string) => `data:image/jpeg;base64,${Buffer.from(text).toString('base64')}`;
    expect(cards.map((c) => [c.name, c.thumb])).toEqual([['Een', url('jpg')], ['Twee', url('jpg')], ['Drie', url('jpg')]]);
    expect(cut).toHaveLength(3);
    // back on the start screen: unchanged filmstrips are not read and cut again
    expect(await info()).toEqual(cards);
    expect(cut).toHaveLength(3);
    // a filmstrip written again (the media was analysed again) is
    const strip = join(dirs[1], '.cache', 'filmstrips', 'm_a.jpg');
    writeFileSync(strip, 'jpg2');
    utimesSync(strip, new Date(NOW + 5_000), new Date(NOW + 5_000));
    const again = await info();
    expect(cut.slice(3)).toEqual([strip]);
    expect(again.map((c) => c.thumb)).toEqual([url('jpg'), url('jpg2'), url('jpg')]);
  });

  it('names recent projects for the menu without reading them on the main thread', async () => {
    const { projectNames } = await import('../src/welcome.ts');
    const a = projectWith('Eerste');
    const b = projectWith('Tweede');
    const names = projectNames([a, b]);
    expect(names).toBeInstanceOf(Promise);
    expect(await names).toEqual(new Map([[a, 'Eerste'], [b, 'Tweede']]));
    // renamed in the studio: the new name, read again because the file changed
    writeFileSync(join(a, 'project.json'), JSON.stringify({ name: 'Hernoemd', settings: { width: 1080, height: 1920, fps: 30 }, media: [], tracks: [] }));
    utimesSync(join(a, 'project.json'), new Date(NOW + 5_000), new Date(NOW + 5_000));
    expect((await projectNames([a, b])).get(a)).toBe('Hernoemd');
  });

  it('dates older projects by day and month, adding the year when it is not this year', async () => {
    const { formatWhen } = await import('../src/welcome.ts');
    expect(formatWhen(new Date(2026, 11, 15, 8, 0).getTime(), 'nl', NOW)).toBe('Vandaag');
    expect(formatWhen(new Date(2026, 11, 14, 23, 50).getTime(), 'en', NOW)).toBe('Yesterday');
    expect(formatWhen(new Date(2026, 11, 10).getTime(), 'nl', NOW)).toBe(new Intl.DateTimeFormat('nl', { day: 'numeric', month: 'short' }).format(new Date(2026, 11, 10)));
    expect(formatWhen(new Date(2025, 5, 2).getTime(), 'en', NOW)).toMatch(/2025/);
  });

  it('draws the design system logo and icons and keeps colours in tokens.css', () => {
    const root = join(import.meta.dirname, '..', '..', '..');
    const html = readFileSync(join(root, 'apps', 'desktop', 'src', 'welcome.html'), 'utf8');
    const design = (p: string) => readFileSync(join(root, 'design', 'lynk-motion', p), 'utf8');
    const d = (svg: string) => [...svg.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]);
    const symbol = (id: string) => new RegExp(`<symbol id="${id}"[^>]*>([\\s\\S]*?)</symbol>`).exec(html)?.[1] ?? '';
    expect(d(symbol('lus'))).toEqual(d(design('logos/lynk-mark-lime.svg')));
    for (const icon of ['plus', 'folder', 'help', 'close', 'media']) expect(d(symbol(`i-${icon}`)), icon).toEqual(d(design(`icons/${icon}.svg`)));
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(html).not.toMatch(/mono/i);
    expect(html).not.toContain(String.fromCharCode(0x2014));
  });
});

describe('main log', () => {
  it('writes off the main thread: after the call returns, in order, in few appends, and all of it once flushed', async () => {
    const file = join(tempDir(), 'logs', 'main.log');
    const log = createLog(file);
    for (let i = 0; i < 2000; i++) log(`server: line ${i}`);
    // main runs on: nothing has been written yet
    expect(existsSync(file)).toBe(false);
    await log.flush();
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines.map((l) => l.replace(/^\S+ /, ''))).toEqual(Array.from({ length: 2000 }, (_, i) => `server: line ${i}`));
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z server: line 0$/);

    // lines that come while a write is under way go out together with the next one
    const appends: string[] = [];
    const slow = createLog(file, { append: async (_f, text) => { appends.push(text); await new Promise((r) => setTimeout(r, 5)); } });
    for (let i = 0; i < 500; i++) slow(`x ${i}`);
    await slow.flush();
    expect(appends.length).toBeLessThanOrEqual(2);
    expect(appends.join('').trimEnd().split('\n')).toHaveLength(500);
    // a failing disk never takes the app down, and the lines after it still go out
    let fail = true;
    const flaky = createLog(file, { append: async () => { if (fail) { fail = false; throw new Error('disk full'); } } });
    flaky('a');
    await flaky.flush();
    flaky('b');
    await expect(flaky.flush()).resolves.toBeUndefined();

    // main itself writes no log line on its own thread
    expect(readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8')).not.toMatch(/appendFileSync|writeFileSync/);
  });

  it('never writes a key', async () => {
    const file = join(tempDir(), 'logs', 'main.log');
    const log = createLog(file);
    const odd = 'LynkTestKeyWithoutPrefix-0000-9f2c';
    log.secret(odd);
    log(`server: started with ${odd}`);
    log('server: 401 invalid x-api-key sk-ant-api03-TESTKEY-log-0000-3f9a');
    log('server: Incorrect API key provided: sk-proj-TESTKEY-log-0000-77b1.');
    log('server: sk-abcdefghijklmnopqrstuvwx');
    await log.flush();
    const text = readFileSync(file, 'utf8');
    for (const key of [odd, 'sk-ant-api03-TESTKEY-log-0000-3f9a', 'sk-proj-TESTKEY-log-0000-77b1', 'sk-abcdefghijklmnopqrstuvwx']) expect(text).not.toContain(key);
    expect(text).toContain('server: started with [key hidden]');
    expect(text).toContain('Incorrect API key provided: [key hidden].');
  });
});

describe('studio server process', () => {
  const SRC = join(import.meta.dirname, '..', 'src');
  const REPO = join(import.meta.dirname, '..', '..', '..');

  /** Node's fork standing in for Electron's utilityProcess.fork: the entry runs from source through tsx. */
  const nodeFork: Fork = (entry, args, options) => {
    const child = fork(entry, args, { env: options.env, cwd: REPO, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    return Object.assign(child, { postMessage: (m: unknown) => void child.send(m as object) });
  };

  /** Every module main.ts loads, following its relative imports (static and dynamic). */
  function importsOf(file: string, seen = new Set<string>()): string[] {
    if (seen.has(file)) return [];
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    const specs = [...text.matchAll(/(?:from\s+|import\s*\(\s*)'([^']+)'/g)].map((m) => m[1]);
    return specs.flatMap((s) => (s.startsWith('.') ? [s, ...importsOf(resolve(dirname(file), s), seen)] : [s]));
  }

  function wrappedTools() {
    const tools = tempDir();
    const log = join(tools, 'tools.log');
    for (const tool of ['ffmpeg', 'ffprobe']) {
      writeFileSync(join(tools, tool), `#!/bin/sh\necho ${tool} >> "${log}"\nexec ${tool} "$@"\n`);
      chmodSync(join(tools, tool), 0o755);
    }
    return { env: { LYNK_FFMPEG: join(tools, 'ffmpeg'), LYNK_FFPROBE: join(tools, 'ffprobe') }, log };
  }

  const agentConfig = { config: { mcpServers: { lynkmotion: { command: '/Apps/Lynk Motion', args: ['/Apps/cli.mjs', 'mcp'] } } }, command: '"/Apps/bin/lynk"', chatgpt: { command: '/Apps/Lynk Motion', args: ['/Apps/cli.mjs', 'mcp'], env: {} } };

  it.runIf(process.platform !== 'win32')('opens a project in a utility process, not in the main process', async () => {
    // main loads neither the engine nor the server, nor a provider SDK (a key is checked in key-check.ts)
    const loaded = importsOf(join(SRC, 'main.ts'));
    expect(loaded.filter((s) => /@lynkmotion\/(engine|core)|cli\/src\/(server|actions)|@anthropic-ai|^openai|@lynkmotion\/cli\/assistant$|assistant\/(providers|anthropic|openai)/.test(s))).toEqual([]);
    expect(loaded).toContain('@lynkmotion/cli/assistant/keys');

    const dir = join(tempDir(), 'Klant video');
    mkdirSync(dir);
    (await ProjectStore.init(dir, { name: 'Klant video' })).close();
    const current = join(tempDir(), 'current-project.json');
    const tools = wrappedTools();
    const output: string[] = [];
    const server = await startServerProcess(dir, {
      fork: nodeFork, entry: join(SRC, 'server-process.ts'), env: { ...process.env, ...tools.env } as Record<string, string>,
      agentConfig, currentProjectFile: current, log: (line) => output.push(line),
    });
    let exited: number | null | undefined;
    server.on('exit', (code) => { exited = code; });
    try {
      expect(server.name).toBe('Klant video');
      expect(server.dir).toBe(dir);
      expect(server.pid).toBeTypeOf('number');
      expect(server.pid).not.toBe(process.pid);
      const state = await (await fetch(`${server.url}/api/state`)).json() as { project: { name: string } };
      expect(state.project.name).toBe('Klant video');
      // the Connect dialog shows the config main computed
      expect(await (await fetch(`${server.url}/api/agent-config`)).json()).toEqual(agentConfig);
      expect(JSON.parse(readFileSync(current, 'utf8')).dir).toBe(dir);
      // the tools main points at reach the server process
      const imp = await fetch(`${server.url}/api/import`, { method: 'POST', headers: { 'x-filename': 'talk.mp4' }, body: readFileSync(testMedia().talk) });
      expect(imp.status).toBe(200);
      expect(readFileSync(tools.log, 'utf8')).toContain('ffprobe');
      // API keys stay in the server process's memory and never reach a log
      server.send({ type: 'keys', keys: { claude: 'sk-ant-SENTINEL-123', chatgpt: 'sk-proj-SENTINEL-456' } });
    } finally {
      await server.stop();
    }
    expect(exited).toBe(0);
    expect(existsSync(current)).toBe(false);
    await expect(fetch(`${server.url}/api/state`)).rejects.toThrow();
    expect(output.join('\n')).not.toContain('SENTINEL');
  });

  it.runIf(process.platform !== 'win32')('imports a dropped file by its path in the server process, without an upload', async () => {
    const dir = join(tempDir(), 'Drop');
    mkdirSync(dir);
    (await ProjectStore.init(dir, { name: 'Drop' })).close();
    const src = join(tempDir(), 'Vakantie 2026.mp4');
    writeFileSync(src, readFileSync(testMedia().talk));
    const server = await startServerProcess(dir, { fork: nodeFork, entry: join(SRC, 'server-process.ts'), env: process.env as Record<string, string>, agentConfig, currentProjectFile: join(tempDir(), 'c.json') });
    try {
      await server.importFiles([src]);
      const state = await (await fetch(`${server.url}/api/state`)).json() as { project: { media: { name: string; path: string }[] } };
      expect(state.project.media.map((m) => [m.name, m.path])).toEqual([['Vakantie 2026.mp4', 'media/Vakantie-2026.mp4']]);
      // a copy: the project stays self-contained and her file stays where it was
      expect(readFileSync(join(dir, 'media', 'Vakantie-2026.mp4')).equals(readFileSync(src))).toBe(true);
      await expect(server.importFiles([join(dir, 'weg.mp4')])).rejects.toThrow(/not found/i);
    } finally {
      await server.stop();
    }
  });

  it.runIf(process.platform === 'linux')('closing a project closes its render browsers', async () => {
    const dir = join(tempDir(), 'Sluiten');
    mkdirSync(dir);
    const st = await ProjectStore.init(dir, { name: 'Sluiten', width: 360, height: 640 });
    await st.apply([{ op: 'clip.add', trackId: st.project.tracks[1].id, clip: { type: 'text', text: 'Tot ziens', start: 0, duration: 10 } }]);
    const track = st.project.tracks[1].id;
    st.close();
    // the in-app assistant, against a fake API: it looks at a frame (render_frame), in the server process
    const api = await startFakeApi();
    const msg = (id: string, content: unknown[], stop: string) => ({ sse: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } });
    api.queue(
      msg('msg_1', [{ type: 'tool_use', id: 'toolu_frame', name: 'render_frame', input: { time: 1, width: 180 } }], 'tool_use'),
      msg('msg_2', [{ type: 'text', text: 'Ik zie de tekst.' }], 'end_turn'),
    );
    const env = { ...process.env, LYNK_FACES: '1' } as Record<string, string>;
    const server = await startServerProcess(dir, { fork: nodeFork, entry: join(SRC, 'server-process.ts'), env, agentConfig, currentProjectFile: join(tempDir(), 'c.json'), endpoints: { claude: api.url } });
    server.send({ type: 'keys', keys: { claude: 'sk-ant-test-0000000000000000' } });
    const seen = new Map<number, string>();
    const note = () => { for (const [pid, c] of chromiumUnder(server.pid!)) seen.set(pid, c); };
    try {
      // faces: found in the background after the import
      const imp = await fetch(`${server.url}/api/import`, { method: 'POST', headers: { 'x-filename': 'face.mp4' }, body: readFileSync(faceVideo()) });
      const { asset } = await imp.json() as { asset: { id: string } };
      const faces = async () => ((await (await fetch(`${server.url}/api/state`)).json()) as { analysis: Record<string, { faces?: unknown }> }).analysis[asset.id]?.faces;
      await expect.poll(faces, { timeout: 90_000, interval: 250 }).toBeTruthy();
      note();
      // a still, rendered in the server process by the in-app assistant's render_frame
      const chat = await fetch(`${server.url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Kijk even' }) });
      expect(chat.status).toBe(202);
      const reply = async () => ((await (await fetch(`${server.url}/api/chat`)).json()) as { running: boolean; messages: { role: string; tools?: unknown[] }[] });
      await expect.poll(async () => { note(); return (await reply()).running; }, { timeout: 60_000, interval: 50 }).toBe(false);
      expect((await reply()).messages.at(-1)).toMatchObject({ role: 'assistant', tools: [{ name: 'render_frame', status: 'done' }] });
      // the frame reached the model as an image
      const answer = api.seen.filter((x) => x.path.startsWith('/v1/messages'))[1].body as { messages: { content: { type: string; content?: { type: string }[] }[] }[] };
      expect(answer.messages.at(-1)!.content[0].content!.some((b) => b.type === 'image')).toBe(true);
      note();
      // an export, in a render session with parallel render pages. Followed as the studio follows it, by
      // its 'export' events; she closes the project while it renders.
      const ws = new WebSocket(`${server.url.replace('http', 'ws')}/ws`);
      const rendering = new Promise<void>((resolve) => ws.addEventListener('message', (e) => {
        note();
        const m = JSON.parse(String(e.data)) as { type: string; status?: string; stage?: string; progress?: number };
        if (m.type === 'export' && m.status === 'running' && m.stage === 'render' && (m.progress ?? 0) > 0) resolve();
      }));
      await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
      await fetch(`${server.url}/api/export`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ preset: 'tiktok', quality: 'small' }) });
      await rendering;
      note();
      ws.close();
      expect(seen.size).toBeGreaterThan(0);
    } finally {
      await server.stop();
      await api.close();
    }
    // every Chromium process the project started has ended with it: none is left behind as an orphan
    await expect.poll(() => [...seen].filter(([pid]) => running(pid)), { timeout: 5_000 }).toEqual([]);
  }, 240_000);

  it('accepts only a short list of absolute paths to import', () => {
    const abs = process.platform === 'win32' ? 'C:\\Users\\lars\\clip.mp4' : '/Users/lars/clip.mp4';
    expect(importPaths([abs])).toEqual([abs]);
    expect(importPaths([])).toBeNull();
    expect(importPaths('/Users/lars/clip.mp4')).toBeNull();
    expect(importPaths(['clip.mp4'])).toBeNull();
    expect(importPaths([abs, 42])).toBeNull();
    expect(importPaths(Array.from({ length: 201 }, () => abs))).toBeNull();
  });

  it('creates a new project in the server process', async () => {
    const dir = join(tempDir(), 'Nieuwe reel');
    const server = await startServerProcess(dir, { fork: nodeFork, entry: join(SRC, 'server-process.ts'), env: process.env as Record<string, string>, agentConfig, currentProjectFile: join(tempDir(), 'c.json'), create: { name: 'Nieuwe reel' } });
    try {
      expect(server.name).toBe('Nieuwe reel');
      expect(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).name).toBe('Nieuwe reel');
    } finally {
      await server.stop();
    }
  });

  it('says why when the server cannot open the project, instead of hanging', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: 'kapot' }));
    await expect(startServerProcess(dir, { fork: nodeFork, entry: join(SRC, 'server-process.ts'), env: process.env as Record<string, string>, agentConfig, currentProjectFile: join(tempDir(), 'c.json') }))
      .rejects.toThrow(/project\.json is invalid/);
  });

  /** A server process that only does what the test tells it to. */
  function fakeChild() {
    const child = Object.assign(new EventEmitter(), {
      pid: 4242, stdout: null, stderr: null, sent: [] as unknown[], killed: 0,
      postMessage(m: unknown) { child.sent.push(m); },
      kill() { child.killed++; setImmediate(() => child.emit('exit', 15)); return true; },
    });
    return child;
  }

  it('fails, with a message, when the server process dies before it is ready', async () => {
    const child = fakeChild();
    const started = startServerProcess(tempDir(), { fork: () => child, entry: 'x', env: {}, agentConfig, currentProjectFile: 'c.json' });
    child.emit('exit', 1);
    await expect(started).rejects.toThrow(/stopped/i);
  });

  it('forwards an import by path to the server process and answers when it is done', async () => {
    const child = fakeChild();
    const started = startServerProcess(tempDir(), { fork: () => child, entry: 'x', env: {}, agentConfig, currentProjectFile: 'c.json' });
    child.emit('message', { type: 'ready', url: 'http://127.0.0.1:1', name: 'P' });
    const server = await started;
    const ok = server.importFiles(['/a.mp4', '/b.mp4']);
    const bad = server.importFiles(['/c.mp4']);
    const [m1, m2] = child.sent as { type: string; id: number; paths: string[] }[];
    expect([m1, m2].map((m) => [m.type, m.paths])).toEqual([['import', ['/a.mp4', '/b.mp4']], ['import', ['/c.mp4']]]);
    child.emit('message', { type: 'imported', id: m2.id, error: 'Cannot read /c.mp4' });
    child.emit('message', { type: 'imported', id: m1.id });
    await expect(ok).resolves.toBeUndefined();
    await expect(bad).rejects.toThrow('Cannot read /c.mp4');
    // the process ends while an import is under way: the import fails instead of hanging
    const lost = server.importFiles(['/d.mp4']);
    child.emit('exit', 1);
    await expect(lost).rejects.toThrow(/stopped/i);
  });

  it('kills the whole tree when the server process does not stop in time, not only the server process', async () => {
    const child = fakeChild();
    const trees: number[] = [];
    const started = startServerProcess(tempDir(), {
      fork: () => child, entry: 'x', env: {}, agentConfig, currentProjectFile: 'c.json', stopTimeoutMs: 50,
      killTree: async (pid) => { trees.push(pid); setImmediate(() => child.emit('exit', 9)); },
    });
    child.emit('message', { type: 'ready', url: 'http://127.0.0.1:1', name: 'P' });
    await (await started).stop();
    expect(trees).toEqual([4242]);
    expect(child.killed).toBe(0);
    // when the tree cannot be killed, the server process itself still is
    const other = fakeChild();
    const s2 = startServerProcess(tempDir(), {
      fork: () => other, entry: 'x', env: {}, agentConfig, currentProjectFile: 'c.json', stopTimeoutMs: 50,
      killTree: async () => { throw new Error('ps not found'); },
    });
    other.emit('message', { type: 'ready', url: 'http://127.0.0.1:1', name: 'P' });
    await (await s2).stop();
    expect(other.killed).toBe(1);
  });

  it.runIf(process.platform !== 'win32')('killProcessTree ends a process and the tools it started', async () => {
    // a stand-in server that starts a tool (sleep) and ignores the polite signal
    const server = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('node:child_process').spawn('sleep', ['60'], { stdio: 'ignore' }); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
    const tool = async () => (await execFileAsync('ps', ['-A', '-o', 'pid=,ppid=', '-o', 'comm='])).stdout.split('\n').map((l) => l.trim().split(/\s+/)).find(([, ppid, comm]) => Number(ppid) === server.pid && comm === 'sleep');
    await expect.poll(tool, { timeout: 5_000 }).toBeTruthy();
    const toolPid = Number((await tool())![0]);
    await killProcessTree(server.pid!);
    await expect.poll(() => running(server.pid!) || running(toolPid), { timeout: 5_000 }).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('kills the tools a crashed server process reported, so none is left behind', async () => {
    // a stand-in server process: it reports its tools as server-process.ts does, starts one and crashes
    const pidFile = join(tempDir(), 'tool.pid');
    const entry = join(tempDir(), 'crashing-server.ts');
    writeFileSync(entry, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      `import { reportToolPids } from ${JSON.stringify(join(SRC, 'tool-pids.ts'))};`,
      'const post = (m: unknown) => { if (process.connected) process.send?.(m as object); };',
      'reportToolPids(post);',
      "post({ type: 'ready', url: 'http://127.0.0.1:1', name: 'Crash' });",
      "const tool = spawn('sleep', ['60'], { stdio: 'ignore' });",
      `writeFileSync(${JSON.stringify(pidFile)}, String(tool.pid));`,
      "setTimeout(() => process.kill(process.pid, 'SIGKILL'), 300);",
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const killed: number[] = [];
    const server = await startServerProcess(tempDir(), {
      fork: nodeFork, entry, env: process.env as Record<string, string>, agentConfig, currentProjectFile: join(tempDir(), 'c.json'),
      killTree: async (pid) => { killed.push(pid); await killProcessTree(pid); },
    });
    await new Promise((r) => server.on('exit', r));
    const toolPid = Number(readFileSync(pidFile, 'utf8'));
    try {
      expect(killed).toEqual([toolPid]);
      await expect.poll(() => running(toolPid), { timeout: 5_000 }).toBe(false);
    } finally {
      try { process.kill(toolPid, 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it('killProcessTree uses taskkill /T on Windows', async () => {
    const calls: [string, string[]][] = [];
    await killProcessTree(4242, { platform: 'win32', exec: async (cmd, args) => { calls.push([cmd, args]); return ''; } });
    expect(calls).toEqual([['taskkill', ['/T', '/F', '/PID', '4242']]]);
  });

  it('asks the server process to stop, and kills it when it does not exit in time', async () => {
    const child = fakeChild();
    const started = startServerProcess(tempDir(), { fork: () => child, entry: 'x', env: {}, agentConfig, currentProjectFile: 'c.json', stopTimeoutMs: 50 });
    child.emit('message', { type: 'ready', url: 'http://127.0.0.1:1', name: 'P' });
    const server = await started;
    await server.stop();
    expect(child.sent).toEqual([{ type: 'stop' }]);
    expect(child.killed).toBe(1);
    // a second stop has nothing left to do
    await server.stop();
    expect(child.killed).toBe(1);
  });
});

describe('open the AI app', () => {
  function deps(over: Partial<OpenDeps> = {}) {
    const calls: unknown[][] = [];
    const d: OpenDeps = {
      exec: async (cmd, args) => { calls.push(['exec', cmd, args]); },
      exists: () => true,
      openPath: async (p) => { calls.push(['openPath', p]); return ''; },
      openExternal: async (url) => { calls.push(['openExternal', url]); },
      env: { LOCALAPPDATA: 'C:\\Users\\l\\AppData\\Local' },
      ...over,
    };
    return { d, calls };
  }

  it('opens the installed app on a Mac by its bundle id', async () => {
    const claude = deps();
    expect(await openAiApp('claude', 'darwin', claude.d)).toBe('app');
    expect(claude.calls).toEqual([['exec', 'open', ['-b', 'com.anthropic.claudefordesktop']]]);
    const chatgpt = deps();
    expect(await openAiApp('chatgpt', 'darwin', chatgpt.d)).toBe('app');
    expect(chatgpt.calls).toEqual([['exec', 'open', ['-b', 'com.openai.chat']]]);
  });

  it('falls back to the website when the Mac app is not installed', async () => {
    const { d, calls } = deps({ exec: async () => { throw new Error('unable to find application'); } });
    expect(await openAiApp('chatgpt', 'darwin', d)).toBe('web');
    expect(calls).toEqual([['openExternal', 'https://chatgpt.com']]);
  });

  it('starts Claude from its Windows install folder when it is there', async () => {
    const { d, calls } = deps();
    expect(await openAiApp('claude', 'win32', d)).toBe('app');
    expect(calls).toEqual([['openPath', 'C:\\Users\\l\\AppData\\Local\\AnthropicClaude\\claude.exe']]);
  });

  it('uses the website on Windows when Claude is missing, would not open, or for ChatGPT', async () => {
    const missing = deps({ exists: () => false });
    expect(await openAiApp('claude', 'win32', missing.d)).toBe('web');
    expect(missing.calls).toEqual([['openExternal', 'https://claude.ai']]);
    const failed = deps({ openPath: async () => 'Failed to open path' });
    expect(await openAiApp('claude', 'win32', failed.d)).toBe('web');
    expect(failed.calls).toEqual([['openExternal', 'https://claude.ai']]);
    const noEnv = deps({ env: {} });
    expect(await openAiApp('claude', 'win32', noEnv.d)).toBe('web');
    const chatgpt = deps();
    expect(await openAiApp('chatgpt', 'win32', chatgpt.d)).toBe('web');
    expect(chatgpt.calls).toEqual([['openExternal', 'https://chatgpt.com']]);
  });

  it('uses the website on Linux', async () => {
    const { d, calls } = deps();
    expect(await openAiApp('claude', 'linux', d)).toBe('web');
    expect(calls).toEqual([['openExternal', 'https://claude.ai']]);
  });
});
