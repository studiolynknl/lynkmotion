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
