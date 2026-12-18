/** The universal Mac app ships the tools twice, one slice per architecture; the app runs the slice of the architecture it runs as. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { applyToolEnv, MissingToolError, offerMoveToApplications, resolveResources, TOOLS, toolEnv, toolsDir, userDataDir } from '../src/paths.ts';
import { startStrings } from '../src/welcome.ts';

/** An installed Mac app's Resources folder with a tool slice per architecture in `archs`. */
function macResources(archs: string[]) {
  const res = join(tempDir(), 'Lynk Motion.app', 'Contents', 'Resources');
  for (const arch of archs) {
    for (const rel of Object.values(TOOLS)) {
      mkdirSync(join(res, 'tools', `darwin-${arch}`, rel, '..'), { recursive: true });
      writeFileSync(join(res, 'tools', `darwin-${arch}`, rel), '');
    }
  }
  mkdirSync(join(res, 'studio'), { recursive: true });
  writeFileSync(join(res, 'studio', 'render.html'), '');
  return res;
}

const sliceEnv = (res: string, arch: string, user: string) => ({
  LYNK_FFMPEG: join(res, 'tools', `darwin-${arch}`, 'ffmpeg', 'ffmpeg'),
  LYNK_FFPROBE: join(res, 'tools', `darwin-${arch}`, 'ffmpeg', 'ffprobe'),
  LYNK_CHROMIUM_PATH: join(res, 'tools', `darwin-${arch}`, 'chromium', 'chrome-headless-shell'),
  LYNK_WHISPER_BIN: join(res, 'tools', `darwin-${arch}`, 'whisper', 'whisper-cli'),
  LYNK_WHISPER_MODELS: join(user, 'whisper-models'),
  LYNK_STUDIO_DIST: join(res, 'studio'),
});

