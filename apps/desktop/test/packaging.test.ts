/** The packaging config, lynk.cmd / lynk and the bundle have to agree; a mismatch only shows in the installed app. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module script without types
import { builderConfig, dropEmptySigningEnv, MAC_ARCHS, MAC_TOOLS, macAutoUpdates, macSigning, missingMacTool } from '../scripts/builder-config.mjs';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { TOOLS } from '../src/paths.ts';

const ROOT = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const config = JSON.parse(read('electron-builder.json'));
const pkg = JSON.parse(read('package.json'));
/** A package electron-builder uses, resolved the way electron-builder resolves it (`chain` is the path of dependencies). */
function builderDep(...chain: string[]) {
  let require = createRequire(join(ROOT, 'package.json'));
  for (const name of chain) require = createRequire(require.resolve(`${name}/package.json`));
  return require;
}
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

  it('installs those packages from a committed lockfile, as locked and without install scripts', () => {
    const script = read('scripts/stage.mjs');
    expect(script).toContain("['ci', '--omit=dev', '--ignore-scripts'");
    expect(script).not.toContain('--no-package-lock');
    const lock = JSON.parse(read('scripts/stage-package-lock.json')) as { lockfileVersion: number; packages: Record<string, { version?: string; resolved?: string; integrity?: string; hasInstallScript?: boolean; dependencies?: Record<string, string> }> };
    expect(lock.lockfileVersion).toBe(3);
    // the versions pnpm installed, which the bundle was built and tested against (stage.mjs --lock renews the file)
    const require = createRequire(join(ROOT, 'package.json'));
    const installed = (name: string) => JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')).version as string;
    const runtime = listed('scripts/stage.mjs', 'RUNTIME') as string[];
    expect(lock.packages[''].dependencies).toEqual(Object.fromEntries(runtime.map((n) => [n, installed(n)])));
    for (const name of runtime) expect(lock.packages[`node_modules/${name}`].version, name).toBe(installed(name));
    for (const [path, entry] of Object.entries(lock.packages).filter(([p]) => p)) {
      expect(entry.resolved, path).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(entry.integrity, path).toMatch(/^sha512-/);
      expect(entry.hasInstallScript, path).toBeUndefined();
    }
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
  it('builds a universal dmg and zip', () => {
    const universal = [{ target: 'dmg', arch: ['universal'] }, { target: 'zip', arch: ['universal'] }];
    expect(config.mac.target).toEqual(universal);
    expect(config.mac.category).toBe('public.app-category.video');
    // the config package.mjs hands electron-builder: ad hoc signed without a certificate, the targets of the config
    const generated = builderConfig(config, 'mac', {}, '39.2.0');
    expect(generated.electronVersion).toBe('39.2.0');
    expect(generated.mac).toMatchObject({ target: universal, identity: '-', hardenedRuntime: false, notarize: false });
    expect(builderConfig(config, 'mac', { CSC_LINK: 'p12', CSC_KEY_PASSWORD: 'x' }, '39.2.0').mac).toMatchObject({ target: universal, hardenedRuntime: true });
    expect(builderConfig(config, 'win', {}, '39.2.0').mac).toEqual(config.mac);
    // package.mjs builds the config's own targets, not an architecture of its own
    const script = read('scripts/package.mjs');
    expect(script).toContain('builderConfig(');
    expect(script).toContain('Platform.MAC.createTarget()');
    // one download for every Mac, named without spaces
    const name = (ext: string) => config.mac.artifactName.replace('${version}', pkg.version).replace('${ext}', ext);
    expect(name('dmg')).toBe(`Lynk-Motion-${pkg.version}-universal.dmg`);
    expect(name('zip')).toBe(`Lynk-Motion-${pkg.version}-universal.zip`);
    expect(config.mac.artifactName).not.toMatch(/\s/);
  });

  it('keeps both tool slices in the universal app as they are (x64ArchFiles, singleArchFiles)', () => {
    // @electron/universal merges an x64 and an arm64 build of the app. Both carry the same tools/ folder, so
    // its Mach-O files are the same in both builds; they must be left alone, not lipo'd or refused.
    const { minimatch } = builderDep('electron-builder', 'app-builder-lib', '@electron/universal')('minimatch') as { minimatch: (path: string, pattern: string, options: { matchBase: boolean }) => boolean };
    const match = (path: string, pattern: string) => minimatch(path, pattern, { matchBase: true });
    expect(config.mac.x64ArchFiles).toBe('Contents/Resources/tools/**');
    expect(config.mac.singleArchFiles).toBe('Contents/Resources/tools/**');
    const tools = MAC_ARCHS.flatMap((arch: string) => [...Object.values(TOOLS), 'chromium/libEGL.dylib', 'chromium/libvk_swiftshader.dylib'].map((rel) => `Contents/Resources/tools/darwin-${arch}/${rel}`));
    for (const path of tools) {
      expect(match(path, config.mac.x64ArchFiles), path).toBe(true);
      expect(match(path, config.mac.singleArchFiles), path).toBe(true);
    }
    // Electron itself is merged into universal binaries
    for (const path of [`Contents/MacOS/${config.productName}`, 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework', `Contents/Frameworks/${config.productName} Helper.app/Contents/MacOS/${config.productName} Helper`]) {
      expect(match(path, config.mac.x64ArchFiles), path).toBe(false);
    }
  });

  it('refuses to package a Mac app with a tool slice missing, naming the file', () => {
    expect(MAC_TOOLS).toEqual(Object.values(TOOLS));
    expect(MAC_ARCHS).toEqual(['x64', 'arm64']);
    const tools = tempDir();
    expect(missingMacTool(tools)).toBe(join(tools, 'darwin-x64', 'ffmpeg', 'ffmpeg'));
    for (const arch of MAC_ARCHS) {
      for (const rel of MAC_TOOLS) {
        mkdirSync(join(tools, `darwin-${arch}`, rel, '..'), { recursive: true });
        writeFileSync(join(tools, `darwin-${arch}`, rel), '');
      }
    }
    expect(missingMacTool(tools)).toBeNull();
    rmSync(join(tools, 'darwin-arm64', 'whisper', 'whisper-cli'));
    expect(missingMacTool(tools)).toBe(join(tools, 'darwin-arm64', 'whisper', 'whisper-cli'));
    expect(read('scripts/package.mjs')).toContain('missingMacTool(');
  });

  it('builds both tool slices in the release workflow, checks the universal app and keeps latest-mac.yml pointing at it', () => {
    const yaml = builderDep('electron-builder', 'app-builder-lib')('js-yaml') as { load: (s: string) => unknown };
    type Step = { name?: string; id?: string; run?: string; uses?: string; with?: Record<string, string> };
    const workflow = yaml.load(read('../../.github/workflows/release.yml')) as { jobs: Record<string, { 'runs-on': string; steps: Step[] }> };
    const mac = workflow.jobs.macos;
    expect(mac['runs-on']).toBe('macos-15-intel');
    for (const arch of MAC_ARCHS) {
      // a cache per slice, under a key the one-slice tools of 0.2 never had
      const restore = mac.steps.find((s) => s.uses?.startsWith('actions/cache/restore') && s.with?.path === `apps/desktop/vendor/tools/darwin-${arch}`);
      expect(restore, arch).toBeTruthy();
      expect(restore!.with!.key).toBe(`macos-tools-darwin-${arch}-` + "${{ hashFiles('apps/desktop/scripts/fetch-tools.mjs', 'pnpm-lock.yaml') }}");
      const build = mac.steps.find((s) => s.run?.includes(`fetch-tools.mjs --arch ${arch}`));
      expect(build?.run, arch).toBeTruthy();
      expect(mac.steps.some((s) => s.uses?.startsWith('actions/cache/save') && s.with?.path === `apps/desktop/vendor/tools/darwin-${arch}`), arch).toBe(true);
    }
    const smoke = mac.steps.find((s) => s.name === 'Smoke test the packaged app')!.run!;
    expect(smoke).toContain('release/mac-universal/');
    expect(smoke).toContain('codesign --verify --deep --strict');
    expect(smoke).toMatch(/lipo -archs/);
    expect(smoke).toMatch(/otool -L/);
    expect(smoke).toContain('export encoder:');
    expect(smoke).toContain('h264,1080,1920,bt709');
    const files = mac.steps.find((s) => s.name === 'Check the universal files')!.run!;
    expect(files).toContain('Lynk-Motion-$v-universal.dmg');
    expect(files).toContain('latest-mac.yml');
    expect(files).toContain('Lynk-Motion-$v-universal.zip');
    const keep = mac.steps.find((s) => s.uses?.startsWith('actions/upload-artifact'))!;
    expect(keep.with!.path).toContain('apps/desktop/release/latest-mac.yml');
    expect(keep.with!.path).toContain('apps/desktop/release/*.dmg');
    expect(keep.with!.path).toContain('apps/desktop/release/*.zip');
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

describe('release and CI workflows', () => {
  type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
  type Workflow = { permissions?: Record<string, string>; jobs: Record<string, { permissions?: Record<string, string>; steps: Step[] }> };
  const yaml = builderDep('electron-builder', 'app-builder-lib')('js-yaml') as { load: (s: string) => unknown };
  const workflowText = (file: string) => read(`../../.github/workflows/${file}`);
  const workflow = (file: string) => yaml.load(workflowText(file)) as Workflow;

  it('gives the token write access only in the job that publishes the release', () => {
    const release = workflow('release.yml');
    expect(release.permissions).toEqual({ contents: 'read' });
    for (const [name, job] of Object.entries(release.jobs)) {
      expect(job.permissions, name).toEqual(name === 'publish' ? { contents: 'write' } : undefined);
    }
    const ci = workflow('ci.yml');
    expect(ci.permissions).toEqual({ contents: 'read' });
    for (const [name, job] of Object.entries(ci.jobs)) expect(job.permissions, name).toBeUndefined();
  });

  // install scripts run in these jobs: a token left in .git/config, or an action a tag can move, reaches them
  it.each(['release.yml', 'ci.yml'])('%s leaves no token in .git/config and pins third-party actions to a commit', (file) => {
    const steps = Object.values(workflow(file).jobs).flatMap((j) => j.steps);
    const checkouts = steps.filter((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const s of checkouts) expect(s.with?.['persist-credentials']).toBe(false);
    const thirdParty = workflowText(file).split('\n').filter((l) => /^\s*(- )?uses: /.test(l) && !/uses: actions\//.test(l));
    expect(thirdParty.length).toBeGreaterThan(0);
    for (const line of thirdParty) expect(line).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  // a release that crashes at launch would install itself on every Windows machine, and could not update itself out
  it('opens a project in the packaged app on Windows and macOS before keeping the installers', () => {
    const jobs = workflow('release.yml').jobs;
    const apps = { windows: 'win-unpacked/Lynk Motion.exe', macos: 'mac-universal/Lynk Motion.app/Contents/MacOS/Lynk Motion' };
    for (const [job, exe] of Object.entries(apps)) {
      const steps = jobs[job].steps;
      const launch = steps.findIndex((s) => s.run?.includes('vitest run apps/desktop/test/packaged.e2e.test.ts'));
      expect(launch, job).toBeGreaterThan(-1);
      expect(steps[launch].env?.LYNK_PACKAGED_APP, job).toBe('${{ github.workspace }}/apps/desktop/release/' + exe);
      // the project the smoke test made and exported with the app's own lynk
      expect(steps[launch].env?.LYNK_PACKAGED_PROJECT, job).toBe('${{ runner.temp }}/smoke test/Mijn reel');
      expect(launch, job).toBeGreaterThan(steps.findIndex((s) => s.name === 'Smoke test the packaged app'));
      expect(launch, job).toBeLessThan(steps.findIndex((s) => s.uses?.startsWith('actions/upload-artifact')));
    }
    expect(existsSync(join(ROOT, 'test', 'packaged.e2e.test.ts'))).toBe(true);
  });

  // one `gh release upload` sends its files side by side, and the small .yml files land first: the updater
  // would then find a version whose installer is not there yet
  it.skipIf(process.platform === 'win32').each([
    ['a release published on the website', ['Lynk-Motion-Setup-0.3.0.exe']],
    ['a new draft release', null],
  ])('attaches the installers before the manifests that point at them (%s)', (_, existing) => {
    const publish = workflow('release.yml').jobs.publish.steps.find((s) => s.name === 'Attach the installers to the GitHub release')!.run!;
    const manifests = ['latest.yml', 'latest-mac.yml'];
    const installers = ['Lynk-Motion-Setup-0.3.0.exe', 'Lynk-Motion-Setup-0.3.0.exe.blockmap', 'Lynk-Motion-0.3.0-universal.dmg', 'Lynk-Motion-0.3.0-universal.dmg.blockmap', 'Lynk-Motion-0.3.0-universal.zip', 'Lynk-Motion-0.3.0-universal.zip.blockmap'];
    const dir = tempDir();
    mkdirSync(join(dir, 'files'));
    mkdirSync(join(dir, 'bin'));
    for (const f of [...installers, ...manifests]) writeFileSync(join(dir, 'files', f), '');
    // a stand-in gh: notes each call (arguments tab-separated) and knows the release only when `existing` is set
    const calls = join(dir, 'gh-calls');
    writeFileSync(join(dir, 'bin', 'gh'), [
      '#!/bin/sh',
      `(IFS="$(printf '\\t')"; echo "$*") >> '${calls}'`,
      'case "$*" in',
      `  *--json*) printf '%s\\n' ${(existing ?? []).join(' ')} ;;`,
      `  "release view"*) ${existing ? 'exit 0' : 'exit 1'} ;;`,
      'esac',
      '',
    ].join('\n'), { mode: 0o755 });
    execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', publish], {
      cwd: dir, stdio: 'pipe', env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GITHUB_REF_NAME: 'v0.3.0' },
    });
    const sent = readFileSync(calls, 'utf8').trim().split('\n').map((l) => l.split('\t'))
      .filter(([, verb]) => verb === 'upload' || verb === 'create')
      .map((args) => args.filter((a) => installers.includes(a) || manifests.includes(a)));
    expect(sent.length).toBe(2);
    expect(sent[0].sort()).toEqual(installers.filter((f) => !existing?.includes(f)).sort());
    expect(sent[1].sort()).toEqual([...manifests].sort());
  });
});

describe('version', () => {
  it('lynk --version and the MCP server report the version of the app they ship in', async () => {
    const { VERSION } = await import('@lynkmotion/cli/version');
    expect(VERSION).toBe(pkg.version);
    expect(read('../cli/src/mcp.ts')).toMatch(/version: VERSION/);
  });
});
