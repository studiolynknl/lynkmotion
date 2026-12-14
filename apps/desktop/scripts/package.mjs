// Package the desktop app: bundle → stage → electron-builder.
//   node scripts/package.mjs --win   NSIS installer for Windows x64 (run on Windows)
//   node scripts/package.mjs --dir   unpacked app for this system (packaging tests)
// Never publishes: the release workflow uploads the files after its smoke test.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const { build, Platform } = require('electron-builder');

execFileSync(process.execPath, [join(root, 'scripts', 'bundle.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, [join(root, 'scripts', 'stage.mjs')], { stdio: 'inherit' });

const config = JSON.parse(readFileSync(join(root, 'electron-builder.json'), 'utf8'));
config.electronVersion = JSON.parse(readFileSync(require.resolve('electron/package.json'), 'utf8')).version;
const win = process.argv.includes('--win');

const files = await build({
  projectDir: join(root, 'stage'),
  config,
  publish: 'never',
  ...(win ? { targets: Platform.WINDOWS.createTarget('nsis', 1 /* x64 */) } : { dir: true }),
});
console.log(files.join('\n'));
