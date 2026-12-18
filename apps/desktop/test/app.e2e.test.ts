/**
 * End-to-end: start the bundled desktop app (Electron) and drive it like a person would.
 * Needs the studio bundle (`pnpm build`). On Linux without a display, an Xvfb server is started.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectStore } from '@lynkmotion/engine';
import { tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';
import { headerText, startFakeApi } from '../../cli/test/fake-providers.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ELECTRON = createRequire(join(ROOT, 'package.json'))('electron') as unknown as string;

let xvfb: ChildProcess | undefined;
// the app's studio servers write in the user config folder (who is connected): a folder of these tests' own
const env: Record<string, string> = { LYNK_CONFIG_DIR: tempDir('lynk-config-') };

beforeAll(async () => {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'bundle.mjs')], { stdio: 'inherit' });
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    const display = `:${90 + (process.pid % 9)}`;
    xvfb = spawn('Xvfb', [display, '-screen', '0', '1600x1000x24'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 800));
    env.DISPLAY = display;
  }
});

afterAll(() => {
  xvfb?.kill();
});

async function launch(userData: string, extra: Record<string, string> = {}, lang?: string): Promise<{ app: ElectronApplication; page: Page; errors: string[] }> {
  const app = await _electron.launch({
    executablePath: ELECTRON,
    args: [ROOT, ...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...(lang ? [`--lang=${lang}`] : [])],
    // LYNK_DESKTOP_TEST=1: the app reads its test hooks (the data folder, the picked folder) only then
    env: { ...process.env, ...env, LYNK_DESKTOP_TEST: '1', LYNK_DESKTOP_USER_DATA: userData, ...extra } as Record<string, string>,
    timeout: 60_000,
  });
  const page = await app.firstWindow();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { app, page, errors };
}

describe('desktop app', () => {
  it('creates a project from the welcome screen, then finds it again under recent projects', async () => {
    const userData = tempDir('lynk-desktop-');
    const projectDir = join(tempDir(), 'Mijn eerste reel');

    const first = await launch(userData, { LYNK_DESKTOP_TEST_PICK: projectDir });
    try {
      await first.page.waitForSelector('[data-testid=welcome]');
      expect(await first.page.locator('[data-testid=recent-item]').count()).toBe(0);
      await first.page.click('[data-testid=new-project]');
      // a new project is empty: it opens on "Wat wil je maken?"
      await first.page.waitForSelector('[data-testid=start-screen]', { timeout: 30_000 });
      expect(existsSync(join(projectDir, 'project.json'))).toBe(true);
      expect(await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())).toContain('Mijn eerste reel');
      expect(first.errors).toEqual([]);
    } finally {
      await first.app.close();
    }

    const second = await launch(userData);
    try {
      await second.page.waitForSelector('[data-testid=welcome]');
      const item = second.page.locator('[data-testid=recent-item]');
      expect(await item.count()).toBe(1);
      expect(await item.textContent()).toContain('Mijn eerste reel');
      await item.click();
      await second.page.waitForSelector('[data-testid=start-screen]', { timeout: 30_000 });
    } finally {
      await second.app.close();
    }
  });

  it('opens an existing project and exports it from inside the app', async () => {
    const dir = join(tempDir(), 'Klant video');
    mkdirSync(dir);
    const store = await ProjectStore.init(dir, { name: 'Klant video' });
    const talk = await store.importMedia(testMedia().talk, { id: 'm_talk' });
    const r = await store.apply([{ op: 'clip.add', trackId: store.project.tracks[0].id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0, duration: 1.5 } }]);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    store.close();

    const userData = tempDir('lynk-desktop-');
    const { app, page, errors } = await launch(userData, { LYNK_DESKTOP_TEST_PICK: dir });
    try {
      await page.waitForSelector('[data-testid=welcome]');
      await page.click('[data-testid=open-project]');
      await page.waitForSelector('[data-testid=viewer-canvas]', { timeout: 30_000 });
      await page.click('[data-testid=export-open]');
      await page.waitForSelector('[data-testid=export-dialog]');
      await page.click('[data-testid=export-start]');
      await page.waitForSelector('[data-testid=export-result]', { timeout: 110_000 });
      const exports = join(dir, 'exports');
      const files = existsSync(exports) ? (await import('node:fs')).readdirSync(exports).filter((f) => f.endsWith('.mp4')) : [];
      expect(files).toHaveLength(1);
      expect(statSync(join(exports, files[0])).size).toBeGreaterThan(10_000);
      // inside the app the primary action shows the file in its folder
      expect(await page.locator('[data-testid=export-download]').count()).toBe(0);
      await app.evaluate(({ shell }) => {
        const g = globalThis as unknown as { shown: string[] };
        g.shown = [];
        shell.showItemInFolder = (path: string) => { g.shown.push(path); };
      });
      await page.click('[data-testid=export-open-folder]');
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { shown: string[] }).shown)).toEqual([join(exports, files[0])]);
      // the page cannot ask to show files outside the project
      expect(await page.evaluate(() => (window as unknown as { lynkDesktop: { showItemInFolder(p: string): Promise<boolean> } }).lynkDesktop.showItemInFolder('/etc/passwd'))).toBe(false);
      await page.keyboard.press('Escape');
      await page.locator('[data-testid=export-dialog]').waitFor({ state: 'detached' });

      // Help › Connect an AI agent opens the dialog in the page
      await app.evaluate(({ Menu }) => {
        const help = Menu.getApplicationMenu()!.items.find((i) => i.label === 'Help')!;
        const item = help.submenu!.items.find((i) => i.label === 'Connect an AI agent…')!;
        (item.click as () => void)();
      });
      const connect = page.locator('[data-testid=connect-dialog]');
      await connect.waitFor();
      await expect.poll(() => page.inputValue('[data-testid=connect-config]')).not.toBe('');
      // the app's own lynk: development runs use node and the CLI of this checkout
      expect(JSON.parse(await page.inputValue('[data-testid=connect-config]')).mcpServers.lynkmotion).toEqual({ command: 'node', args: [resolve(ROOT, '..', 'cli', 'bin', 'lynk.mjs'), 'mcp'] });
      await page.keyboard.press('Escape');
      await connect.waitFor({ state: 'detached' });

      // automatic updates: a switch in Instellingen, kept in the app's settings
      await page.click('[data-testid=settings-open]');
      const updates = page.locator('[data-testid=settings-auto-update]');
      await updates.waitFor();
      expect(await updates.getAttribute('aria-checked')).toBe('true');
      await updates.click();
      await expect.poll(() => JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).autoUpdate).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('says so when the chosen folder is not a project', async () => {
    const empty = tempDir();
    const { app, page } = await launch(tempDir('lynk-desktop-'), { LYNK_DESKTOP_TEST_PICK: empty });
    try {
      await page.waitForSelector('[data-testid=welcome]');
      await page.click('[data-testid=open-project]');
      await page.waitForSelector('[data-testid=welcome-error]');
      expect(await page.textContent('[data-testid=welcome-error]')).toMatch(/project\.json/);
    } finally {
      await app.close();
    }
  });
});

describe('Compatibele weergave (Windows)', () => {
  it('is read at start, switched in Instellingen › Algemeen, and offers Nu herstarten until the app restarts', async () => {
    const userData = tempDir('lynk-desktop-');
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ recent: [], autoUpdate: true, compatibleDisplay: true }));
    const { app, page, errors } = await launch(userData, {}, 'nl');
    let quit = false;
    try {
      // the switch Chromium read at start: DirectComposition is off on Windows only
      expect(await app.evaluate(({ app }) => app.commandLine.hasSwitch('disable-direct-composition'))).toBe(process.platform === 'win32');
      await page.waitForSelector('[data-testid=welcome]');
      await page.click('[data-testid=settings-open]');
      const dlg = page.locator('[data-testid=settings-dialog]');
      await dlg.waitFor();
      await dlg.getByRole('tab', { name: 'Algemeen' }).click();
      await dlg.locator('[data-testid=settings-auto-update]').waitFor();
      const toggle = dlg.locator('[data-testid=settings-compatible-display]');
      if (process.platform !== 'win32') {
        // only Windows draws through DirectComposition: elsewhere there is no such setting
        expect(await toggle.count()).toBe(0);
        expect(await page.evaluate(() => (window as unknown as { lynkDesktop: { getCompatibleDisplay(): Promise<unknown> } }).lynkDesktop.getCompatibleDisplay())).toBeNull();
        expect(errors).toEqual([]);
        return;
      }
      expect(await dlg.textContent()).toContain('Compatibele weergave');
      expect(await toggle.getAttribute('aria-checked')).toBe('true');
      // as the app started: nothing to restart for
      expect(await dlg.locator('[data-testid=settings-restart]').count()).toBe(0);
      await toggle.click();
      await expect.poll(() => JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).compatibleDisplay).toBe(false);
      const note = dlg.locator('[data-testid=settings-restart-note]');
      await note.waitFor();
      expect(await note.textContent()).toBe('Werkt na herstarten.');
      // switched back: as the app started again, so the note goes
      await toggle.click();
      await note.waitFor({ state: 'detached' });
      await toggle.click();
      await note.waitFor();
      // Nu herstarten: the app asks Electron to start it again, and quits
      const marker = join(userData, 'relaunched');
      await app.evaluate(({ app }, file) => {
        const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
        app.relaunch = () => fs.writeFileSync(file, 'yes');
      }, marker);
      const closed = app.waitForEvent('close');
      await dlg.locator('[data-testid=settings-restart]').click();
      await closed;
      quit = true;
      expect(readFileSync(marker, 'utf8')).toBe('yes');
      expect(errors).toEqual([]);
    } finally {
      if (!quit) await app.close();
    }
  });
});

/** A settings file that lists these project folders as recent, newest first. */
function withRecent(dirs: string[]): string {
  const userData = tempDir('lynk-desktop-');
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ recent: dirs, autoUpdate: true }));
  return userData;
}

