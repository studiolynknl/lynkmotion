/** The packaging config, lynk.cmd / lynk and the bundle have to agree; a mismatch only shows in the installed app. */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module script without types
import { dropEmptySigningEnv, macAutoUpdates, macSigning } from '../scripts/builder-config.mjs';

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

  it('bundles the studio server process next to main.mjs, where main forks it', () => {
    // stage.mjs copies all of dist/, so the entry only has to be bundled there
    expect(read('scripts/bundle.mjs')).toContain("entryPoints: [join(root, 'src', 'server-process.ts')], outfile: join(dist, 'server-process.mjs')");
    expect(read('src/main.ts')).toContain("entry: join(HERE, 'server-process.mjs')");
  });

  it('bundles the assistant key check next to main.mjs, and the provider SDKs into it and the server process', () => {
    expect(read('scripts/bundle.mjs')).toContain("entryPoints: [join(root, 'src', 'key-check.ts')], outfile: join(dist, 'key-check.mjs')");
    expect(read('src/main.ts')).toContain("entry: join(HERE, 'key-check.mjs')");
    // bundled, not installed next to the bundle: neither SDK is external
    const external = listed('scripts/bundle.mjs', 'EXTERNAL') as string[];
    expect(external).not.toContain('@anthropic-ai/sdk');
    expect(external).not.toContain('openai');
  });

  it('ships the face detection model and WASM inside the studio bundle (detection runs offline)', () => {
    // extraResources copies all of studio/dist, so the files only have to be in the build.
    const dir = resolve(ROOT, '../studio/dist/mediapipe');
    expect(existsSync(dir), 'run pnpm build first').toBe(true);
    const files = readdirSync(dir);
    expect(files.some((f) => f.endsWith('.wasm'))).toBe(true);
    expect(files).toContain('face_detection_full_range_sparse.tflite');
    expect(files).toContain('LICENSE.txt');
  });
});

describe('macOS packaging', () => {
  it('builds an Intel dmg (Apple Silicon runs it through Rosetta) and the zip the updater reads, named without spaces', () => {
    expect(config.mac.target).toEqual([{ target: 'dmg', arch: ['x64'] }, { target: 'zip', arch: ['x64'] }]);
    expect(config.mac.artifactName).not.toMatch(/\s/);
    expect(config.mac.category).toBe('public.app-category.video');
  });

  it('ships lynk, a shell script that runs the CLI with the app executable inside the .app bundle', () => {
    const sh = read('resources/bin/lynk');
    expect(sh.startsWith('#!/bin/sh\n')).toBe(true);
    expect(sh).not.toContain('\r');
    // <App>.app/Contents/Resources/bin/lynk → <App>.app/Contents/MacOS/<productName>
    expect(sh).toContain(`/../../MacOS/${config.productName}"`);
    expect(sh).toContain('/../app/dist/cli.mjs" "$@"');
    // executable on checkout: git stores the mode, so this holds on Windows CI as well
    const mode = execFileSync('git', ['ls-files', '--stage', 'resources/bin/lynk'], { cwd: ROOT, encoding: 'utf8' }).split(' ')[0];
    expect(mode).toBe('100755');
  });
});

describe('macOS signing', () => {
  const signed = { CSC_LINK: 'base64-p12', CSC_KEY_PASSWORD: 'x', APPLE_ID: 'a@b.c', APPLE_APP_SPECIFIC_PASSWORD: 'p', APPLE_TEAM_ID: 'T' };

  it('signs with a Developer ID, hardened runtime and notarization when the certificate is provided', () => {
    expect(macSigning(signed)).toEqual({ hardenedRuntime: true, notarize: true, entitlements: '../build-resources/entitlements.mac.plist', entitlementsInherit: '../build-resources/entitlements.mac.plist' });
    expect(macAutoUpdates(signed)).toBe(true);
  });

  it('signs ad hoc without a certificate, and then cannot install updates itself', () => {
    expect(macSigning({})).toEqual({ identity: '-', hardenedRuntime: false, notarize: false });
    expect(macAutoUpdates({})).toBe(false);
  });

  it('signs but does not notarize when the Apple ID details are missing', () => {
    expect(macSigning({ CSC_LINK: 'base64-p12', CSC_KEY_PASSWORD: 'x' })).toMatchObject({ hardenedRuntime: true, notarize: false });
  });

  it('drops signing variables that are set but empty (GitHub passes a missing secret as "")', () => {
    const env: Record<string, string> = { CSC_LINK: '', CSC_KEY_PASSWORD: '', APPLE_ID: '', APPLE_TEAM_ID: 'T', PATH: '/bin', OTHER: '' };
    dropEmptySigningEnv(env);
    expect(env).toEqual({ APPLE_TEAM_ID: 'T', PATH: '/bin', OTHER: '' });
    expect(macSigning(env)).toEqual({ identity: '-', hardenedRuntime: false, notarize: false });
  });

  it('keeps the entitlements file in the build resources', () => {
    const plist = read('build-resources/entitlements.mac.plist');
    for (const key of ['com.apple.security.cs.allow-jit', 'com.apple.security.cs.allow-unsigned-executable-memory', 'com.apple.security.cs.disable-library-validation']) {
      expect(plist).toContain(`<key>${key}</key>`);
    }
  });
});

describe('version', () => {
  it('lynk --version and the MCP server report the version of the app they ship in', async () => {
    const { VERSION } = await import('@lynkmotion/cli/version');
    expect(VERSION).toBe(pkg.version);
    expect(read('../cli/src/mcp.ts')).toMatch(/version: VERSION/);
  });
});
