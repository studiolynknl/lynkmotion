/**
 * Starting the desktop app in the end-to-end tests: the development build (app.e2e.test.ts) or a
 * packaged one (packaged.e2e.test.ts), launched the same way.
 */
import { spawn } from 'node:child_process';
import { _electron, type ElectronApplication, type Page } from 'playwright-core';

/** On Linux without a display, an Xvfb server: the variables to launch the app with, and how to stop it. */
export async function startDisplay(): Promise<{ env: Record<string, string>; stop: () => void }> {
  if (process.platform !== 'linux' || process.env.DISPLAY) return { env: {}, stop: () => {} };
  const display = `:${90 + (process.pid % 9)}`;
  const xvfb = spawn('Xvfb', [display, '-screen', '0', '1600x1000x24'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 800));
  return { env: { DISPLAY: display }, stop: () => xvfb.kill() };
}

export interface LaunchOptions {
  /** Electron (with the app folder in `args`) or the packaged app's executable. */
  executablePath: string;
  args?: string[];
  /** The app's data folder, a test's own (a test hook, see paths.ts testHook). */
  userData: string;
  /** Variables on top of this process's, after the test hooks: they can switch those off. */
  env?: Record<string, string>;
  lang?: string;
}

export async function launchApp(o: LaunchOptions): Promise<{ app: ElectronApplication; page: Page; errors: string[] }> {
  const app = await _electron.launch({
    executablePath: o.executablePath,
    args: [...(o.args ?? []), ...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...(o.lang ? [`--lang=${o.lang}`] : [])],
    // LYNK_DESKTOP_TEST=1: the app reads its test hooks (the data folder, the picked folder) only then
    env: { ...process.env, LYNK_DESKTOP_TEST: '1', LYNK_DESKTOP_USER_DATA: o.userData, ...o.env } as Record<string, string>,
    timeout: 60_000,
  });
  const page = await app.firstWindow();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { app, page, errors };
}