async function emptyProject(name: string): Promise<string> {
  const dir = join(tempDir(), name);
  mkdirSync(dir);
  (await ProjectStore.init(dir, { name })).close();
  return dir;
}

/**
 * The FFmpeg, Chromium and Electron processes running on this computer now: each FFmpeg with its CPU time,
 * start, parent and command line (whose paths name the test that started it), and how many of the others
 * with their CPU time together.
 */
function toolProcesses(): string {
  let rows: { pid: string; name: string; cpuS: number; started: string; ppid: string; command: string }[];
  try {
    if (process.platform === 'win32') {
      const script = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(ffmpeg|ffprobe|chrome|headless_shell|electron)' } | "
        + "ForEach-Object { '{0}|{1}|{2}|{3:HH:mm:ss}|{4}|{5}' -f $_.ProcessId, ($_.Name -replace '\\.exe$', ''), (($_.KernelModeTime + $_.UserModeTime) / 1e7), $_.CreationDate, $_.ParentProcessId, $_.CommandLine }";
      rows = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 20_000 }).split(/\r?\n/).filter(Boolean).map((l) => {
        const [pid, name, cpu, started, ppid, ...command] = l.split('|');
        return { pid, name, cpuS: Number(cpu.replace(',', '.')), started, ppid, command: command.join('|') };
      });
    } else {
      rows = execFileSync('ps', ['-eo', 'pid=,ppid=,times=,etimes=,comm=,args='], { encoding: 'utf8', timeout: 20_000 }).split('\n').map((l) => l.trim().split(/\s+/))
        .filter((c) => /^(ffmpeg|ffprobe|chrome|headless_shell|electron)/.test(c[4] ?? ''))
        .map(([pid, ppid, cpu, age, name, ...command]) => ({ pid, name, cpuS: Number(cpu), started: new Date(Date.now() - Number(age) * 1000).toISOString().slice(11, 19), ppid, command: command.join(' ') }));
    }
  } catch (e) {
    return `(could not list them: ${(e as Error).message.split('\n')[0]})`;
  }
  const ffmpeg = rows.filter((r) => /^ff/.test(r.name)).map((r) => `\n  ${r.name} ${r.pid} (CPU ${r.cpuS.toFixed(1)} s, since ${r.started}, parent ${r.ppid}): ${r.command.slice(0, 240)}`);
  const others = new Map<string, { n: number; cpuS: number }>();
  for (const r of rows.filter((r) => !/^ff/.test(r.name))) {
    const o = others.get(r.name) ?? { n: 0, cpuS: 0 };
    others.set(r.name, { n: o.n + 1, cpuS: o.cpuS + r.cpuS });
  }
  return [ffmpeg.length ? ffmpeg.join('') : 'no FFmpeg', ...[...others].map(([name, o]) => `${o.n} ${name} (CPU ${o.cpuS.toFixed(1)} s together)`)].join('; ');
}

