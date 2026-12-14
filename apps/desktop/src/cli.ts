// `lynk` as shipped with the desktop app (run by resources/bin/lynk.cmd with ELECTRON_RUN_AS_NODE=1).
// Points the engine at the app's bundled tools, then runs the normal CLI.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { applyToolEnv, toolEnv, userDataDir } from './paths.ts';

// installed: <install>/resources/app/dist/cli.mjs → <install>/resources (Windows) or
// <App>.app/Contents/Resources/app/dist/cli.mjs → Contents/Resources (macOS);
// development: apps/desktop/vendor (tools fetched for packaging)
const here = import.meta.dirname;
const appDir = resolve(here, '..');
const resources = basename(dirname(appDir)).toLowerCase() === 'resources' ? dirname(appDir) : resolve(appDir, 'vendor');
applyToolEnv(process.env, toolEnv(resources, process.platform, userDataDir(process.platform, process.env, homedir())));
if (!process.env.LYNK_STUDIO_DIST) {
  const dev = resolve(here, '..', '..', 'studio', 'dist');
  if (existsSync(join(dev, 'render.html'))) process.env.LYNK_STUDIO_DIST = dev;
}

await import('../../cli/src/main.ts');
