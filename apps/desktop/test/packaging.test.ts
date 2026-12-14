/** The packaging config, lynk.cmd and the bundle have to agree; a mismatch only shows in the installed app. */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const config = JSON.parse(read('electron-builder.json'));
const pkg = JSON.parse(read('package.json'));
const listed = (file: string, name: string) => JSON.parse(new RegExp(`${name} = (\\[[^\\]]*\\])`).exec(read(file))![1].replace(/'/g, '"'));

describe('Windows packaging', () => {
  it('publishes updates to draft releases of studiolynknl/lynkmotion', () => {
    expect(config.publish).toEqual([{ provider: 'github', owner: 'studiolynknl', repo: 'lynkmotion', releaseType: 'draft' }]);
  });

  it('builds a per-user x64 NSIS installer whose file name survives GitHub (no spaces)', () => {
    expect(config.win.target).toEqual([{ target: 'nsis', arch: ['x64'] }]);
    expect(config.nsis).toMatchObject({ oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true });
    expect(config.win.artifactName).not.toMatch(/\s/);
  });

  it('ships the tools, the studio and lynk.cmd where the app and lynk.cmd look for them', () => {
    expect(config.asar).toBe(false); // lynk.cmd runs resources/app/dist/cli.mjs directly
    expect(config.extraResources).toEqual([
      { from: '../vendor/tools', to: 'tools' },
      { from: '../../studio/dist', to: 'studio' },
      { from: '../resources/bin', to: 'bin' },
    ]);
    const cmd = read('resources/bin/lynk.cmd');
    expect(cmd).toContain(`"%~dp0..\\..\\${config.productName}.exe"`);
    expect(cmd).toContain('"%~dp0..\\app\\dist\\cli.mjs" %*');
    expect(cmd.split('\n').slice(0, -1).every((l) => l.endsWith('\r'))).toBe(true);
    expect(config.productName).toBe(pkg.productName);
  });

  it('installs every package the bundle leaves out, apart from Electron and optional native add-ons', () => {
    const external = listed('scripts/bundle.mjs', 'EXTERNAL') as string[];
    const runtime = listed('scripts/stage.mjs', 'RUNTIME') as string[];
    expect(runtime.sort()).toEqual(external.filter((n) => !['electron', 'bufferutil', 'utf-8-validate'].includes(n)).sort());
    for (const name of runtime) expect(pkg.dependencies[name], name).toBeTruthy();
  });
});