describe('tool slices of the universal Mac app', () => {
  it('picks darwin-arm64 tools on arm64 and darwin-x64 under Rosetta', () => {
    const res = macResources(['x64', 'arm64']);
    const user = join(tempDir(), 'Jan de Vries');
    expect(toolsDir(res, 'arm64', 'darwin')).toBe(join(res, 'tools', 'darwin-arm64'));
    expect(toolsDir(res, 'x64', 'darwin')).toBe(join(res, 'tools', 'darwin-x64'));
    // process.arch decides: arm64 natively on Apple silicon, x64 on Intel and under Rosetta
    expect(toolsDir(res, undefined, 'darwin')).toBe(join(res, 'tools', `darwin-${process.arch}`));
    expect(toolEnv(res, 'darwin', user, 'arm64')).toEqual(sliceEnv(res, 'arm64', user));
    expect(toolEnv(res, 'darwin', user, 'x64')).toEqual(sliceEnv(res, 'x64', user));

    // the app (main) and the bundled lynk resolve the same slice
    const home = tempDir();
    const appPath = join(res, 'app');
    const installed = resolveResources(appPath, true, {}, 'darwin', home, 'arm64');
    expect(installed.dir).toBe(res);
    expect(installed.env).toEqual(sliceEnv(res, 'arm64', userDataDir('darwin', {}, home)));
    expect(resolveResources(appPath, true, {}, 'darwin', home, 'x64').env).toEqual(sliceEnv(res, 'x64', userDataDir('darwin', {}, home)));

    // Windows (and Linux) keep one tools folder
    expect(toolsDir(res, 'x64', 'win32')).toBe(join(res, 'tools'));
    expect(toolsDir(res, 'x64', 'linux')).toBe(join(res, 'tools'));
  });

  it('fails naming the missing tool when a slice is absent', () => {
    const user = tempDir();
    const res = macResources(['x64', 'arm64']);
    const ffmpeg = join(res, 'tools', 'darwin-arm64', 'ffmpeg', 'ffmpeg');
    rmSync(ffmpeg);
    const failure = (() => {
      try {
        toolEnv(res, 'darwin', user, 'arm64');
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(failure).toBeInstanceOf(MissingToolError);
    expect((failure as MissingToolError).file).toBe(ffmpeg);
    expect((failure as MissingToolError).message).toContain(ffmpeg);
    // the other slice is whole, so the app runs under Rosetta
    expect(toolEnv(res, 'darwin', user, 'x64')).toEqual(sliceEnv(res, 'x64', user));

    // a whole slice left out of the build: the first tool of that slice is named
    const intelOnly = macResources(['x64']);
    expect(() => toolEnv(intelOnly, 'darwin', user, 'arm64')).toThrow(join(intelOnly, 'tools', 'darwin-arm64', 'ffmpeg', 'ffmpeg'));
    expect(() => resolveResources(join(intelOnly, 'app'), true, {}, 'darwin', tempDir(), 'arm64')).toThrow(MissingToolError);
    // only the other tools missing: each is named in turn
    const res2 = macResources(['x64', 'arm64']);
    rmSync(join(res2, 'tools', 'darwin-arm64', 'whisper', 'whisper-cli'));
    expect(() => toolEnv(res2, 'darwin', user, 'arm64')).toThrow(join(res2, 'tools', 'darwin-arm64', 'whisper', 'whisper-cli'));

    // no slices at all is a development run: the tools on the system are used
    expect(toolEnv(tempDir(), 'darwin', user, 'arm64')).toEqual({});

    // the app says so at start, in Dutch and English, naming the file
    for (const lang of ['nl', 'en'] as const) expect(startStrings(lang).toolMissing(ffmpeg)).toContain(ffmpeg);
    const main = readFileSync(resolve(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toMatch(/instanceof MissingToolError/);
    expect(main).toMatch(/toolMissing\(/);
    expect(readFileSync(resolve(import.meta.dirname, '..', 'src', 'cli.ts'), 'utf8')).toMatch(/instanceof MissingToolError/);
  });

  it('fails when an installed Mac app has lost its whole tools folder, instead of using the system tools', () => {
    const res = macResources([]);
    const appPath = join(res, 'app');
    const failure = (() => {
      try {
        resolveResources(appPath, true, {}, 'darwin', tempDir(), 'arm64');
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(failure).toBeInstanceOf(MissingToolError);
    expect((failure as MissingToolError).file).toBe(join(res, 'tools', 'darwin-arm64', 'ffmpeg', 'ffmpeg'));
    expect(() => resolveResources(appPath, true, {}, 'darwin', tempDir(), 'x64')).toThrow(join(res, 'tools', 'darwin-x64', 'ffmpeg', 'ffmpeg'));
    // a development checkout without fetched tools still uses the system's
    const desktop = join(tempDir(), 'desktop');
    mkdirSync(join(desktop, 'vendor'), { recursive: true });
    expect(resolveResources(desktop, false, {}, 'darwin', tempDir(), 'arm64').env.LYNK_FFMPEG).toBeUndefined();
  });

  it('lets a LYNK_* variable she set stand in for a missing bundled tool', () => {
    const res = macResources(['x64', 'arm64']);
    const appPath = join(res, 'app');
    rmSync(join(res, 'tools', 'darwin-arm64', 'ffmpeg', 'ffmpeg'));
    const env: NodeJS.ProcessEnv = { LYNK_FFMPEG: '/opt/ffmpeg/bin/ffmpeg' };
    const found = resolveResources(appPath, true, env, 'darwin', tempDir(), 'arm64');
    applyToolEnv(env, found.env);
    expect(env.LYNK_FFMPEG).toBe('/opt/ffmpeg/bin/ffmpeg');
    expect(env.LYNK_FFPROBE).toBe(join(res, 'tools', 'darwin-arm64', 'ffmpeg', 'ffprobe'));
    // a tool without a variable of her own must still be there
    rmSync(join(res, 'tools', 'darwin-arm64', 'whisper', 'whisper-cli'));
    expect(() => resolveResources(appPath, true, { LYNK_FFMPEG: '/opt/ffmpeg/bin/ffmpeg' }, 'darwin', tempDir(), 'arm64')).toThrow(join(res, 'tools', 'darwin-arm64', 'whisper', 'whisper-cli'));
    // every tool her own: the app starts without any bundled tools
    const bare = macResources([]);
    const own = { LYNK_FFMPEG: '/o/ffmpeg', LYNK_FFPROBE: '/o/ffprobe', LYNK_CHROMIUM_PATH: '/o/chrome-headless-shell', LYNK_WHISPER_BIN: '/o/whisper-cli' };
    const all = { ...own };
    applyToolEnv(all, resolveResources(join(bare, 'app'), true, own, 'darwin', tempDir(), 'arm64').env);
    expect(all).toMatchObject(own);
  });
});

describe('moving the Mac app to Applications', () => {
  const EXE = 'Lynk Motion.app/Contents/MacOS/Lynk Motion';
  const ask = (exePath: string, o: { platform?: NodeJS.Platform; inApplications?: boolean; declined?: string } = {}) =>
    offerMoveToApplications({ platform: o.platform ?? 'darwin', inApplications: o.inApplications ?? false, exePath, version: '0.3.1', declined: o.declined });

  it('offers the move when the app runs from a place that goes away: App Translocation or the disk image', () => {
    // opened from Downloads: macOS runs it from a random, read-only mount
    expect(ask(`/private/var/folders/x1/abc/T/AppTranslocation/0F1E2D3C-4B5A/d/${EXE}`)).toBe(true);
    // straight from the DMG
    expect(ask(`/Volumes/Lynk Motion 0.3.1-universal/${EXE}`)).toBe(true);
  });

  it('does not offer it in Applications, from another lasting folder, on Windows, or again for a version she declined', () => {
    expect(ask(`/Applications/${EXE}`, { inApplications: true })).toBe(false);
    expect(ask(`/Users/an/Applications/${EXE}`, { inApplications: true })).toBe(false);
    expect(ask(`/Users/an/Tools/${EXE}`)).toBe(false);
    expect(ask('C:\\Users\\an\\AppData\\Local\\Programs\\Lynk Motion\\Lynk Motion.exe', { platform: 'win32' })).toBe(false);
    expect(ask(`/Volumes/Lynk Motion/${EXE}`, { declined: '0.3.1' })).toBe(false);
    // a new version asks once more
    expect(ask(`/Volumes/Lynk Motion/${EXE}`, { declined: '0.3.0' })).toBe(true);
  });
});
