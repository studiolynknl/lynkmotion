import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';

/** The tools the app ships with, by the variable that points the engine at them: paths in a tools folder, without `.exe`. */
export const TOOLS = {
  LYNK_FFMPEG: 'ffmpeg/ffmpeg',
  LYNK_FFPROBE: 'ffmpeg/ffprobe',
  LYNK_CHROMIUM_PATH: 'chromium/chrome-headless-shell',
  LYNK_WHISPER_BIN: 'whisper/whisper-cli',
} as const;

/**
 * The folder with the tools for this architecture. The universal Mac app holds two slices,
 * tools/darwin-arm64 and tools/darwin-x64, and runs the one of the architecture it runs as: arm64 on
 * Apple silicon, x64 on an Intel Mac and under Rosetta (where process.arch is x64). Windows and
 * Linux have one tools folder.
 */
export function toolsDir(resourcesDir: string, arch: string = process.arch, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? join(resourcesDir, 'tools', `darwin-${arch}`) : join(resourcesDir, 'tools');
}

/** A tool the app ships with is not there: the app is damaged, or a slice was left out of the build. */
export class MissingToolError extends Error {
  constructor(readonly file: string) {
    super(`Lynk Motion is incomplete: ${file} is missing. Install the app again.`);
    this.name = 'MissingToolError';
  }
}

/** Whether `resourcesDir` holds the macOS tool slices (an installed Mac app, or tools fetched for packaging). */
function hasMacSlices(resourcesDir: string): boolean {
  const tools = join(resourcesDir, 'tools');
  return existsSync(tools) && readdirSync(tools).some((name) => name.startsWith('darwin-'));
}

/** What decides whether toolEnv may leave out a tool: whether the app is installed, and the variables already set. */
export interface ToolEnvOptions {
  /** An installed app (Electron's `app.isPackaged`, or the bundled lynk inside one). */
  packaged?: boolean;
  /** The environment the tools are applied to: a LYNK_* variable set there wins over the bundled tool. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Environment variables that point the engine at the tools bundled with the app
 * (resources/tools/…, resources/studio). Only tools that exist are set, so a development run
 * falls back to FFmpeg, Chromium and whisper on the system. On a Mac, an installed app (or a checkout
 * with tool slices) needs every tool of this architecture's slice: a missing one throws
 * MissingToolError, naming the file, rather than letting the app use another FFmpeg or fail later
 * with a vaguer error. A tool whose LYNK_* variable is already set may be missing, since that
 * variable wins (applyToolEnv).
 */
export function toolEnv(resourcesDir: string, platform: NodeJS.Platform, userDataDir: string, arch: string = process.arch, options: ToolEnvOptions = {}): Record<string, string> {
  const exe = platform === 'win32' ? '.exe' : '';
  const dir = toolsDir(resourcesDir, arch, platform);
  const required = platform === 'darwin' && (options.packaged === true || hasMacSlices(resourcesDir));
  const env: Record<string, string> = {};
  for (const [key, rel] of Object.entries(TOOLS)) {
    const path = join(dir, rel + exe);
    if (existsSync(path)) env[key] = path;
    else if (required && !options.env?.[key]) throw new MissingToolError(path);
  }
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
 * studio is this checkout's build. Throws MissingToolError when the Mac app lacks a tool of its slice that
 * no LYNK_* variable in `env` stands in for.
 */
export function resolveResources(appPath: string, isPackaged: boolean, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home = homedir(), arch: string = process.arch): Resources {
  const dir = isPackaged ? dirname(appPath) : join(appPath, 'vendor');
  const vars = toolEnv(dir, platform, userDataDir(platform, env, home), arch, { packaged: isPackaged, env });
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

/**
 * Whether to offer, at launch, to move the Mac app to Applications: it runs from a place that goes away
 * when it quits, a random App Translocation mount (opened from Downloads) or the disk image, so the
 * path the Connect dialog copies for Claude or ChatGPT would stop working. Not again for a version she
 * said no to (`declined`).
 */
export function offerMoveToApplications(o: { platform: NodeJS.Platform; inApplications: boolean; exePath: string; version: string; declined?: string }): boolean {
  if (o.platform !== 'darwin' || o.inApplications || o.declined === o.version) return false;
  return o.exePath.includes('/AppTranslocation/') || o.exePath.startsWith('/Volumes/');
}