/**
 * The times at which a test opening a project saw each step, from its click on: the window's navigation,
 * the waiting screen, and what main logged (the server process's start and output). On a slow CI machine
 * it says where the time went; `report()` adds the FFmpeg and Chromium processes still running.
 */
function openTimeline(page: Page, userData: string) {
  const t0 = Date.now();
  const marks: string[] = [];
  const mark = (what: string, at = Date.now()) => marks.push(`+${((at - t0) / 1000).toFixed(2)} s ${what}`);
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) mark(`navigated to ${f.url().slice(0, 80)}`); });
  page.on('load', () => mark('page loaded'));
  const mainLog = () => {
    try {
      return readFileSync(join(userData, 'logs', 'main.log'), 'utf8').split('\n').filter((l) => Date.parse(l.slice(0, 24)) >= t0 - 1000)
        .map((l) => `+${((Date.parse(l.slice(0, 24)) - t0) / 1000).toFixed(2)} s main.log: ${l.slice(25, 300)}`);
    } catch {
      return [];
    }
  };
  return {
    mark,
    report: (processes = true) => [...marks, ...mainLog()].sort((a, b) => parseFloat(a.slice(1)) - parseFloat(b.slice(1))).join('\n')
      + (processes ? `\nprocesses now: ${toolProcesses()}` : ''),
  };
}

/**
 * Click a recent project and wait for the studio's waiting screen; when it does not come, say what the
 * window shows instead, when each step came and what else runs, so a failure on a CI machine can be read
 * from its log. Every run prints the steps' times.
 */
async function openRecent(page: Page, userData: string, name: string, timeout = 30_000) {
  const steps = openTimeline(page, userData);
  steps.mark(`before the click, processes: ${toolProcesses()}`);
  await page.locator('[data-testid=recent-item]', { hasText: name }).click();
  steps.mark('clicked');
  try {
    await page.waitForSelector('[data-testid=start-screen]', { timeout });
    steps.mark('start screen');
    console.log(`opening ${name}:\n${steps.report(false)}`);
  } catch (e) {
    const shows = await page.evaluate(() => ({
      url: location.href,
      splash: !!document.querySelector('.splash'),
      stage: document.querySelector('.app')?.getAttribute('data-stage') ?? null,
      text: document.body?.innerText.slice(0, 300) ?? '',
    })).catch((err: Error) => ({ error: err.message }));
    throw new Error(`${(e as Error).message}\nthe window shows ${JSON.stringify(shows)}\nopening ${name}:\n${steps.report()}`);
  }
}

const testids = (page: Page, selector: string) => page.locator(selector).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.testid ?? ''));

