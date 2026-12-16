import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
});
