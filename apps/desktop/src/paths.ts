import { existsSync } from 'node:fs';
import { join } from 'node:path';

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
 * The app's data folder (Electron's `userData`) without Electron, for the bundled `lynk` command:
 * %APPDATA%\Lynk Motion on Windows.
 */
export function userDataDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === 'win32') return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Lynk Motion');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Lynk Motion');
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'Lynk Motion');
}

/** Bundled tools first, but a variable the user set themselves still wins. */
export function applyToolEnv(env: NodeJS.ProcessEnv, tools: Record<string, string>): void {
  for (const [k, v] of Object.entries(tools)) if (!env[k]) env[k] = v;
}

/** The `lynk` command shipped with the app: lynk.cmd on Windows, a shell script on macOS. */
export function lynkCommand(resourcesDir: string, platform: NodeJS.Platform): string {
  return join(resourcesDir, 'bin', platform === 'win32' ? 'lynk.cmd' : 'lynk');
}