describe('welcome screen', () => {
  it('welcome lists recent projects as cards with New project first', async () => {
    const tuin = join(tempDir(), 'Mijn tuin');
    mkdirSync(tuin);
    const store = await ProjectStore.init(tuin, { name: 'Mijn tuin' });
    const talk = await store.importMedia(testMedia().talk, { id: 'm_talk' });
    const r = await store.apply([{ op: 'clip.add', trackId: store.project.tracks[0].id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0, duration: 1.5 } }]);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    store.close();
    const taart = await emptyProject('Appeltaart bakken');
    const fresh = join(tempDir(), 'Nieuwe planten');

    const { app, page, errors } = await launch(withRecent([tuin, taart]), { LYNK_DESKTOP_TEST_PICK: fresh }, 'nl');
    try {
      await page.waitForSelector('[data-testid=recent-item]');
      expect(await page.getAttribute('html', 'lang')).toBe('nl');
      expect(await page.textContent('h1')).toBe('Je projecten');
      expect(await page.textContent('[data-testid=new-project]')).toBe('Nieuw project');
      expect(await page.textContent('[data-testid=open-project]')).toBe('Project openen');
      // the grid: the New project card, then the projects, newest first
      expect(await testids(page, '[data-testid=project-cards] > li > button:first-child')).toEqual(['new-project-card', 'recent-item', 'recent-item']);
      expect(await page.textContent('[data-testid=new-project-card]')).toBe('Nieuw project');
      const cards = page.locator('[data-testid=recent-item]');
      expect(await cards.nth(0).locator('.card-name').textContent()).toBe('Mijn tuin');
      expect(await cards.nth(0).locator('.card-meta').textContent()).toBe('9:16 · 0:02');
      expect(await cards.nth(0).locator('.card-when').textContent()).toBe('Vandaag');
      expect(await cards.nth(1).locator('.card-name').textContent()).toBe('Appeltaart bakken');
      expect(await cards.nth(1).locator('.card-meta').textContent()).toBe('9:16');
      // a first-frame thumbnail when the project has footage, a neutral placeholder when not
      const thumb = cards.nth(0).locator('img[data-testid=recent-thumb]');
      expect(await thumb.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
      await expect.poll(() => thumb.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      expect(await cards.nth(1).locator('img').count()).toBe(0);
      expect(await cards.nth(1).locator('[data-testid=recent-placeholder]').count()).toBe(1);
      // brand type ships with the app
      const fonts = await page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/"/g, '')); });
      expect(fonts).toContain('Inter');
      expect(fonts).toContain('Bricolage Grotesque');
      // lime only on the one primary action (and the logo)
      const lime = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => getComputedStyle(e).backgroundColor === 'rgb(201, 244, 92)').map((e) => (e as HTMLElement).dataset.testid ?? e.tagName));
      expect(lime).toEqual(['new-project']);
      // the New project card starts a project like the button does
      await page.click('[data-testid=new-project-card]');
      await page.waitForSelector('[data-testid=start-screen]', { timeout: 30_000 });
      expect(existsSync(join(fresh, 'project.json'))).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('shows only the New project card and an invitation when there are no projects, in English on an English system', async () => {
    const { app, page, errors } = await launch(tempDir('lynk-desktop-'), {}, 'en-US');
    try {
      await page.waitForSelector('[data-testid=welcome-empty]');
      expect(await page.getAttribute('html', 'lang')).toBe('en');
      expect(await page.textContent('h1')).toBe('Your projects');
      expect(await testids(page, '[data-testid=project-cards] > li > button:first-child')).toEqual(['new-project-card']);
      expect((await page.textContent('[data-testid=welcome-empty]'))?.trim()).not.toBe('');
      expect(await page.textContent('[data-testid=new-project]')).toBe('New project');
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('reaches every card with the keyboard, shows the accent focus ring and forgets a project', async () => {
    const dir = await emptyProject('Wandeling Posbank');
    const userData = withRecent([dir]);
    const { app, page } = await launch(userData, {}, 'nl');
    try {
      await page.waitForSelector('[data-testid=recent-item]');
      const order: string[] = [];
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press('Tab');
        order.push(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid ?? document.activeElement?.tagName ?? ''));
      }
      const at = (id: string) => order.indexOf(id);
      for (const id of ['open-project', 'new-project', 'new-project-card', 'recent-item', 'recent-forget']) expect(at(id), `${id} in ${order.join(',')}`).toBeGreaterThanOrEqual(0);
      expect(at('open-project')).toBeLessThan(at('new-project'));
      expect(at('new-project-card')).toBeLessThan(at('recent-item'));
      expect(at('recent-item')).toBeLessThan(at('recent-forget'));

      await page.focus('[data-testid=recent-item]');
      const ring = await page.$eval('[data-testid=recent-item]', (e) => { const s = getComputedStyle(e); return [s.outlineStyle, s.outlineWidth, s.outlineColor, s.outlineOffset]; });
      expect(ring).toEqual(['solid', '2px', 'rgb(201, 244, 92)', '2px']);
      // the remove button is visible while it has focus
      await page.focus('[data-testid=recent-forget]');
      await expect.poll(() => page.$eval('[data-testid=recent-forget]', (e) => getComputedStyle(e).opacity)).toBe('1');
      expect(await page.getAttribute('[data-testid=recent-forget]', 'aria-label')).toContain('Wandeling Posbank');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid=welcome-empty]');
      expect(await page.locator('[data-testid=recent-item]').count()).toBe(0);
      // focus stays on the grid instead of falling back to the page
      expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid)).toBe('new-project-card');
      expect(JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).recent).toEqual([]);
      expect(existsSync(join(dir, 'project.json'))).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('settings across projects', () => {
  it('keeps language, Rustige beweging and safe zones when another project opens, and the start screen speaks the saved language', async () => {
    const a = await emptyProject('Eerste');
    const b = await emptyProject('Tweede');
    const userData = withRecent([a, b]);
    const { app, page, errors } = await launch(userData, {}, 'nl');
    const open = async (name: string) => {
      await page.locator('[data-testid=recent-item]', { hasText: name }).click();
      await page.waitForSelector('[data-testid=start-screen]', { timeout: 30_000 });
    };
    try {
      await page.waitForSelector('[data-testid=recent-item]');
      await open('Eerste');
      // the project knows where it is open, for `lynk mcp` without a folder
      expect(JSON.parse(readFileSync(join(userData, 'current-project.json'), 'utf8')).dir).toBe(a);
      await page.click('[data-testid=settings-open]');
      const dlg = page.locator('[data-testid=settings-dialog]');
      await dlg.waitFor();
      await dlg.getByRole('switch', { name: 'Veilige zones tonen' }).click();
      await dlg.getByRole('radio', { name: 'Aan' }).click();
      await dlg.getByRole('radio', { name: 'English' }).click();
      await expect.poll(() => JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).prefs).toEqual({ lang: 'en', motion: 'on', safeZones: false });
      await page.keyboard.press('Escape');

      // back to the start screen: English now, on a Dutch system
      // the page goes away while the call runs: do not wait for its answer
      await page.evaluate(() => { void (window as unknown as { lynkDesktop: { welcome(): Promise<unknown> } }).lynkDesktop.welcome(); });
      await page.waitForSelector('[data-testid=recent-item]');
      expect(await page.getAttribute('html', 'lang')).toBe('en');
      expect(await page.textContent('h1')).toBe('Your projects');
      expect(existsSync(join(userData, 'current-project.json'))).toBe(false);

      // another project, on another port: the same settings
      await open('Tweede');
      expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
      expect(await page.locator('.app').getAttribute('data-reduced-motion')).not.toBeNull();
      await page.click('[data-testid=settings-open]');
      await dlg.waitFor();
      expect(await dlg.locator('h2').textContent()).toBe('Settings');
      expect(await dlg.getByRole('switch', { name: 'Show safe zones' }).getAttribute('aria-checked')).toBe('false');
      expect(await dlg.getByRole('radio', { name: 'On' }).getAttribute('aria-checked')).toBe('true');
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('settings on the start screen', () => {
  /** The key field, by its label (the hint shown in its place has the same label). */
  const keyField = (dlg: ReturnType<Page['locator']>, label: string) => dlg.getByLabel(label, { exact: true }).and(dlg.locator('input'));

  it('the start screen opens Settings', async () => {
    // a stand-in for the provider: no real key, no real API
    const fake = await startFakeApi();
    const KEY = `sk-proj-${'testkey'.repeat(6)}9b2c`;
    const dir = await emptyProject('Met sleutel');
    const userData = withRecent([dir]);
    const { app, page, errors } = await launch(userData, { LYNK_DESKTOP_TEST_ENDPOINTS: JSON.stringify({ claude: fake.url, chatgpt: fake.url }) }, 'nl');
    try {
      // a Linux test machine has no keychain: Electron's in-memory password stands in for it, so safeStorage can encrypt
      const encryption = await app.evaluate(({ safeStorage }) => {
        if (process.platform === 'linux' && !safeStorage.isEncryptionAvailable()) safeStorage.setUsePlainTextEncryption(true);
        return safeStorage.isEncryptionAvailable();
      });
      expect(encryption).toBe(true);
      await page.waitForSelector('[data-testid=recent-item]');
      const open = page.locator('[data-testid=settings-open]');
      expect(await open.getAttribute('aria-label')).toBe('Instellingen');
      await open.click();
      const dlg = page.locator('[data-testid=settings-dialog]');
      await dlg.waitFor();
      expect(await dlg.locator('h2').textContent()).toBe('Instellingen');
      expect(await dlg.textContent()).toContain('Geldt voor al je projecten.');
      // from the start screen it opens on AI-assistent, as on R3-01
      expect(await dlg.getByRole('tab', { name: 'AI-assistent' }).getAttribute('aria-selected')).toBe('true');

      // the assistant's calls answer this page: choose ChatGPT, save a key, see it work
      await dlg.getByRole('radio', { name: /ChatGPT/ }).click();
      await keyField(dlg, 'Sleutel van OpenAI').fill(KEY);
      await dlg.getByRole('button', { name: 'Bewaren' }).click();
      await dlg.locator('[data-testid=settings-key-status]', { hasText: 'Werkt. Bewaard op deze computer.' }).waitFor({ timeout: 40_000 });
      expect(await dlg.locator('[data-testid=settings-key-hint]').textContent()).toBe('sk-proj-••••••••••9b2c');
      expect(await page.content()).not.toContain(KEY);
      expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(KEY);
      // checked with the provider (the fake), with the key; kept encrypted, never as text
      expect(fake.seen.some((s) => headerText(s).includes(KEY))).toBe(true);
      const saved = readFileSync(join(userData, 'settings.json'), 'utf8');
      expect(saved).not.toContain(KEY);
      expect(JSON.parse(saved).assistant.provider).toBe('chatgpt');
      expect(JSON.parse(saved).keys.chatgpt).toBeTruthy();

      // Waar vind ik mijn sleutel?: the provider's own page, in the system browser
      await app.evaluate(({ shell }) => {
        const g = globalThis as unknown as { opened: string[] };
        g.opened = [];
        shell.openExternal = (async (url: string) => { g.opened.push(url); }) as typeof shell.openExternal;
      });
      await dlg.getByRole('link', { name: 'Waar vind ik mijn sleutel?' }).click();
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)).toEqual(['https://platform.openai.com/api-keys']);
      // main opens only those two pages, whatever a page asks for
      expect(await page.evaluate(() => (window as unknown as { lynkDesktop: { openKeyPage(p: string): Promise<boolean> } }).lynkDesktop.openKeyPage('https://example.com'))).toBe(false);
      expect(await app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)).toEqual(['https://platform.openai.com/api-keys']);
      expect(page.url()).toMatch(/^file:/);

      // Algemeen: the same settings as in a project, automatic updates included
      await dlg.getByRole('tab', { name: 'Algemeen' }).click();
      expect(await dlg.getByRole('switch', { name: 'Automatisch bijwerken' }).isVisible()).toBe(true);

      // Koppelen opens the connect dialog, with the app's own MCP config
      await dlg.getByRole('tab', { name: 'AI-assistent' }).click();
      await dlg.locator('[data-testid=settings-connect]').click();
      const connect = page.locator('[data-testid=connect-dialog]');
      await connect.waitFor();
      await expect.poll(() => page.inputValue('[data-testid=connect-config]')).not.toBe('');
      expect(JSON.parse(await page.inputValue('[data-testid=connect-config]')).mcpServers.lynkmotion.args.at(-1)).toBe('mcp');
      await page.keyboard.press('Escape');
      await connect.waitFor({ state: 'detached' });
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('settings-open');

      // English, chosen here: the start screen speaks it once Settings closes
      await open.click();
      await dlg.waitFor();
      await dlg.getByRole('tab', { name: 'Algemeen' }).click();
      await dlg.getByRole('radio', { name: 'English' }).click();
      expect(await dlg.locator('h2').textContent()).toBe('Settings');
      await page.keyboard.press('Escape');
      await dlg.waitFor({ state: 'detached' });
      await expect.poll(() => page.textContent('h1')).toBe('Your projects');
      expect(await open.getAttribute('aria-label')).toBe('Settings');

      // a project's studio sees the same provider and key: they apply to every project
      await openRecent(page, userData, 'Met sleutel');
      await page.click('[data-testid=settings-open]');
      await dlg.waitFor();
      await dlg.getByRole('tab', { name: 'AI assistant' }).click();
      await dlg.locator('[data-testid=settings-key-hint]', { hasText: 'sk-proj-••••••••••9b2c' }).waitFor();
      expect(await dlg.getByRole('radio', { name: /ChatGPT/ }).getAttribute('aria-checked')).toBe('true');

      // Remove key: main drops it from settings.json, and the status is no key
      await dlg.getByRole('button', { name: 'Remove key' }).click();
      await keyField(dlg, 'OpenAI key').waitFor();
      expect(await dlg.locator('[data-testid=settings-key-hint]').count()).toBe(0);
      expect(JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).keys.chatgpt).toBeFalsy();
      const after = await page.evaluate(() => (window as unknown as { lynkDesktop: { assistant: { get(): Promise<{ status: string; keyHint: string | null }> } } }).lynkDesktop.assistant.get());
      expect(after).toMatchObject({ status: 'missing', keyHint: null });
      expect(errors).toEqual([]);
    } finally {
      await app.close();
      await fake.close();
    }
  }, 120_000);
});

describe('IPC trust for Settings', () => {
  it('only the start screen and the studio get the connect config and the key calls; another file: page gets nothing', async () => {
    const userData = withRecent([]);
    const other = join(userData, 'other.html');
    writeFileSync(other, '<!doctype html><title>other</title><p>other</p>');
    const { app, page } = await launch(userData, {}, 'nl');
    type Bridge = { agentConfig(): Promise<unknown>; openKeyPage(p: string): Promise<boolean>; assistant: { get(): Promise<unknown> }; info(): Promise<unknown>; getPrefs(): Promise<unknown>; getAutoUpdate(): Promise<unknown> };
    try {
      await page.waitForSelector('[data-testid=welcome]');
      // the start screen: its own config for "Andere AI-app koppelen"
      const mine = await page.evaluate(() => (window as unknown as { lynkDesktop: Bridge }).lynkDesktop.agentConfig()) as { config: { mcpServers: Record<string, unknown> } } | null;
      expect(mine?.config.mcpServers.lynkmotion).toBeTruthy();
      // the same bridge in another file: page of the app's own
      const opened = app.waitForEvent('window');
      await app.evaluate(({ BrowserWindow }, { url, preload }) => {
        const w = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, sandbox: true } });
        void w.loadURL(url);
      }, { url: pathToFileURL(other).href, preload: join(ROOT, 'dist', 'preload.cjs') });
      const stranger = await opened;
      await stranger.waitForLoadState();
      expect(stranger.url()).toMatch(/^file:.*other\.html$/);
      const answers = await stranger.evaluate(async () => {
        const b = (window as unknown as { lynkDesktop: Bridge }).lynkDesktop;
        return { config: await b.agentConfig(), keyPage: await b.openKeyPage('claude'), assistant: await b.assistant.get(), info: await b.info(), prefs: await b.getPrefs(), autoUpdate: await b.getAutoUpdate() };
      });
      expect(answers.config).toBeNull();
      // nor the app's other calls: her recent projects, her settings
      expect([answers.info, answers.prefs, answers.autoUpdate]).toEqual([null, null, null]);
      expect(answers.keyPage).toBe(false);
      // nothing about her keys either (the studio reads null as NOT_ALLOWED)
      expect(answers.assistant).toBeNull();
    } finally {
      await app.close();
    }
  }, 60_000);
});

describe('the window keeps its own pages', () => {
  it('does not navigate to a file dropped on it (or any other file: page)', async () => {
    const userData = withRecent([]);
    const other = join(userData, 'dropped.html');
    writeFileSync(other, '<!doctype html><title>dropped</title><p>dropped</p>');
    const { app, page } = await launch(userData, {}, 'nl');
    try {
      await page.waitForSelector('[data-testid=welcome]');
      const welcome = page.url();
      // a dropped file reaches main as a navigation of the page
      await page.evaluate((url) => { location.href = url; }, pathToFileURL(other).href);
      await new Promise((r) => setTimeout(r, 1_000));
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getURL())).toBe(welcome);
      expect(await page.locator('[data-testid=welcome]').count()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('goes back to the start screen when a project from the menu cannot be opened, instead of a dead studio', async () => {
    const good = await emptyProject('Werkt');
    const broken = join(tempDir(), 'Kapot');
    mkdirSync(broken);
    writeFileSync(join(broken, 'project.json'), JSON.stringify({ name: 'Kapot' }));
    const userData = withRecent([good]);
    const { app, page } = await launch(userData, {}, 'nl');
    try {
      await openRecent(page, userData, 'Werkt');
      await app.evaluate(({ dialog }, dir) => {
        const g = globalThis as unknown as { shownErrors: string[] };
        g.shownErrors = [];
        dialog.showMessageBox = (async (...args: unknown[]) => { g.shownErrors.push((args.at(-1) as { message: string }).message); return { response: 0, checkboxChecked: false }; }) as typeof dialog.showMessageBox;
        // File › Open project… picks the broken project
        process.env.LYNK_DESKTOP_TEST_PICK = dir;
      }, broken);
      await app.evaluate(({ Menu }) => {
        const file = Menu.getApplicationMenu()!.items.find((i) => i.label === 'File')!;
        (file.submenu!.items.find((i) => i.label === 'Open project…')!.click as () => void)();
      });
      // the open project closes first, then the broken one fails to start: seconds, not one
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { shownErrors: string[] }).shownErrors), { timeout: 30_000 }).toEqual([expect.stringMatching(/project\.json is invalid/)]);
      await page.waitForSelector('[data-testid=welcome]', { timeout: 30_000 });
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())).toBe('Lynk Motion');
      // the start screen works: the good project opens again
      await openRecent(page, userData, 'Werkt');
    } finally {
      await app.close();
    }
  }, 120_000);

  it('opens a project even when settings.json cannot be read (the recent list is not worth failing an open)', async () => {
    const dir = await emptyProject('Toch open');
    const userData = tempDir('lynk-desktop-');
    // a settings.json that cannot be read: here a folder, on Windows a file a virus scanner holds
    mkdirSync(join(userData, 'settings.json'));
    const { app, page } = await launch(userData, { LYNK_DESKTOP_TEST_PICK: dir }, 'nl');
    try {
      await page.waitForSelector('[data-testid=welcome]');
      await page.click('[data-testid=open-project]');
      await page.waitForSelector('[data-testid=start-screen]', { timeout: 30_000 });
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())).toContain('Toch open');
      const mainLog = () => { try { return readFileSync(join(userData, 'logs', 'main.log'), 'utf8'); } catch { return ''; } };
      await expect.poll(mainLog, { timeout: 5_000 }).toMatch(/could not add .* to the recent projects/);
    } finally {
      await app.close();
    }
  }, 60_000);

  it('reloads the page and logs it when the renderer process crashes', async () => {
    const userData = withRecent([]);
    const { app, page } = await launch(userData, {}, 'nl');
    try {
      await page.waitForSelector('[data-testid=welcome]');
      await page.evaluate(() => { (window as unknown as { beforeCrash: boolean }).beforeCrash = true; });
      // as Electron reports a crashed renderer (a real crash also takes Playwright's own connection to the page down)
      await app.evaluate(({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].webContents;
        wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 139 });
      });
      // a fresh page: the welcome screen again, without what the old page held
      await expect.poll(() => page.evaluate(() => !(window as unknown as { beforeCrash?: boolean }).beforeCrash && !!document.querySelector('[data-testid=welcome]')).catch(() => false), { timeout: 20_000 }).toBe(true);
      const mainLog = () => { try { return readFileSync(join(userData, 'logs', 'main.log'), 'utf8'); } catch { return ''; } };
      await expect.poll(mainLog, { timeout: 5_000 }).toMatch(/render process gone \(crashed, exit code 139\)/);
    } finally {
      await app.close();
    }
  }, 60_000);
});

