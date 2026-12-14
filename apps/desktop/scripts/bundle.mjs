// Bundle the desktop app's main process, preload script and CLI into plain JavaScript (dist/).
// main.mjs and cli.mjs are ES modules (the CLI uses top-level await); preload.cjs is CommonJS.
// Packages that load their own files at runtime stay external and are installed next to the bundle.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });

export const EXTERNAL = ['electron', 'playwright-core', 'electron-updater', 'bufferutil', 'utf-8-validate'];

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: EXTERNAL,
  sourcemap: 'linked',
  logLevel: 'warning',
  // CommonJS dependencies (commander, ws) call require() for Node built-ins
  banner: { js: "import { createRequire as __lynkCreateRequire } from 'node:module'; const require = __lynkCreateRequire(import.meta.url);" },
};

await build({ ...common, entryPoints: [join(root, 'src', 'main.ts')], outfile: join(dist, 'main.mjs') });
await build({ ...common, entryPoints: [join(root, 'src', 'cli.ts')], outfile: join(dist, 'cli.mjs') });
// sandboxed preload scripts must be CommonJS
await build({ ...common, format: 'cjs', banner: undefined, entryPoints: [join(root, 'src', 'preload.ts')], outfile: join(dist, 'preload.cjs') });
copyFileSync(join(root, 'src', 'welcome.html'), join(dist, 'welcome.html'));
