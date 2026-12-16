/** The universal Mac app ships the tools twice, one slice per architecture; the app runs the slice of the architecture it runs as. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { MissingToolError, resolveResources, TOOLS, toolEnv, toolsDir, userDataDir } from '../src/paths.ts';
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
});
