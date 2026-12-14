/**
 * End-to-end: start the bundled desktop app (Electron) and drive it like a person would.
 * Needs the studio bundle (`pnpm build`). On Linux without a display, an Xvfb server is started.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectStore } from '@lynkmotion/engine';
import { tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ELECTRON = createRequire(join(ROOT, 'package.json'))('electron') as unknown as string;

let xvfb: ChildProcess | undefined;
const env: Record<string, string> = {};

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

async function launch(userData: string, extra: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page; errors: string[] }> {
  const app = await _electron.launch({
    executablePath: ELECTRON,
    args: [ROOT, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: { ...process.env, ...env, LYNK_DESKTOP_USER_DATA: userData, ...extra } as Record<string, string>,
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
      expect(await first.page.textContent('#version')).toBe(`v${JSON.parse((await import('node:fs')).readFileSync(join(ROOT, 'package.json'), 'utf8')).version}`);
      await first.page.click('[data-testid=new-project]');
      // a new project is empty: it opens on "Klaar voor Claude"
      await first.page.waitForSelector('[data-testid=waiting-screen]', { timeout: 30_000 });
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
      await second.page.waitForSelector('[data-testid=waiting-screen]', { timeout: 30_000 });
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

    const { app, page, errors } = await launch(tempDir('lynk-desktop-'), { LYNK_DESKTOP_TEST_PICK: dir });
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
      expect(await page.textContent('[data-testid=welcome-error]')).toMatch(/no project\.json/i);
    } finally {
      await app.close();
    }
  });
});
