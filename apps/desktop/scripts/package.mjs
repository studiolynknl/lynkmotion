// Package the desktop app: bundle → stage → electron-builder.
//   node scripts/package.mjs --win   NSIS installer for Windows x64 (run on Windows)
//   node scripts/package.mjs --mac   universal dmg + zip, one app for Apple silicon and Intel Macs (run on a Mac,
//                                    after fetch-tools built both tool slices; see builder-config.mjs for signing)
//   node scripts/package.mjs --dir   unpacked app for this system (packaging tests)
// Never publishes: the release workflow uploads the files after its smoke test.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builderConfig, dropEmptySigningEnv, missingMacTool } from './builder-config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const { Arch, build, Platform } = require('electron-builder');

const win = process.argv.includes('--win');
const mac = process.argv.includes('--mac');
// the universal app runs the tools of the Mac's own architecture: both slices must be there
const missing = mac ? missingMacTool(join(root, 'vendor', 'tools')) : null;
if (missing) throw new Error(`${missing} is missing: run fetch-tools on an Intel Mac first, which builds the tools for both architectures.`);

execFileSync(process.execPath, [join(root, 'scripts', 'bundle.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, [join(root, 'scripts', 'stage.mjs')], { stdio: 'inherit' });

const base = JSON.parse(readFileSync(join(root, 'electron-builder.json'), 'utf8'));
const electronVersion = JSON.parse(readFileSync(require.resolve('electron/package.json'), 'utf8')).version;
dropEmptySigningEnv(process.env);
const config = builderConfig(base, win ? 'win' : mac ? 'mac' : 'dir', process.env, electronVersion);
const targets = win
  ? { targets: Platform.WINDOWS.createTarget('nsis', Arch.x64) }
  : mac
    // no types or architectures given: electron-builder builds mac.target, the universal dmg and zip
    ? { targets: Platform.MAC.createTarget() }
    : { dir: true };

const files = await build({
  projectDir: join(root, 'stage'),
  config,
  publish: 'never',
  ...targets,
});
console.log(files.join('\n'));
