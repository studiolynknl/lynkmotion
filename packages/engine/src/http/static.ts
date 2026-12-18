import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, normalize, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';

export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.ico': 'image/x-icon', '.md': 'text/markdown', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};

/** Resolve `rel` inside `root`, refusing path traversal. */
export function safeJoin(root: string, rel: string): string | null {
  const p = resolve(root, normalize(decodeURIComponent(rel)).replace(/^([/\\])+/, ''));
  const r = resolve(root);
  return p === r || p.startsWith(r + sep) ? p : null;
}

/** The validator of a file version: size and modification time. A re-encoded proxy gets a new one. */
function etagOf(st: { size: number; mtimeMs: number }): string {
  return `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
}

/** Whether the browser's copy is still this version (If-None-Match, else If-Modified-Since). */
function notModified(req: IncomingMessage, etag: string, mtimeMs: number): boolean {
  const match = req.headers['if-none-match'];
  if (match !== undefined) return match.split(',').some((t) => { const v = t.trim(); return v === '*' || v.replace(/^W\//, '') === etag; });
  const since = Date.parse(req.headers['if-modified-since'] ?? '');
  // HTTP dates have whole seconds
  return Number.isFinite(since) && Math.floor(mtimeMs / 1000) * 1000 <= since;
}

/** A range of another version of the file must not be mixed in: an If-Range that does not match gets the whole file. */
function rangeStillValid(req: IncomingMessage, etag: string, mtimeMs: number): boolean {
  const v = req.headers['if-range'];
  if (v === undefined) return true;
  const ifRange = Array.isArray(v) ? v[0] : v;
  if (ifRange.startsWith('"') || ifRange.startsWith('W/')) return ifRange === etag;
  return Date.parse(ifRange) >= Math.floor(mtimeMs / 1000) * 1000;
}

/**
 * Serve a file with HTTP Range support (needed for video seeking). It carries an ETag and Last-Modified,
 * so a browser revalidating its copy (no-cache) gets a 304 without the body.
 */
export function sendFile(req: IncomingMessage, res: ServerResponse, file: string, cache = 'no-cache'): boolean {
  if (!existsSync(file)) return false;
  const st = statSync(file);
  if (!st.isFile()) return false;
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
  const etag = etagOf(st);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', cache);
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', new Date(st.mtimeMs).toUTCString());
  if (notModified(req, etag, st.mtimeMs)) {
    res.writeHead(304);
    res.end();
    return true;
  }
  res.setHeader('Content-Type', type);
  const range = rangeStillValid(req, etag, st.mtimeMs) ? req.headers.range : undefined;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? Number(m[1]) : 0;
    let end = m && m[2] ? Number(m[2]) : st.size - 1;
    if (m && !m[1] && m[2]) { start = st.size - Number(m[2]); end = st.size - 1; }
    if (start >= st.size || end >= st.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      res.end();
      return true;
    }
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') { res.end(); return true; }
    stream(createReadStream(file, { start, end }), res);
    return true;
  }
  res.writeHead(200, { 'Content-Length': st.size });
  if (req.method === 'HEAD') { res.end(); return true; }
  stream(createReadStream(file), res);
  return true;
}

/**
 * Send the file's bytes. `pipeline` closes the file when the browser drops the request (a video that
 * seeks does that all the time), where `pipe` kept it open: on Windows an open file cannot be replaced.
 */
function stream(file: ReturnType<typeof createReadStream>, res: ServerResponse) {
  // an aborted request or a file removed meanwhile: the response is already gone or cut off
  pipeline(file, res, () => undefined);
}

export async function readBody(req: IncomingMessage, limit = 512 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

export function sendJson(res: ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s), 'Cache-Control': 'no-store' });
  res.end(s);
}
