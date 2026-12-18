import type { FSWatcher } from 'node:fs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { ProjectStore, RenderRoutes } from '@lynkmotion/engine';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { startStudioServer } from '../src/server.ts';

// the servers started here write in the user config folder (who is connected, keys): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

// every folder watch, so a test can reach the server's scene watcher
const watched = vi.hoisted(() => [] as { dir: string; watcher: FSWatcher }[]);
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const watch = ((...args: Parameters<typeof fs.watch>) => {
    const watcher = fs.watch(...args);
    watched.push({ dir: String(args[0]), watcher });
    return watcher;
  }) as typeof fs.watch;
  return { ...fs, default: { ...fs, watch }, watch };
});

const scene = `export default function ({ THREE }) { return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() }; }`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A project with one 3D clip whose scene file is `file`. */
async function project(file: string) {
  const dir = tempDir();
  const st = await ProjectStore.init(dir, { width: 200, height: 200 });
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), scene);
  expect((await st.apply([{ op: 'clip.add', trackId: st.project.tracks[0].id, clip: { type: 'three', scene: file, start: 0, duration: 1 } }])).ok).toBe(true);
  st.close();
  return dir;
}

const textClip = (st: ProjectStore, text: string) => st.apply([{ op: 'clip.add', trackId: st.project.tracks[1].id, clip: { type: 'text', text, start: 0, duration: 1 } }]);

afterEach(() => vi.restoreAllMocks());

describe('studio server: scene files', () => {
  it('keeps serving when a watched scene folder fails (EPERM on Windows when it is deleted), and watches it again', async () => {
    const dir = await project('scenes/box.js');
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const scenes = () => watched.filter((w) => w.dir === join(dir, 'scenes'));
      expect(scenes()).toHaveLength(1);
      const err = Object.assign(new Error('EPERM: operation not permitted, watch'), { code: 'EPERM' });
      // without a listener this 'error' is thrown, and in the server it would end the process
      expect(() => scenes()[0].watcher.emit('error', err)).not.toThrow();
      expect((await fetch(`${srv.url}/api/state`)).status).toBe(200);
      // the next re-check (after an edit) watches the folder again
      expect((await textClip(srv.store, 'Again')).ok).toBe(true);
      await expect.poll(() => scenes().length).toBe(2);
    } finally {
      await srv.close();
    }
  });

  it('a scene at the project root is re-checked for its own file, not for every project.json write, and not on an edit\'s way', async () => {
    const dir = await project('box.js');
    const check = vi.spyOn(RenderRoutes.prototype, 'sceneVersions');
    const srv = await startStudioServer({ dir, port: 0 });
    const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
    const messages: Record<string, unknown>[] = [];
    ws.on('message', (d) => messages.push(JSON.parse(String(d))));
    try {
      await expect.poll(() => messages.some((m) => m.type === 'hello')).toBe(true);
      await sleep(300);
      check.mockClear();
      // an edit writes project.json in the scene's folder: one re-check, after the edit has gone out
      // (this listener runs right after the server's own, as the edit goes out)
      const onTheWay: number[] = [];
      srv.store.on('change', () => onTheWay.push(check.mock.calls.length));
      expect((await textClip(srv.store, 'Edit')).ok).toBe(true);
      expect(onTheWay).toEqual([0]);
      await sleep(500);
      expect(check).toHaveBeenCalledTimes(1);
      // another file in the folder: none
      writeFileSync(join(dir, 'notes.txt'), 'hello');
      await sleep(500);
      expect(check).toHaveBeenCalledTimes(1);
      // the scene file itself: re-checked, and the new version goes out
      await sleep(20);
      writeFileSync(join(dir, 'box.js'), `${scene}\n`);
      await expect.poll(() => messages.some((m) => m.type === 'scenes')).toBe(true);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      ws.close();
      await srv.close();
    }
  });
});
