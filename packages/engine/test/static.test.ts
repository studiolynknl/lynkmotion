import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readdirSync, readlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { studioDist } from '../src/http/render-routes.ts';
import { sendFile } from '../src/http/static.ts';
import { tempDir } from './fixtures.ts';

let server: Server | null = null;
afterEach(() => { server?.close(); server = null; });

/** A server that sends one file, as the studio server sends proxies and media. */
async function serve(file: string): Promise<string> {
  server = createServer((req, res) => { if (!sendFile(req, res, file)) { res.writeHead(404); res.end(); } });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

describe('static files', () => {
  it('answers 304 for an unchanged proxy', async () => {
    const file = join(tempDir(), '.cache', 'proxies', 'm_a.mp4');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.alloc(4096, 1));
    const url = await serve(file);

    const first = await fetch(url);
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    const etag = first.headers.get('etag');
    const modified = first.headers.get('last-modified');
    expect(etag).toBeTruthy();
    expect(modified).toBeTruthy();

    // the browser asks again (no-cache): unchanged, so no body
    const again = await fetch(url, { headers: { 'if-none-match': etag! } });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
    expect((await again.arrayBuffer()).byteLength).toBe(0);
    expect((await fetch(url, { headers: { 'if-modified-since': modified! } })).status).toBe(304);
    // a video element asks for ranges: those are unchanged too
    expect((await fetch(url, { headers: { 'if-none-match': etag!, range: 'bytes=0-1023' } })).status).toBe(304);
    const part = await fetch(url, { headers: { range: 'bytes=0-1023', 'if-range': etag! } });
    expect(part.status).toBe(206);
    expect((await part.arrayBuffer()).byteLength).toBe(1024);

    // a new proxy (the media was analysed again) is sent in full
    writeFileSync(file, Buffer.alloc(8192, 2));
    const later = new Date(Date.now() + 5_000);
    utimesSync(file, later, later);
    const changed = await fetch(url, { headers: { 'if-none-match': etag! } });
    expect(changed.status).toBe(200);
    expect((await changed.arrayBuffer()).byteLength).toBe(8192);
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect((await fetch(url, { headers: { 'if-modified-since': modified! } })).status).toBe(200);
    // a range of the old file is not mixed with the new one: the whole file comes back
    const stale = await fetch(url, { headers: { range: 'bytes=0-1023', 'if-range': etag! } });
    expect(stale.status).toBe(200);
    expect((await stale.arrayBuffer()).byteLength).toBe(8192);
  });

  it.runIf(process.platform === 'linux')('closes the file of a range request the browser aborts', async () => {
    // a video element that seeks drops its range request after the first chunk
    const file = join(tempDir(), 'big.mp4');
    writeFileSync(file, Buffer.alloc(16 * 1024 * 1024, 7));
    const url = new URL(await serve(file));
    const openFds = () => readdirSync('/proc/self/fd').filter((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === file; } catch { return false; } }).length;
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((done) => {
        const req = request({ host: url.hostname, port: url.port, path: '/', headers: { Range: 'bytes=0-' } }, (res) => {
          res.once('data', () => { req.destroy(); done(); });
        });
        req.on('error', () => undefined);
        req.end();
      });
    }
    await expect.poll(openFds, { timeout: 5_000 }).toBe(0);
  });
});

describe('the built studio', () => {
  const built = (dir: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'render.html'), ''); return dir; };

  it('is found from the engine sources, from the desktop bundle in a checkout, and from an installed app', () => {
    const prev = process.env.LYNK_STUDIO_DIST;
    delete process.env.LYNK_STUDIO_DIST;
    try {
      const repo = join(tempDir(), 'checkout');
      const studio = built(join(repo, 'apps', 'studio', 'dist'));
      expect(studioDist(join(repo, 'packages', 'engine', 'src', 'http'))).toBe(studio);
      expect(studioDist(join(repo, 'apps', 'desktop', 'dist'))).toBe(studio);
      // installed: resources/app/dist/*.mjs, the studio in resources/studio
      const resources = join(tempDir(), 'Programs', 'Lynk Motion', 'resources');
      const installed = built(join(resources, 'studio'));
      expect(studioDist(join(resources, 'app', 'dist'))).toBe(installed);
    } finally {
      if (prev !== undefined) process.env.LYNK_STUDIO_DIST = prev;
    }
  });

  it('is the one LYNK_STUDIO_DIST names, when it is set', () => {
    const prev = process.env.LYNK_STUDIO_DIST;
    process.env.LYNK_STUDIO_DIST = join(tempDir(), 'elsewhere');
    try {
      expect(studioDist(join(tempDir(), 'apps', 'desktop', 'dist'))).toBe(process.env.LYNK_STUDIO_DIST);
    } finally {
      if (prev === undefined) delete process.env.LYNK_STUDIO_DIST; else process.env.LYNK_STUDIO_DIST = prev;
    }
  });
});
