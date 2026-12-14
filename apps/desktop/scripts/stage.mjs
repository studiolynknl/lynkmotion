// Build the folder electron-builder packages (apps/desktop/stage): the bundles in dist/, a
// package.json, and a flat node_modules with only the packages that are not bundled.
// A plain npm install here avoids packaging pnpm's symlinked workspace.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { macAutoUpdates } from './builder-config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stage = join(root, 'stage');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const require = createRequire(join(root, 'package.json'));
const installed = (name) => JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')).version;

/** Packages kept out of the bundle (see bundle.mjs) that the app needs at runtime. */
export const RUNTIME = ['playwright-core', 'electron-updater'];

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, 'dist'), join(stage, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
writeFileSync(join(stage, 'package.json'), JSON.stringify({
  name: 'lynk-motion',
  productName: pkg.productName,
  version: pkg.version,
  description: pkg.description,
  author: pkg.author,
  homepage: pkg.homepage,
  license: pkg.license,
  type: 'module',
  main: 'dist/main.mjs',
  // read by the app: an unsigned macOS build announces updates instead of installing them
  lynk: { autoUpdates: process.platform === 'darwin' ? macAutoUpdates(process.env) : true },
  dependencies: Object.fromEntries(RUNTIME.map((name) => [name, installed(name)])),
}, null, 2));
execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock'], { cwd: stage, stdio: 'inherit', shell: process.platform === 'win32' });
console.log(`Staged ${pkg.productName} ${pkg.version} in ${stage}`);
