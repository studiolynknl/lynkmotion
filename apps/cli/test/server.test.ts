import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { request as httpRequest } from 'node:http';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { closeRenderers, probe, ProjectStore } from '@lynkmotion/engine';
import { childProcesses, chromiumUnder, faceVideo, longTalkVideo, running, tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';
import { clientsDir, writePresence } from '../src/clients.ts';
import { frameAction } from '../src/actions.ts';
import { defaultAgentConfig, fifo, startStudioServer } from '../src/server.ts';

// the servers started here write in the user config folder (who is connected, keys): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

afterAll(async () => { await closeRenderers(); });

function nextMessage(ws: WebSocket, pred: (m: Record<string, unknown>) => boolean, ms = 5000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting for ws message')), ms);
    const on = (data: WebSocket.RawData) => {
      const m = JSON.parse(String(data));
      if (pred(m)) { clearTimeout(t); ws.off('message', on); resolve(m); }
    };
    ws.on('message', on);
  });
}

describe('studio server', () => {
  it('offers the page its test hook only when started for tests (LYNK_STUDIO_TEST=1)', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Hooks' });
    const prev = process.env.LYNK_STUDIO_TEST;
    const helloOf = async () => {
      const srv = await startStudioServer({ dir, port: 0 });
      try {
        const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
        const hello = await nextMessage(ws, (m) => m.type === 'hello');
        ws.close();
        return hello;
      } finally {
        await srv.close();
      }
    };
    try {
      delete process.env.LYNK_STUDIO_TEST;
      const off = await helloOf();
      expect(off.testHooks).toBeUndefined();
      process.env.LYNK_STUDIO_TEST = '1';
      expect(await helloOf()).toMatchObject({ testHooks: true });
    } finally {
      if (prev === undefined) delete process.env.LYNK_STUDIO_TEST; else process.env.LYNK_STUDIO_TEST = prev;
    }
  });

  it('makes the noise-free audio of clips with "Ruis weg" when the project opens, and serves it', async () => {
    const dir = tempDir();
    const s = await ProjectStore.init(dir, { name: 'Denoise' });
    const m = await s.importMedia(testMedia().music, { analyze: false });
    expect((await s.apply([{ op: 'clip.add', trackId: s.project.tracks[2].id, clip: { type: 'audio', mediaId: m.id, start: 0, duration: 2, denoise: true } }])).ok).toBe(true);
    await s.close();
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const stateOf = async () => await (await fetch(`${srv.url}/api/state`)).json() as { denoised: string[] };
      await expect.poll(async () => (await stateOf()).denoised, { timeout: 20_000 }).toEqual([m.id]);
      const file = await fetch(`${srv.url}/cache/denoised/${m.id}.m4a`);
      expect(file.status).toBe(200);
      expect(file.headers.get('content-type')).toBe('audio/mp4');
    } finally {
      await srv.close();
    }
  });

  it('serves state, applies ops, undoes, and broadcasts external edits', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Server' });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const state = await (await fetch(`${srv.url}/api/state`)).json();
      expect(state.project.name).toBe('Server');
      expect(state.canUndo).toBe(false);

      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      const hello = await nextMessage(ws, (m) => m.type === 'hello');
      expect((hello.project as { name: string }).name).toBe('Server');

      // without a source, an edit is refused rather than taken as hers
      const anon = await fetch(`${srv.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: [{ op: 'project.update', name: 'Anon' }] }) });
      expect(anon.status).toBe(400);
      expect((await anon.json()).error).toMatchObject({ code: 'NO_SOURCE', hint: expect.stringContaining('source') });
      expect(srv.store.project.revision).toBe(0);

      const r = await (await fetch(`${srv.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'studio', ops: [{ op: 'project.update', name: 'From UI' }] }) })).json();
      expect(r.ok).toBe(true);
      expect(r.revision).toBe(1);

      const bad = await fetch(`${srv.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'studio', ops: [{ op: 'clip.remove', id: 'nope' }] }) });
      expect(bad.status).toBe(422);
      expect((await bad.json()).error.code).toBe('NOT_FOUND');

      // an agent edits the same project from another process
      const changed = nextMessage(ws, (m) => m.type === 'change' && (m.project as { name: string }).name === 'From agent');
      const agent = await ProjectStore.open(dir);
      await agent.apply([{ op: 'project.update', name: 'From agent' }], { source: 'mcp' });
      agent.close();
      await changed;

      // …and the UI can undo the agent's edit
      const u = await (await fetch(`${srv.url}/api/undo`, { method: 'POST' })).json();
      expect(u.ok).toBe(true);
      expect(srv.store.project.name).toBe('From UI');
      ws.close();

      const html = await fetch(`${srv.url}/`);
      expect(html.status).toBe(200);
      expect(await html.text()).toContain('<div id="root"');
    } finally {
      await srv.close();
    }
  });

  it('ops reply carries the revision, not the project', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Once' });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      await nextMessage(ws, (m) => m.type === 'hello');
      const changes: { revision: number; project: { revision: number; name: string } }[] = [];
      ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'change') changes.push(m); });
      const r = await fetch(`${srv.url}/api/ops`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'studio', ops: [{ op: 'clip.add', trackId: srv.store.project.tracks[1].id, clip: { id: 'c_once', type: 'text', text: 'Een keer', start: 0, duration: 1 } }] }),
      });
      const body = await r.json() as Record<string, unknown>;
      expect(r.status).toBe(200);
      expect(body).toMatchObject({ ok: true, revision: 1, created: ['c_once'] });
      expect(body).not.toHaveProperty('project');
      // the project itself reaches the studio once: in the broadcast
      await expect.poll(() => changes.length).toBe(1);
      expect(changes[0].revision).toBe(1);
      expect(changes[0].project.revision).toBe(1);
      await new Promise((res) => setTimeout(res, 200));
      expect(changes).toHaveLength(1);
      ws.close();
    } finally {
      await srv.close();
    }
  });

  it('undo and redo replies carry the revision, not the project', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Terug' });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      await srv.store.apply([{ op: 'project.update', name: 'Nieuw' }], { source: 'studio' });
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      await nextMessage(ws, (m) => m.type === 'hello');
      for (const [path, revision, name] of [['/api/undo', 2, 'Terug'], ['/api/redo', 3, 'Nieuw']] as const) {
        const changed = nextMessage(ws, (m) => m.type === 'change' && m.revision === revision);
        const body = await (await fetch(`${srv.url}${path}`, { method: 'POST' })).json() as Record<string, unknown>;
        expect(body).toEqual({ ok: true, revision });
        // the project reaches the studio in the broadcast
        expect(((await changed).project as { name: string }).name).toBe(name);
      }
      ws.close();
    } finally {
      await srv.close();
    }
  });

  it('refuses requests from other websites', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const r = await fetch(`${srv.url}/api/ops`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ source: 'studio', ops: [{ op: 'project.update', name: 'pwned' }] }) });
      expect(r.status).toBe(403);
      const ok = await fetch(`${srv.url}/api/state`, { headers: { origin: srv.url } });
      expect(ok.status).toBe(200);
      expect((await ok.json()).project.name).not.toBe('pwned');
    } finally {
      await srv.close();
    }
  });

  it('streams uploads to disk instead of holding them in memory', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const file = readFileSync(testMedia().logo);
      const half = Math.floor(file.length / 2);
      const { hostname, port } = new URL(srv.url);
      const req = httpRequest({ hostname, port, path: '/api/import', method: 'POST', headers: { 'x-filename': 'logo.png', 'content-length': file.length } });
      const reply = new Promise<{ ok: boolean; asset: { id: string; path: string } }>((resolve, reject) => {
        req.on('response', (res) => { let b = ''; res.on('data', (d) => (b += d)).on('end', () => resolve(JSON.parse(b))); });
        req.on('error', reject);
      });
      req.write(file.subarray(0, half));
      // the first half is on disk before the rest has been sent
      const tmp = join(dir, '.cache', 'tmp');
      let onDisk = 0;
      for (let i = 0; i < 50 && onDisk < half; i++) {
        await new Promise((r) => setTimeout(r, 20));
        onDisk = existsSync(tmp) ? readdirSync(tmp, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).reduce((n, e) => n + statSync(join(e.parentPath, e.name)).size, 0) : 0;
      }
      expect(onDisk).toBe(half);
      req.end(file.subarray(half));
      const r = await reply;
      expect(r.ok).toBe(true);
      expect(readFileSync(join(dir, r.asset.path)).equals(file)).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('keeps the name of an uploaded file as it was written, accents and all', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const file = readFileSync(testMedia().logo);
      const post = async (name: string) => {
        const res = await fetch(`${srv.url}/api/import`, { method: 'POST', headers: { 'x-filename': encodeURIComponent(name) }, body: file });
        return (await res.json()) as { ok: boolean; asset: { name: string; path: string } };
      };
      const a = await post('café Zürich.png');
      expect(a.asset.name).toBe('café Zürich.png');
      const b = await post('ビデオ.png');
      expect(b.asset.name).toBe('ビデオ.png');
      // a path in the header is still cut to its file name
      const c = await post('../../etc/x y.png');
      expect(c.asset.name).toBe('x y.png');
      expect(c.asset.path.startsWith('media/')).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('answers 413 to a JSON body over 8 MB', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const big = Buffer.alloc(9 * 1024 * 1024, 0x20);
      const res = await fetch(`${srv.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big });
      expect(res.status).toBe(413);
    } finally {
      await srv.close();
    }
  });

  it('refuses to listen on an address other than this computer', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    for (const host of ['0.0.0.0', '192.168.1.20', '::']) {
      await expect(startStudioServer({ dir, port: 0, host })).rejects.toThrow(/only .*this computer|127\.0\.0\.1/);
    }
    const srv = await startStudioServer({ dir, port: 0, host: 'localhost' });
    await srv.close();
  });

  it('an uploaded file is moved, not copied', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const file = readFileSync(testMedia().talk);
      const { hostname, port } = new URL(srv.url);
      const req = httpRequest({ hostname, port, path: '/api/import', method: 'POST', headers: { 'x-filename': 'talk.mp4', 'content-length': file.length } });
      const reply = new Promise<{ ok: boolean; asset: { id: string; path: string } }>((resolve, reject) => {
        req.on('response', (res) => { let b = ''; res.on('data', (d) => (b += d)).on('end', () => resolve(JSON.parse(b))); });
        req.on('error', reject);
      });
      req.write(file.subarray(0, 1000));
      // the upload's temporary file, while it arrives
      const tmp = join(dir, '.cache', 'tmp');
      let upload: string | undefined;
      for (let i = 0; i < 100 && !upload; i++) {
        await new Promise((r) => setTimeout(r, 20));
        const f = existsSync(tmp) ? readdirSync(tmp, { recursive: true, withFileTypes: true }).find((e) => e.isFile()) : undefined;
        if (f) upload = join(f.parentPath, f.name);
      }
      const ino = statSync(upload!).ino;
      req.end(file.subarray(1000));
      const r = await reply;
      expect(r.ok).toBe(true);
      // the same file, renamed into media/
      expect(statSync(join(dir, r.asset.path)).ino).toBe(ino);
      expect(readFileSync(join(dir, r.asset.path)).equals(file)).toBe(true);
      await expect.poll(() => readdirSync(tmp)).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it('a cancelled upload leaves nothing behind, and the next import still runs', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const file = readFileSync(testMedia().talk);
      const { hostname, port } = new URL(srv.url);
      const req = httpRequest({ hostname, port, path: '/api/import', method: 'POST', headers: { 'x-filename': 'talk.mp4', 'content-length': file.length } });
      req.on('error', () => undefined);
      req.write(file.subarray(0, 1000));
      const tmp = join(dir, '.cache', 'tmp');
      await expect.poll(() => existsSync(tmp) && readdirSync(tmp).length).toBe(1);
      req.destroy();
      await expect.poll(() => readdirSync(tmp)).toEqual([]);
      expect(srv.store.project.media).toEqual([]);
      expect(existsSync(join(dir, 'media')) ? readdirSync(join(dir, 'media')) : []).toEqual([]);
      const r = await fetch(`${srv.url}/api/import`, { method: 'POST', headers: { 'x-filename': 'talk.mp4' }, body: file });
      expect(r.status).toBe(200);
      await expect.poll(() => Object.keys(srv.store.analysis).length, { timeout: 30_000 }).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it('the analysis queue goes on after a failed job, in order, and refuses waiting jobs when the project closes', async () => {
    const q = fifo(2);
    const started: number[] = [];
    const gates: (() => void)[] = [];
    const job = (n: number, fail = false) => q.run(() => new Promise<number>((resolve, reject) => {
      started.push(n);
      gates[n] = () => (fail ? reject(new Error(`job ${n} failed`)) : resolve(n));
    }));
    const runs = [job(0, true), job(1), job(2), job(3), job(4)];
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toEqual([0, 1]);
    gates[0]();
    await expect(runs[0]).rejects.toThrow('job 0 failed');
    expect(started).toEqual([0, 1, 2]);
    gates[1]();
    await expect(runs[1]).resolves.toBe(1);
    expect(started).toEqual([0, 1, 2, 3]);
    q.clear('closed');
    await expect(runs[4]).rejects.toThrow('closed');
    gates[2]();
    gates[3]();
    await expect(Promise.all([runs[2], runs[3]])).resolves.toEqual([2, 3]);
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it('five dropped files run at most two analyses at once', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    const store = srv.store;
    let active = 0;
    let most = 0;
    const analyze = store.analyze.bind(store);
    store.analyze = async (...args: Parameters<typeof analyze>) => {
      most = Math.max(most, ++active);
      try {
        return await analyze(...args);
      } finally {
        active--;
      }
    };
    try {
      const body = readFileSync(testMedia().talk);
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await fetch(`${srv.url}/api/import`, { method: 'POST', headers: { 'x-filename': `clip-${i}.mp4` }, body });
        expect(r.status).toBe(200);
        ids.push((await r.json() as { asset: { id: string } }).asset.id);
      }
      // waiting ones show as analysing in the studio, as before
      const state = await (await fetch(`${srv.url}/api/state`)).json() as { analyzing: string[]; analysis: Record<string, unknown> };
      for (const id of ids) expect(state.analyzing.includes(id) || !!state.analysis[id], id).toBe(true);
      await expect.poll(() => ids.filter((id) => store.analysis[id]).length, { timeout: 60_000 }).toBe(5);
      expect(most).toBe(2);
      // analyze() stores the result, then ends its pending marker, then leaves `analyzing`
      await expect.poll(() => store.analyzing.size, { timeout: 5000 }).toBe(0);
    } finally {
      await srv.close();
    }
  });

  it('media removed while it waits for analysis no longer shows as analysing', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const prev = process.env.LYNK_FACES;
    process.env.LYNK_FACES = '1';
    const srv = await startStudioServer({ dir, port: 0 });
    const store = srv.store;
    // the two files ahead of it hold both places in the queue until released; no faces for them
    const gates: (() => void)[] = [];
    const analyze = store.analyze.bind(store);
    store.analyze = async (id, opts) => {
      if (gates.length < 2) await new Promise<void>((r) => gates.push(r));
      return analyze(id, { ...opts, faces: false });
    };
    try {
      const talk = readFileSync(testMedia().talk);
      const ids: string[] = [];
      for (const name of ['a.mp4', 'b.mp4', 'c.mp4']) {
        const r = await fetch(`${srv.url}/api/import`, { method: 'POST', headers: { 'x-filename': name }, body: talk });
        ids.push((await r.json() as { asset: { id: string } }).asset.id);
      }
      const waiting = ids[2];
      await expect.poll(() => gates.length).toBe(2);
      expect(store.analyzing.has(waiting)).toBe(true);
      expect(existsSync(store.paths.facesPending(waiting))).toBe(true);
      // she removes it before its turn
      await store.apply([{ op: 'media.remove', id: waiting }], { source: 'studio' });
      for (const go of gates) go();
      await expect.poll(() => ids.slice(0, 2).every((id) => store.analysis[id]), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => store.analyzing.has(waiting), { timeout: 5_000 }).toBe(false);
      expect(existsSync(store.paths.facesPending(waiting))).toBe(false);
      const state = await (await fetch(`${srv.url}/api/state`)).json() as { analyzing: string[] };
      expect(state.analyzing).toEqual([]);
      // undo brings it back: no "Analysing…" forever, and a reframe does not wait for faces that never come
      await store.undo('studio');
      expect(store.project.media.some((m) => m.id === waiting)).toBe(true);
      const t0 = Date.now();
      expect(await store.faces(waiting)).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(2_000);
    } finally {
      await srv.close();
      process.env.LYNK_FACES = prev;
    }
  }, 120_000);

  it('a reframe on a file still waiting in the analysis queue waits for its faces', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { width: 1080, height: 1920 });
    const prev = process.env.LYNK_FACES;
    process.env.LYNK_FACES = '1';
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      // two files ahead of it take both places in the queue
      const talk = readFileSync(testMedia().talk);
      for (const name of ['a.mp4', 'b.mp4']) expect((await fetch(`${srv.url}/api/import`, { method: 'POST', headers: { 'x-filename': name }, body: talk })).status).toBe(200);
      const up = await fetch(`${srv.url}/api/import`, { method: 'POST', headers: { 'x-filename': 'face.mp4' }, body: readFileSync(faceVideo()) });
      const { asset } = await up.json() as { asset: { id: string } };
      expect(srv.store.analysis[asset.id]).toBeUndefined();
      const r = await fetch(`${srv.url}/api/ops`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'studio', ops: [
          { op: 'clip.add', trackId: srv.store.project.tracks[0].id, clip: { id: 'c_face', type: 'video', mediaId: asset.id } },
          { op: 'clip.reframe', id: 'c_face', follow: 'face' },
        ] }),
      });
      const body = await r.json() as { ok: boolean };
      expect(r.status, JSON.stringify(body)).toBe(200);
      expect(body.ok).toBe(true);
      expect(srv.store.analysis[asset.id].faces?.frames.length).toBeGreaterThan(0);
    } finally {
      await srv.close();
      process.env.LYNK_FACES = prev;
    }
  }, 120_000);

  it('imports files by path (the desktop app\'s drop) through the same queue, as a copy in media/', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const src = join(tempDir(), 'Mijn clip.mp4');
      writeFileSync(src, readFileSync(testMedia().talk));
      const assets = await srv.importFiles([src]);
      expect(assets).toHaveLength(1);
      expect(assets[0].path).toBe('media/Mijn-clip.mp4');
      // named as the upload of that file is
      expect(assets[0].name).toBe('Mijn clip.mp4');
      expect(existsSync(src)).toBe(true);
      await expect.poll(() => !!srv.store.analysis[assets[0].id], { timeout: 30_000 }).toBe(true);
      expect(existsSync(srv.store.paths.proxy(assets[0].id))).toBe(true);
      await expect(srv.importFiles([join(dir, 'nope.mp4')])).rejects.toThrow(/not found/i);
    } finally {
      await srv.close();
    }
  });

  it('media whose analysis stopped when the project closed is analysed when it opens again', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    let srv = await startStudioServer({ dir, port: 0 });
    let id: string;
    try {
      // a 64 s clip: its analysis runs for seconds
      const [asset] = await srv.importFiles([longTalkVideo()]);
      id = asset.id;
      await vi.waitFor(() => expect(childProcesses().filter((p) => /ffmpeg/i.test(p)).length).toBeGreaterThan(0), { timeout: 30_000, interval: 50 });
      // FFmpeg has written part of the proxy
      await new Promise((r) => setTimeout(r, 1000));
    } finally {
      // she switches project in the middle of it
      await srv.close();
    }
    const paths = srv.store.paths;
    expect(existsSync(paths.analysis(id))).toBe(false);
    // nothing half-written is left where a finished analysis keeps its files
    for (const f of [paths.proxy(id), paths.filmstrip(id), paths.filmstripMeta(id), paths.waveform(id)]) expect(existsSync(f), f).toBe(false);
    // she switches back
    srv = await startStudioServer({ dir, port: 0 });
    try {
      const state = await (await fetch(`${srv.url}/api/state`)).json() as { analyzing: string[] };
      expect(state.analyzing).toContain(id);
      await expect.poll(() => !!srv.store.analysis[id], { timeout: 120_000 }).toBe(true);
      // the store keeps the analysis, then clears its pending mark on disk, then lets go of the file:
      // under load a look can fall in between
      await expect.poll(() => srv.store.analyzing.has(id), { timeout: 10_000 }).toBe(false);
      expect((await probe(paths.proxy(id))).duration).toBeCloseTo(64, 0);
      for (const f of [paths.filmstrip(id), paths.filmstripMeta(id), paths.waveform(id)]) expect(existsSync(f), f).toBe(true);
      // nothing marks it as interrupted any more
      expect(readdirSync(join(dir, '.cache', 'analysing'))).toEqual([]);
    } finally {
      await srv.close();
    }
  }, 240_000);

  it('media imported without analysis, or whose analysis failed, is not analysed when the project opens', async () => {
    const dir = tempDir();
    const st = await ProjectStore.init(dir, {});
    // asked for no analysis (lynk import --no-analyze)
    const skipped = await st.importMedia(testMedia().talk, { analyze: false });
    const broken = await st.importMedia(testMedia().wide, { analyze: false });
    writeFileSync(st.mediaPath(broken), 'not a video');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(st.analyze(broken.id, { faces: false })).rejects.toThrow();
    } finally {
      warn.mockRestore();
    }
    await st.close();
    const analyze = vi.spyOn(ProjectStore.prototype, 'analyze');
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const state = await (await fetch(`${srv.url}/api/state`)).json() as { analyzing: string[] };
      expect(state.analyzing).toEqual([]);
      expect(analyze).not.toHaveBeenCalled();
      expect(srv.store.analysis[skipped.id]).toBeUndefined();
      expect(srv.store.analysis[broken.id]).toBeUndefined();
    } finally {
      analyze.mockRestore();
      await srv.close();
    }
  });

  it('an analysis a killed process left unfinished runs again once when the project opens, and what it left is removed', async () => {
    const dir = tempDir();
    const st = await ProjectStore.init(dir, {});
    const media = await st.importMedia(testMedia().talk, { analyze: false });
    await st.close();
    // what a process killed during the analysis leaves: its run's folder, with part of a proxy in it
    const left = join(dir, '.cache', 'analysing', media.id, `${2 ** 22 + 12345}-1`);
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, 'proxy.mp4'), 'part of a proxy');
    const analyze = vi.spyOn(ProjectStore.prototype, 'analyze');
    let srv = await startStudioServer({ dir, port: 0 });
    try {
      expect(srv.store.analyzing.has(media.id)).toBe(true);
      expect(existsSync(left)).toBe(false);
      await expect.poll(() => !!srv.store.analysis[media.id], { timeout: 60_000 }).toBe(true);
      expect(analyze.mock.calls.filter(([id]) => id === media.id)).toHaveLength(1);
      expect(readdirSync(join(dir, '.cache', 'analysing'))).toEqual([]);
    } finally {
      await srv.close();
    }
    // done: the next open runs nothing
    analyze.mockClear();
    srv = await startStudioServer({ dir, port: 0 });
    try {
      expect(srv.store.analyzing.size).toBe(0);
      expect(analyze).not.toHaveBeenCalled();
    } finally {
      analyze.mockRestore();
      await srv.close();
    }
  }, 120_000);

  it('a leftover in .cache/analysing that cannot be removed does not stop the project from opening', async () => {
    const dir = tempDir();
    const st = await ProjectStore.init(dir, {});
    await st.close();
    // the mark of an analysis interrupted while queued, for media that was removed since
    mkdirSync(join(dir, '.cache', 'analysing', 'm_removed'), { recursive: true });
    // nothing under .cache/analysing can be removed (on Windows: a scanner or indexer holding it)
    const rmSync = fs.rmSync;
    fs.rmSync = ((path: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(path).includes(`${sep}analysing${sep}`)) throw Object.assign(new Error(`EPERM: operation not permitted, rm '${path}'`), { code: 'EPERM' });
      return rmSync(path, opts);
    }) as typeof fs.rmSync;
    syncBuiltinESMExports();
    let srv: Awaited<ReturnType<typeof startStudioServer>> | undefined;
    try {
      srv = await startStudioServer({ dir, port: 0 });
      expect((await fetch(`${srv.url}/api/state`)).status).toBe(200);
      expect(srv.store.analyzing.size).toBe(0);
    } finally {
      fs.rmSync = rmSync;
      syncBuiltinESMExports();
      await srv?.close();
    }
    // removed at a later open, once it can be
    const again = await startStudioServer({ dir, port: 0 });
    try {
      expect(readdirSync(join(dir, '.cache', 'analysing'))).toEqual([]);
    } finally {
      await again.close();
    }
  });

  it('a run another process started hours ago counts as dead, though a process with its id is alive', async () => {
    const dir = tempDir();
    const st = await ProjectStore.init(dir, {});
    const old = await st.importMedia(testMedia().talk, { analyze: false });
    const recent = await st.importMedia(testMedia().wide, { analyze: false });
    await st.close();
    // runs of a live process (the pid is our parent's): one started 4 hours ago, which no analysis takes
    // (its pid since reused, or a process on another machine sharing the folder), one started a moment ago
    const run = (startedAt: number) => `${process.ppid}-${startedAt.toString(36)}-${process.ppid.toString(36)}-1`;
    const stale = join(dir, '.cache', 'analysing', old.id, run(Date.now() - 4 * 3600_000));
    const live = join(dir, '.cache', 'analysing', recent.id, run(Date.now()));
    for (const f of [stale, live]) mkdirSync(f, { recursive: true });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      expect([...srv.store.analyzing]).toEqual([old.id]);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(live)).toBe(true);
      await expect.poll(() => !!srv.store.analysis[old.id], { timeout: 60_000 }).toBe(true);
    } finally {
      await srv.close();
    }
  }, 120_000);

  it('closing the server marks the project closed before anything else it waits for', async () => {
    // Ctrl+C stops FFmpeg as well as the server. An analysis whose FFmpeg exits before the project
    // counts as closed reads as failed, and loses its mark as interrupted: the next open would not run it.
    const dir = tempDir();
    await ProjectStore.init(dir, {});
    const srv = await startStudioServer({ dir, port: 0 });
    const order: string[] = [];
    const close = srv.store.close.bind(srv.store);
    srv.store.close = () => {
      order.push('project closed');
      return close();
    };
    const closing = srv.close();
    order.push('server.close() returned its promise');
    await closing;
    expect(order).toEqual(['project closed', 'server.close() returned its promise']);
  });

  it('a file this process is still analysing is not queued again when the project opens', async () => {
    const dir = tempDir();
    const st = await ProjectStore.init(dir, {});
    const media = await st.importMedia(longTalkVideo(), { analyze: false });
    // another store of this process (an agent's) is analysing it
    const running = st.analyze(media.id, { faces: false });
    running.catch(() => undefined);
    await vi.waitFor(() => expect(childProcesses().filter((p) => /ffmpeg/i.test(p)).length).toBeGreaterThan(0), { timeout: 30_000, interval: 50 });
    const analyze = vi.spyOn(ProjectStore.prototype, 'analyze');
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      expect(srv.store.analyzing.has(media.id)).toBe(false);
      expect(analyze).not.toHaveBeenCalled();
    } finally {
      analyze.mockRestore();
      await srv.close();
      await st.close();
    }
  }, 120_000);

  it.runIf(process.platform === 'linux')('closing the server closes the render browsers and the faces page of its project', async () => {
    // a clean start: no browser left by an earlier test in this process
    await closeRenderers();
    const dir = tempDir();
    const st = await ProjectStore.init(dir, { width: 360, height: 640 });
    await st.apply([{ op: 'clip.add', trackId: st.project.tracks[1].id, clip: { type: 'text', text: 'Dag', start: 0, duration: 3 } }]);
    st.close();
    const prev = process.env.LYNK_FACES;
    process.env.LYNK_FACES = '1';
    const srv = await startStudioServer({ dir, port: 0 });
    const seen = new Set<number>();
    const note = () => { for (const pid of chromiumUnder().keys()) seen.add(pid); };
    try {
      const up = await fetch(`${srv.url}/api/import`, { method: 'POST', headers: { 'x-filename': 'face.mp4' }, body: readFileSync(faceVideo()) });
      const { asset } = await up.json() as { asset: { id: string } };
      expect(await srv.store.faces(asset.id)).toBeTruthy();
      note();
      // a still, as an agent renders one (render_frame, `lynk frame`)
      expect((await frameAction(srv.store, 0.5, 180)).length).toBeGreaterThan(0);
      note();
      // an export, followed as the studio follows it: by its 'export' events
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      await nextMessage(ws, (m) => m.type === 'hello');
      const exported = new Promise<Record<string, unknown>>((resolve) => ws.on('message', (d) => {
        note();
        const m = JSON.parse(String(d)) as Record<string, unknown>;
        if (m.type === 'export' && (m.status === 'done' || m.status === 'error')) resolve(m);
      }));
      await fetch(`${srv.url}/api/export`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ preset: 'tiktok', quality: 'small' }) });
      expect((await exported).status).toBe('done');
      ws.close();
      expect(seen.size).toBeGreaterThan(0);
    } finally {
      await srv.close();
      process.env.LYNK_FACES = prev;
    }
    // `lynk studio` keeps running Node after its server closes: nothing of the project is left running
    await expect.poll(() => [...seen].filter(running), { timeout: 5_000 }).toEqual([]);
  }, 180_000);

  it('runs an export job and streams its progress', async () => {
    const dir = tempDir();
    const st = await ProjectStore.init(dir, { width: 360, height: 640 });
    await st.apply([{ op: 'clip.add', trackId: st.project.tracks[1].id, clip: { type: 'text', text: 'Server export', start: 0, duration: 1 } }]);
    st.close();
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      await nextMessage(ws, (m) => m.type === 'hello');
      const done = nextMessage(ws, (m) => m.type === 'export' && (m.status === 'done' || m.status === 'error'), 60_000);
      const r = await fetch(`${srv.url}/api/export`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ preset: 'tiktok', quality: 'small' }) });
      expect(r.status).toBe(202);
      const job = await r.json();
      const fin = await done;
      expect(fin.error).toBeUndefined();
      expect(fin.status).toBe('done');
      expect(fin.id).toBe(job.id);
      const file = (fin.result as { file: string }).file;
      const rel = file.slice(dir.length + 1);
      const dl = await fetch(`${srv.url}/project-files/${rel}`);
      expect(dl.status).toBe(200);
      expect(dl.headers.get('content-type')).toBe('video/mp4');
      // the studio follows an export by these events and renders no stills: neither has a route of its own
      expect((await fetch(`${srv.url}/api/export/${job.id}`)).status).toBe(404);
      expect((await fetch(`${srv.url}/api/still?t=0.5`)).status).toBe(404);
      ws.close();
    } finally {
      await srv.close();
    }
  });

  it('broadcasts progress to studio clients', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Progress' });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      const hello = await nextMessage(ws, (m) => m.type === 'hello');
      expect(hello.progress).toBeNull();
      expect(hello.progressAt).toBeNull();
      // an agent in another process reports its plan
      const got = nextMessage(ws, (m) => m.type === 'progress' && m.progress !== null);
      const agent = await ProjectStore.open(dir);
      agent.setProgress({ steps: ['Cut', 'Captions'], current: 1, done: false }, 'mcp');
      const m = await got;
      expect(m.progress).toMatchObject({ steps: ['Cut', 'Captions'], current: 1, source: 'mcp' });
      expect(typeof m.at).toBe('number');
      agent.close();
      ws.close();
      const late = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      const lateHello = await nextMessage(late, (x) => x.type === 'hello');
      expect(lateHello.progress).toMatchObject({ current: 1 });
      expect(lateHello.progressAt).toBe(m.at);
      late.close();
    } finally {
      await srv.close();
    }
  });

  it('sends one progress message for a write from the server process itself', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Progress' });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      await nextMessage(ws, (m) => m.type === 'hello');
      const seen: unknown[] = [];
      ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'progress') seen.push(m); });
      srv.store.setProgress({ steps: ['A', 'B'], current: 0, done: false }, 'test');
      await new Promise((r) => setTimeout(r, 500));
      expect(seen).toHaveLength(1);
      ws.close();
    } finally {
      await srv.close();
    }
  });
  it('serves the MCP config for this project', async () => {
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Agent' });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const r = await fetch(`${srv.url}/api/agent-config`);
      expect(r.status).toBe(200);
      const body = await r.json() as { config: { mcpServers: { lynkmotion: { command: string; args: string[] } } }; command: string };
      const bin = join(import.meta.dirname, '..', 'bin', 'lynk.mjs');
      expect(body.config).toEqual({ mcpServers: { lynkmotion: { command: process.execPath, args: [bin, 'mcp'] } } });
      expect(existsSync(body.config.mcpServers.lynkmotion.args[0])).toBe(true);
      expect(body.command).toContain(bin);
      // another website cannot read it
      expect((await fetch(`${srv.url}/api/agent-config`, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    } finally {
      await srv.close();
    }
    // `lynk studio` passes its own entry script; the desktop app's bundled CLI runs in Electron's Node mode
    process.env.ELECTRON_RUN_AS_NODE = '1';
    try {
      expect(defaultAgentConfig('/app/dist/cli.mjs').config).toEqual({ mcpServers: { lynkmotion: { command: process.execPath, args: ['/app/dist/cli.mjs', 'mcp'], env: { ELECTRON_RUN_AS_NODE: '1' } } } });
      expect(defaultAgentConfig('/app/dist/cli.mjs').chatgpt).toEqual({ command: process.execPath, args: ['/app/dist/cli.mjs', 'mcp'], env: { ELECTRON_RUN_AS_NODE: '1' } });
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE;
    }
    const config = { mcpServers: { lynkmotion: { command: 'C:\\Lynk Motion\\Lynk Motion.exe', args: ['cli.mjs', 'mcp'], env: { ELECTRON_RUN_AS_NODE: '1' } } } };
    const injected = await startStudioServer({ dir, port: 0, agentConfig: () => ({ config, command: '"lynk.cmd"', chatgpt: { command: 'lynk', args: ['mcp'], env: {} } }) });
    try {
      expect(await (await fetch(`${injected.url}/api/agent-config`)).json()).toEqual({ config, command: '"lynk.cmd"', chatgpt: { command: 'lynk', args: ['mcp'], env: {} } });
    } finally {
      await injected.close();
    }
  });

  describe('imports, transcripts and cut-outs she starts in the studio', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env.OPENAI_API_KEY;
      delete process.env.REMOVEBG_API_KEY;
    });

    it('are tagged as the studio, not as an agent', async () => {
      const m = testMedia();
      const realFetch = globalThis.fetch;
      // the providers' services answer from here; the test's own requests to the server go through
      vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/audio/transcriptions')) return Response.json({ language: 'nl', text: 'Hoi.', words: [{ word: 'Hoi', start: 0.1, end: 0.4 }] });
        if (u.startsWith('https://api.remove.bg/')) return new Response(readFileSync(m.logo));
        return realFetch(url, init);
      });
      process.env.OPENAI_API_KEY = 'test';
      process.env.REMOVEBG_API_KEY = 'test';
      const dir = tempDir();
      await ProjectStore.init(dir, { name: 'Zelf' });
      const srv = await startStudioServer({ dir, port: 0 });
      try {
        const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
        await nextMessage(ws, (x) => x.type === 'hello');
        const sources: string[] = [];
        ws.on('message', (d) => { const x = JSON.parse(String(d)); if (x.type === 'change') sources.push(x.source); });
        const post = async (path: string, body: BodyInit, headers: Record<string, string> = { 'content-type': 'application/json' }) => {
          const r = await realFetch(`${srv.url}${path}`, { method: 'POST', headers, body });
          expect(r.status, `${path}: ${await r.clone().text()}`).toBe(200);
          return r.json();
        };
        const talk = (await post('/api/import', readFileSync(m.talk), { 'x-filename': 'talk.mp4' })).asset.id as string;
        const logo = (await post('/api/import', readFileSync(m.logo), { 'x-filename': 'logo.png' })).asset.id as string;
        await post('/api/transcribe', JSON.stringify({ mediaId: talk, provider: 'openai' }));
        await post('/api/cutout', JSON.stringify({ mediaId: logo, provider: 'removebg' }));
        await new Promise((r) => setTimeout(r, 300));
        expect(sources).toEqual(['studio', 'studio', 'studio', 'studio']);
        ws.close();
      } finally {
        await srv.close();
      }
    });
  });

  it('names who made an edit in another process: the CLI as cli, Claude over MCP as mcp, a text editor as disk', async () => {
    const LYNK = join(import.meta.dirname, '..', 'bin', 'lynk.mjs');
    const dir = tempDir();
    await ProjectStore.init(dir, { name: 'Wie' });
    const srv = await startStudioServer({ dir, port: 0 });
    const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
    try {
      await nextMessage(ws, (x) => x.type === 'hello');
      const named = (name: string) => nextMessage(ws, (x) => x.type === 'change' && (x.project as { name: string }).name === name, 20_000);

      const byCli = named('Van de CLI');
      await promisify(execFile)(process.execPath, [LYNK, 'ops', dir, JSON.stringify([{ op: 'project.update', name: 'Van de CLI' }])]);
      expect((await byCli).source).toBe('cli');

      const byMcp = named('Van Claude');
      const client = new Client({ name: 'test', version: '0' });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [LYNK, 'mcp', dir], stderr: 'pipe', env: { ...process.env } as Record<string, string> }));
      try {
        const r = await client.callTool({ name: 'apply_ops', arguments: { ops: [{ op: 'project.update', name: 'Van Claude' }] } });
        expect(r.isError).toBeFalsy();
        expect((await byMcp).source).toBe('mcp');
      } finally {
        await client.close();
      }

      // edited by hand: not the last writer's name
      const byHand = named('Met de hand');
      const file = join(dir, 'project.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), name: 'Met de hand' }, null, 2));
      expect((await byHand).source).toBe('disk');
    } finally {
      ws.close();
      await srv.close();
    }
  });

  it('sends the connected AI apps and their activity in the hello, and broadcasts both live', async () => {
    const saved = process.env.LYNK_CONFIG_DIR;
    process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');
    const dir = tempDir();
    const first = await ProjectStore.init(dir, { name: 'Feed' });
    const entry = (id: string, status: 'start' | 'done') => ({ id, at: Date.now(), app: 'claude' as const, name: 'Claude', tool: 'get_context', status, label: { key: 'look' as const } });
    first.recordActivity(entry('old', 'done'));
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      const hello = await nextMessage(ws, (m) => m.type === 'hello');
      expect(hello.clients).toEqual([]);
      expect(hello.activity).toMatchObject([{ id: 'old' }]);

      // another process (the MCP server) writes a line: only the new one is broadcast
      const got = nextMessage(ws, (m) => m.type === 'activity', 2000);
      first.recordActivity(entry('new', 'start'));
      expect((await got).entries).toMatchObject([{ id: 'new', status: 'start' }]);

      const clients = nextMessage(ws, (m) => m.type === 'clients', 2000);
      const since = Date.now();
      writePresence(clientsDir(), { app: 'chatgpt', name: 'chatgpt', label: 'ChatGPT', pid: process.pid, at: since, since });
      expect((await clients).clients).toMatchObject([{ app: 'chatgpt', label: 'ChatGPT' }]);
      // its refresh every 30 s (the same app, a newer time) is no news
      const again = nextMessage(ws, (m) => m.type === 'clients', 1500).then(() => 'sent', () => 'quiet');
      writePresence(clientsDir(), { app: 'chatgpt', name: 'chatgpt', label: 'ChatGPT', pid: process.pid, at: since + 30_000, since });
      expect(await again).toBe('quiet');
      ws.close();
    } finally {
      await srv.close();
      await first.close();
      if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved;
    }
  });

  it('drops an AI app whose process died without a trace in the presence folder', async () => {
    const saved = process.env.LYNK_CONFIG_DIR;
    process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');
    const dir = tempDir();
    const store = await ProjectStore.init(dir, { name: 'Crash' });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writePresence(clientsDir(), { app: 'claude', name: 'claude-ai', label: 'Claude', pid: child.pid!, at: Date.now() });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      const hello = await nextMessage(ws, (m) => m.type === 'hello');
      expect(hello.clients).toMatchObject([{ label: 'Claude' }]);
      // a crash: the file stays, nothing in the folder changes
      const gone = nextMessage(ws, (m) => m.type === 'clients', 8000);
      child.kill('SIGKILL');
      expect((await gone).clients).toEqual([]);
      ws.close();
    } finally {
      child.kill('SIGKILL');
      await srv.close();
      await store.close();
      if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved;
    }
  }, 15_000);

  it('still drops a crashed AI app after the presence folder changed while the server ran', async () => {
    const saved = process.env.LYNK_CONFIG_DIR;
    process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');
    const dir = tempDir();
    const store = await ProjectStore.init(dir, { name: 'Crash2' });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const srv = await startStudioServer({ dir, port: 0 });
    try {
      const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
      await nextMessage(ws, (m) => m.type === 'hello');
      // a folder event: an AI app connects while the studio runs
      const joined = nextMessage(ws, (m) => m.type === 'clients', 3000);
      writePresence(clientsDir(), { app: 'claude', name: 'claude-ai', label: 'Claude', pid: child.pid!, at: Date.now() });
      expect((await joined).clients).toMatchObject([{ label: 'Claude' }]);
      // then it crashes, leaving its file: no further folder event
      const gone = nextMessage(ws, (m) => m.type === 'clients', 8000);
      child.kill('SIGKILL');
      expect((await gone).clients).toEqual([]);
      ws.close();
    } finally {
      child.kill('SIGKILL');
      await srv.close();
      await store.close();
      if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved;
    }
  }, 20_000);
});