describe('studio server process', () => {
  /**
   * Speed: the window's process does no project work. LYNK_E2E_FACES=1 measures with face detection on,
   * as the app runs by default (the test suite switches it off).
   */
  it('the window stays responsive while a 60 s clip imports', async () => {
    // a 60 s phone-format clip with sound (117 MB), made for this test
    const clip = join(tempDir(), 'lange-clip.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=60', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=60',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip]);
    const dir = await emptyProject('Lange clip');
    const userData = withRecent([dir]);
    const { app, page, errors } = await launch(userData, { LYNK_DESKTOP_TEST: '1', LYNK_FACES: process.env.LYNK_E2E_FACES ?? '0' }, 'nl');
    type Delay = { maxMs: number; p99Ms: number; meanMs: number; count: number; stalls: { at: string; ms: number; cpuMs: number }[] };
    const loopDelay = (cmd: 'start' | 'stop') => page.evaluate((c) => (window as unknown as { lynkDesktopTest: { loopDelay(c: string): Promise<unknown> } }).lynkDesktopTest.loopDelay(c), cmd) as Promise<Delay | true>;
    try {
      await openRecent(page, userData, 'Lange clip');
      expect(await loopDelay('start')).toBe(true);
      const steps = openTimeline(page, userData);
      await page.setInputFiles('[data-testid=start-file-input]', clip);
      steps.mark('clip chosen');
      // imported and analysed: proxy, waveform and filmstrip are made
      await expect.poll(async () => {
        const s = await page.evaluate(() => fetch('/api/state').then((r) => r.json())) as { project: { media: { id: string }[] }; analysis: Record<string, unknown>; analyzing: string[] };
        return s.project.media.length === 1 && !!s.analysis[s.project.media[0].id] && s.analyzing.length === 0;
      }, { timeout: 240_000, interval: 500 }).toBe(true);
      const d = await loopDelay('stop') as Delay;
      steps.mark('imported and analysed');
      // each hold-up of main's event loop, among what the window and main did then
      for (const st of d.stalls) steps.mark(`main's event loop was held up for the ${st.ms} ms before this (main process CPU in them: ${st.cpuMs} ms)`, Date.parse(st.at));
      console.log(`main-process event-loop delay during a 60 s import: max ${d.maxMs.toFixed(1)} ms, p99 ${d.p99Ms.toFixed(1)} ms, mean ${d.meanMs.toFixed(1)} ms (${d.count} samples)\n${steps.report()}`);
      expect(d.count).toBeGreaterThan(0);
      expect(d.maxMs).toBeLessThan(50);
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  }, 300_000);

  it('imports a chosen or dropped file by its path, without uploading it', async () => {
    const dir = await emptyProject('Op pad');
    const clip = join(tempDir(), 'Mijn clip.mp4');
    writeFileSync(clip, readFileSync(testMedia().talk));
    const userData = withRecent([dir]);
    const { app, page, errors } = await launch(userData, {}, 'nl');
    const uploads: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/api/import')) uploads.push(r.url()); });
    try {
      await openRecent(page, userData, 'Op pad');
      await page.setInputFiles('[data-testid=start-file-input]', clip);
      await page.locator('[data-testid=start-added]', { hasText: '1 video toegevoegd' }).waitFor({ timeout: 30_000 });
      const s = await page.evaluate(() => fetch('/api/state').then((r) => r.json())) as { project: { media: { name: string; path: string }[] } };
      expect(s.project.media.map((m) => [m.name, m.path])).toEqual([['Mijn clip.mp4', 'media/Mijn-clip.mp4']]);
      expect(uploads).toEqual([]);
      expect(existsSync(clip)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('runs the studio server in a utility process, and goes back to the start screen with a message when it crashes', async () => {
    const dir = await emptyProject('Breekbaar');
    const userData = withRecent([dir]);
    const { app, page } = await launch(userData, {}, 'nl');
    try {
      await openRecent(page, userData, 'Breekbaar');
      const pids = await app.evaluate(({ app: a }) => ({ main: process.pid, server: a.getAppMetrics().find((m) => m.type === 'Utility' && m.name === 'Lynk Motion studio server')?.pid }));
      expect(pids.server).toBeTypeOf('number');
      expect(pids.server).not.toBe(pids.main);
      await app.evaluate(({ dialog }) => {
        const g = globalThis as unknown as { shownErrors: string[] };
        g.shownErrors = [];
        dialog.showMessageBox = (async (...args: unknown[]) => { g.shownErrors.push((args.at(-1) as { message: string }).message); return { response: 0, checkboxChecked: false }; }) as typeof dialog.showMessageBox;
      });
      process.kill(pids.server!, 'SIGKILL');
      await page.waitForSelector('[data-testid=welcome]', { timeout: 30_000 });
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { shownErrors: string[] }).shownErrors)).toEqual([expect.stringContaining('onverwacht')]);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())).toBe('Lynk Motion');
      // the project opens again
      await openRecent(page, userData, 'Breekbaar');
    } finally {
      await app.close();
    }
  });

  it('shows why a project cannot be opened when the server process refuses it', async () => {
    const dir = join(tempDir(), 'Kapot');
    mkdirSync(dir);
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: 'Kapot' }));
    const { app, page } = await launch(tempDir('lynk-desktop-'), { LYNK_DESKTOP_TEST_PICK: dir });
    try {
      await page.waitForSelector('[data-testid=welcome]');
      await page.click('[data-testid=open-project]');
      await page.waitForSelector('[data-testid=welcome-error]');
      expect(await page.textContent('[data-testid=welcome-error]')).toMatch(/project\.json is invalid/);
    } finally {
      await app.close();
    }
  });

  it('offers no test hooks outside tests', async () => {
    // not under test: LYNK_DESKTOP_USER_DATA is ignored, so the data folder moves the way Electron allows
    const home = tempDir('lynk-desktop-');
    const userData = tempDir('lynk-desktop-');
    const { app, page } = await launch(userData, { LYNK_DESKTOP_TEST: '', XDG_CONFIG_HOME: home, APPDATA: home });
    try {
      await page.waitForSelector('[data-testid=welcome]');
      expect(await page.evaluate(() => typeof (window as unknown as { lynkDesktopTest?: unknown }).lynkDesktopTest)).toBe('undefined');
      // and LYNK_DESKTOP_USER_DATA was not taken: the data folder is Electron's own
      expect(await app.evaluate(({ app: a }) => a.getPath('userData'))).not.toBe(userData);
    } finally {
      await app.close();
    }
  });
});

