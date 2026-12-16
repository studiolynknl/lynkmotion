import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';

/**
 * Environment variables that point the engine at the tools bundled with the app
 * (resources/tools/…, resources/studio). Only tools that exist are set, so a development run
 * falls back to FFmpeg, Chromium and whisper on the system.
 */
export function toolEnv(resourcesDir: string, platform: NodeJS.Platform, userDataDir: string): Record<string, string> {
  const exe = (name: string) => (platform === 'win32' ? `${name}.exe` : name);
  const env: Record<string, string> = {};
  const set = (key: string, path: string) => {
    if (existsSync(path)) env[key] = path;
  };
  set('LYNK_FFMPEG', join(resourcesDir, 'tools', 'ffmpeg', exe('ffmpeg')));
  set('LYNK_FFPROBE', join(resourcesDir, 'tools', 'ffmpeg', exe('ffprobe')));
  set('LYNK_CHROMIUM_PATH', join(resourcesDir, 'tools', 'chromium', exe('chrome-headless-shell')));
  set('LYNK_WHISPER_BIN', join(resourcesDir, 'tools', 'whisper', exe('whisper-cli')));
  if (env.LYNK_WHISPER_BIN) env.LYNK_WHISPER_MODELS = join(userDataDir, 'whisper-models');
  if (existsSync(join(resourcesDir, 'studio', 'render.html'))) env.LYNK_STUDIO_DIST = join(resourcesDir, 'studio');
  return env;
}

/**
 * A test hook of the app's own end-to-end tests: LYNK_DESKTOP_USER_DATA (a data folder of the test's own),
 * LYNK_DESKTOP_TEST_PICK (the folder a native dialog would pick) or LYNK_DESKTOP_TEST_ENDPOINTS (a fake
 * provider API to check keys against). Read only when the app runs for those
 * tests (LYNK_DESKTOP_TEST=1), so a variable left over in her environment can never move her settings or
 * pick a folder for her.
 */
export function testHook(env: NodeJS.ProcessEnv, name: 'LYNK_DESKTOP_USER_DATA' | 'LYNK_DESKTOP_TEST_PICK' | 'LYNK_DESKTOP_TEST_ENDPOINTS'): string | null {
  return env.LYNK_DESKTOP_TEST === '1' ? env[name] || null : null;
}

/**
 * The app's data folder (Electron's `userData`) without Electron, for the bundled `lynk` command:
 * %APPDATA%\Lynk Motion on Windows. Under test, the folder the app was given (see testHook).
 */
export function userDataDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const test = testHook(env, 'LYNK_DESKTOP_USER_DATA');
  if (test) return test;
  // the platform's own separators, not the running system's, so the answer is the same wherever it is computed
  if (platform === 'win32') return win32.join(env.APPDATA ?? win32.join(home, 'AppData', 'Roaming'), 'Lynk Motion');
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'Lynk Motion');
  return posix.join(env.XDG_CONFIG_HOME ?? posix.join(home, '.config'), 'Lynk Motion');
}

export interface Resources {
  /** The resources folder (tools/, studio/, bin/): apps/desktop/vendor in development. */
  dir: string;
  /** LYNK_* variables for the bundled tools and the built studio (apply them with applyToolEnv). */
  env: Record<string, string>;
}

/**
 * The app's resources, one lookup for the app (main) and the `lynk` command bundled with it, so both use
 * the same tools. `appPath` is the folder that holds dist/ (Electron's `app.getAppPath()`): <resources>/app
 * when installed, apps/desktop in development, where tools fetched for packaging sit in vendor/ and the
 * studio is this checkout's build.
 */
export function resolveResources(appPath: string, isPackaged: boolean, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home = homedir()): Resources {
  const dir = isPackaged ? dirname(appPath) : join(appPath, 'vendor');
  const vars = toolEnv(dir, platform, userDataDir(platform, env, home));
  const dev = resolve(appPath, '..', 'studio', 'dist');
  if (!vars.LYNK_STUDIO_DIST && existsSync(join(dev, 'render.html'))) vars.LYNK_STUDIO_DIST = dev;
  return { dir, env: vars };
}

/**
 * Whether `appPath` is an installed app's: its parent is the resources folder (Resources in a macOS app
 * bundle). The bundled `lynk` runs without Electron's `app`, so it tells by the folder.
 */
export function installedAt(appPath: string): boolean {
  return basename(dirname(appPath)).toLowerCase() === 'resources';
}

/** Bundled tools first, but a variable the user set themselves still wins. */
export function applyToolEnv(env: NodeJS.ProcessEnv, tools: Record<string, string>): void {
  for (const [k, v] of Object.entries(tools)) if (!env[k]) env[k] = v;
}

/** The `lynk` command shipped with the app: lynk.cmd on Windows, a shell script on macOS. */
export function lynkCommand(resourcesDir: string, platform: NodeJS.Platform): string {
  return join(resourcesDir, 'bin', platform === 'win32' ? 'lynk.cmd' : 'lynk');
}
