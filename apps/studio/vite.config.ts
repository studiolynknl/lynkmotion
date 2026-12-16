import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Copy MediaPipe Face Detection (Apache-2.0) into dist/mediapipe for faces.html, so face
 * detection runs without network access. The unused 1 MB dense full-range model is left out.
 */
function mediapipe(): Plugin {
  const pkg = dirname(createRequire(import.meta.url).resolve('@mediapipe/face_detection/package.json'));
  const skip = new Set(['README.md', 'index.d.ts', 'package.json', 'face_detection_full_range.tflite']);
  return {
    name: 'lynk-mediapipe',
    apply: 'build',
    writeBundle(opts) {
      const out = join(opts.dir ?? resolve(__dirname, 'dist'), 'mediapipe');
      mkdirSync(out, { recursive: true });
      for (const f of readdirSync(pkg)) if (!skip.has(f)) copyFileSync(join(pkg, f), join(out, f));
      writeFileSync(join(out, 'LICENSE.txt'), 'Files from the npm package @mediapipe/face_detection 0.4.1646425229, Copyright Google LLC.\nLicensed under the Apache License, Version 2.0: https://www.apache.org/licenses/LICENSE-2.0\n');
    },
  };
}

const api = process.env.LYNK_API ?? 'http://127.0.0.1:4310';

const version = (JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as { version: string }).version;

export default defineConfig({
  plugins: [react(), mediapipe()],
  // the version line in Instellingen (the desktop app reports its own)
  define: { __LYNK_VERSION__: JSON.stringify(version) },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        render: resolve(__dirname, 'render.html'),
        faces: resolve(__dirname, 'faces.html'),
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: api, ws: true },
      '/project-files': api,
      '/cache': api,
      '/ws': { target: api, ws: true },
    },
  },
});
