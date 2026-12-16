// Bundle the desktop app's main process, studio server process, key check, preload script, CLI and the
// welcome screen's Instellingen into plain JavaScript (dist/). main.mjs, server-process.mjs, key-check.mjs and cli.mjs are ES modules (the CLI
// and the server process use top-level await); preload.cjs is CommonJS. main forks dist/server-process.mjs
// and dist/key-check.mjs as Electron utility processes, so they must sit next to main.mjs.
// Packages that load their own files at runtime stay external and are installed next to the bundle.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
await build({ ...common, entryPoints: [join(root, 'src', 'server-process.ts')], outfile: join(dist, 'server-process.mjs') });
// checks an assistant key for main, which loads no provider SDK (the SDKs are bundled here and in the server process)
await build({ ...common, entryPoints: [join(root, 'src', 'key-check.ts')], outfile: join(dist, 'key-check.mjs') });
await build({ ...common, entryPoints: [join(root, 'src', 'cli.ts')], outfile: join(dist, 'cli.mjs') });
// sandboxed preload scripts must be CommonJS
await build({ ...common, format: 'cjs', banner: undefined, entryPoints: [join(root, 'src', 'preload.ts')], outfile: join(dist, 'preload.cjs') });
copyFileSync(join(root, 'src', 'welcome.html'), join(dist, 'welcome.html'));
// Instellingen on the welcome screen: the studio's own SettingsDialog and ConnectDialog for the page, with
// their CSS next to them (welcome-settings.js and welcome-settings.css). React resolves from the studio.
const desktopVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
await build({
  bundle: true, platform: 'browser', format: 'iife', target: 'chrome130', minify: true, legalComments: 'linked', logLevel: 'warning',
  jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"', __LYNK_VERSION__: JSON.stringify(desktopVersion) },
  entryPoints: [join(root, '..', 'studio', 'src', 'welcome', 'settings.tsx')], outfile: join(dist, 'welcome-settings.js'),
});

// The welcome screen uses the studio's design tokens and the brand fonts, shipped next to it (offline).
const fontsIn = join(root, '..', '..', 'design', 'lynk-motion', 'fonts');
mkdirSync(join(dist, 'fonts'), { recursive: true });
let fonts = 0;
const tokens = readFileSync(join(root, '..', 'studio', 'src', 'theme', 'tokens.css'), 'utf8').replace(/url\("[^"]*\/fonts\/([^"/]+)"\)/g, (_, file) => {
  copyFileSync(join(fontsIn, file), join(dist, 'fonts', file));
  fonts++;
  return `url("fonts/${file}")`;
});
if (!fonts) throw new Error('tokens.css names no fonts: the welcome screen would fall back to system fonts');
writeFileSync(join(dist, 'tokens.css'), tokens);
