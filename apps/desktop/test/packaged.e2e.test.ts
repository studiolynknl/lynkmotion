/**
 * End-to-end on a packaged app: start it once, open a project and close it. The release workflow runs
 * this on the Windows and macOS builds before it keeps them, so a release that crashes at launch never ships.
 *   LYNK_PACKAGED_APP      the app's executable (win-unpacked/Lynk Motion.exe, Lynk Motion.app/Contents/MacOS/Lynk Motion)
 *   LYNK_PACKAGED_PROJECT  a project folder with a clip on the timeline (the release smoke test makes one)
 * Skipped without them.
 */
import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { launchApp, startDisplay } from './electron-app.ts';

const APP = process.env.LYNK_PACKAGED_APP;
const PROJECT = process.env.LYNK_PACKAGED_PROJECT;

describe.runIf(APP && PROJECT)('packaged app (LYNK_PACKAGED_APP, LYNK_PACKAGED_PROJECT)', () => {
  let display: Awaited<ReturnType<typeof startDisplay>> | undefined;
  beforeAll(async () => {
    display = await startDisplay();
  });
  afterAll(() => display?.stop());

  it('starts, opens the project and closes', async () => {
    const userData = tempDir('lynk-packaged-');
    // no update check: this build is not released yet
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ autoUpdate: false }));
    const { app, page, errors } = await launchApp({
      executablePath: APP!,
      userData,
      env: { ...display!.env, LYNK_CONFIG_DIR: tempDir('lynk-config-'), LYNK_DESKTOP_TEST_PICK: PROJECT! },
    });
    try {
      expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(true);
      await page.waitForSelector('[data-testid=welcome]', { timeout: 60_000 });
      await page.click('[data-testid=open-project]');
      await page.waitForSelector('[data-testid=viewer-canvas]', { timeout: 60_000 });
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())).toContain(basename(PROJECT!));
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
