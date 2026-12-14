/**
 * The `lynk` command shipped with the app: the CLI bundle run by the app's own executable in Node
 * mode (ELECTRON_RUN_AS_NODE=1), laid out as in the installed app, must use the bundled tools.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ELECTRON = createRequire(join(ROOT, 'package.json'))('electron') as unknown as string;

let resources: string;
let log: string;

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'bundle.mjs')]);
  // <install>/resources/{app/dist/cli.mjs, tools/ffmpeg/ffmpeg, studio}, as electron-builder lays it out
  resources = join(tempDir(), 'Lynk Motion', 'resources');
  const app = join(resources, 'app');
  mkdirSync(app, { recursive: true });
  cpSync(join(ROOT, 'dist'), join(app, 'dist'), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(app, 'node_modules'), 'junction');
  cpSync(resolve(ROOT, '..', 'studio', 'dist'), join(resources, 'studio'), { recursive: true });
  log = join(resources, 'tools.log');
  mkdirSync(join(resources, 'tools', 'ffmpeg'), { recursive: true });
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const wrapper = join(resources, 'tools', 'ffmpeg', tool);
    writeFileSync(wrapper, `#!/bin/sh\necho ${tool} >> "${log}"\nexec ${tool} "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
});

function lynk(...args: string[]) {
  const r = spawnSync(ELECTRON, [join(resources, 'app', 'dist', 'cli.mjs'), ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', LYNK_FFMPEG: '', LYNK_FFPROBE: '', LYNK_STUDIO_DIST: '' },
    encoding: 'utf8',
    timeout: 180_000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe.runIf(process.platform !== 'win32')('bundled lynk', () => {
  it('creates, edits and exports a project with the tools bundled in the app', () => {
    const dir = join(tempDir(), 'Jan de Vries', 'mijn reel');
    expect(lynk('init', dir, '--name', 'Mijn reel').code).toBe(0);
    const imp = lynk('import', dir, testMedia().talk, '--json', '--no-analyze');
    expect(imp.stderr).toBe('');
    const media = JSON.parse(imp.stdout)[0].id;
    const track = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).tracks[0].id;
    const ops = JSON.stringify([{ op: 'clip.add', trackId: track, clip: { type: 'video', mediaId: media, start: 0, duration: 1 } }]);
    const applied = lynk('ops', dir, ops);
    expect(applied.code, applied.stderr).toBe(0);
    const exp = lynk('export', dir, '--json');
    expect(exp.code, exp.stderr).toBe(0);
    const out = JSON.parse(exp.stdout).file as string;
    expect(existsSync(out)).toBe(true);
    const used = readFileSync(log, 'utf8');
    expect(used).toMatch(/ffmpeg/);
    expect(used).toMatch(/ffprobe/);
  });
});

describe.runIf(process.platform !== 'win32')('bundled lynk in a macOS app bundle', () => {
  it('runs through Contents/Resources/bin/lynk and uses the tools in Contents/Resources/tools', () => {
    // <App>.app/Contents/{MacOS/<App>, Resources/{bin/lynk, app/dist/cli.mjs, tools/ffmpeg/*}}
    const contents = join(tempDir(), 'Lynk Motion.app', 'Contents');
    const res = join(contents, 'Resources');
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    symlinkSync(ELECTRON, join(contents, 'MacOS', 'Lynk Motion'));
    mkdirSync(join(res, 'bin'), { recursive: true });
    cpSync(join(ROOT, 'resources', 'bin', 'lynk'), join(res, 'bin', 'lynk'));
    cpSync(join(resources, 'app', 'dist'), join(res, 'app', 'dist'), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(res, 'app', 'node_modules'), 'junction');
    const macLog = join(res, 'tools.log');
    mkdirSync(join(res, 'tools', 'ffmpeg'), { recursive: true });
    for (const tool of ['ffmpeg', 'ffprobe']) {
      const wrapper = join(res, 'tools', 'ffmpeg', tool);
      writeFileSync(wrapper, `#!/bin/sh\necho ${tool} >> "${macLog}"\nexec ${tool} "$@"\n`);
      chmodSync(wrapper, 0o755);
    }
    const run = (...args: string[]) => spawnSync(join(res, 'bin', 'lynk'), args, {
      env: { ...process.env, LYNK_FFMPEG: '', LYNK_FFPROBE: '' }, encoding: 'utf8', timeout: 120_000,
    });
    const dir = join(tempDir(), 'mijn reel');
    const init = run('init', dir, '--name', 'Mijn reel');
    expect(init.status, init.stderr).toBe(0);
    const imp = run('import', dir, testMedia().talk, '--json', '--no-analyze');
    expect(imp.status, imp.stderr).toBe(0);
    expect(readFileSync(macLog, 'utf8')).toMatch(/ffprobe/);
  });
});
