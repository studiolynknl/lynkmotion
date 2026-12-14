// `lynk` as shipped with the desktop app (run by resources/bin/lynk.cmd with ELECTRON_RUN_AS_NODE=1).
// Points the engine at the app's bundled tools, then runs the normal CLI.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyToolEnv, toolEnv, userDataDir } from './paths.ts';

// packaged: resources/app.asar/dist/cli.mjs → resources; development: apps/desktop/dist → apps/desktop/build/resources
const here = import.meta.dirname;
const packaged = here.includes('app.asar');
const resources = packaged ? resolve(here, '..', '..') : resolve(here, '..', 'build', 'resources');
applyToolEnv(process.env, toolEnv(resources, process.platform, userDataDir(process.platform, process.env, homedir())));
if (!process.env.LYNK_STUDIO_DIST) {
  const dev = resolve(here, '..', '..', 'studio', 'dist');
  if (existsSync(join(dev, 'render.html'))) process.env.LYNK_STUDIO_DIST = dev;
}

await import('../../cli/src/main.ts');