/**
 * Screenshot mode, off by default: `LYNK_SCREENSHOTS=1` writes the start screen (canvas screen 01) and
 * Settings opened from it with a working key (R3-01) at 1440x900 and 1280x800 in Dutch and English to
 * docs/screenshots/. The key is a test-only one, checked by a fake provider. The other stages are in the
 * studio e2e.
 */
describe.runIf(process.env.LYNK_SCREENSHOTS === '1')('screenshots of the start screen (LYNK_SCREENSHOTS=1)', () => {
  const OUT = resolve(ROOT, '..', '..', 'docs', 'screenshots');
  // a test-only key, ending as on R3-01; the fake provider says it works
  const SHOT_KEY = `sk-ant-api03-${'shotkey0'.repeat(6)}3f9a`;
  const NAMES = {
    nl: ['Mijn tuin', 'Appeltaart bakken', 'Wandeling Posbank', 'Nieuwe planten'],
    en: ['My garden', 'Apple pie', 'Posbank walk', 'New plants'],
  } as const;

  for (const lang of ['nl', 'en'] as const) {
    it(`start screen with four projects in ${lang}`, async () => {
      mkdirSync(OUT, { recursive: true });
      const [first, ...rest] = NAMES[lang];
      const tuin = join(tempDir(), first);
      mkdirSync(tuin);
      const store = await ProjectStore.init(tuin, { name: first });
      const talk = await store.importMedia(testMedia().talk, { id: 'm_talk' });
      const r = await store.apply([{ op: 'clip.add', trackId: store.project.tracks[0].id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0 } }]);
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      store.close();
      const others: string[] = [];
      for (const [i, name] of rest.entries()) {
        const dir = join(tempDir(), name);
        mkdirSync(dir);
        (await ProjectStore.init(dir, { name, ...(i === 1 ? { width: 1080, height: 1350 } : {}) })).close();
        others.push(dir);
      }
      const fake = await startFakeApi();
      const { app, page } = await launch(withRecent([tuin, ...others]), { LYNK_DESKTOP_TEST_ENDPOINTS: JSON.stringify({ claude: fake.url, chatgpt: fake.url }) }, lang === 'nl' ? 'nl' : 'en-US');
      try {
        // a Linux test machine has no keychain: Electron's in-memory password stands in for it
        await app.evaluate(({ safeStorage }) => {
          if (process.platform === 'linux' && !safeStorage.isEncryptionAvailable()) safeStorage.setUsePlainTextEncryption(true);
        });
        await page.waitForSelector('[data-testid=recent-thumb]');
        for (const [w, h] of [[1440, 900], [1280, 800]] as const) {
          await app.evaluate(({ BrowserWindow }, [cw, ch]) => BrowserWindow.getAllWindows()[0].setContentSize(cw, ch), [w, h]);
          await expect.poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([w, h]);
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await page.mouse.move(w / 2, h - 1);
          await page.waitForTimeout(400);
          await page.screenshot({ path: join(OUT, `01-start-${w}x${h}-${lang}.png`) });

          // R3-01: Settings from the start screen opens on AI-assistent; Claude with a key that works
          await page.click('[data-testid=settings-open]');
          const dlg = page.locator('[data-testid=settings-dialog]');
          await dlg.waitFor();
          if (await dlg.locator('[data-testid=settings-key-hint]').count() === 0) {
            await dlg.locator('[data-testid=settings-key-input]').fill(SHOT_KEY);
            await dlg.locator('[data-testid=settings-key-save]').click();
          }
          await dlg.locator('[data-testid=settings-key-hint]').waitFor({ timeout: 40_000 });
          await dlg.locator('[data-testid=settings-key-status]').waitFor();
          await page.mouse.move(w / 2, h - 1);
          await page.waitForTimeout(400);
          await page.screenshot({ path: join(OUT, `r3-01-instellingen-start-${w}x${h}-${lang}.png`) });
          // closed with the pointer (Klaar), so the next opening shows no keyboard focus ring
          await dlg.locator('.btn.primary').click();
          await dlg.waitFor({ state: 'detached' });
        }
      } finally {
        await app.close();
        await fake.close();
      }
    }, 180_000);
  }
});
