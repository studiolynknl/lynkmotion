// `lynk` as shipped with the desktop app: run by resources/bin/lynk.cmd on Windows and by
// Contents/Resources/bin/lynk on macOS, both with ELECTRON_RUN_AS_NODE=1. Points the engine at the
// app's bundled tools, found as the app itself finds them (resolveResources), then runs the normal CLI.
import { resolve } from 'node:path';
import { applyToolEnv, installedAt, resolveResources } from './paths.ts';

// installed: <install>/resources/app/dist/cli.mjs (Windows) or
// <App>.app/Contents/Resources/app/dist/cli.mjs (macOS); development: apps/desktop/dist/cli.mjs
const appPath = resolve(import.meta.dirname, '..');
applyToolEnv(process.env, resolveResources(appPath, installedAt(appPath), process.env).env);

await import('@lynkmotion/cli/main');
