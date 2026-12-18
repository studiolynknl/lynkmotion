import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { MediaAsset } from '@lynkmotion/core';
import { FFMPEG } from './ffmpeg.ts';
import { killTree } from './process-tree.ts';

/** Decoders started in this process (tests count them). */
export const decoderStats = { started: 0 };

/**
 * A decoder reads forward to a frame at most this many seconds ahead; further ahead it is replaced
 * by one that seeks. The render page assigns streams with the same limit (`MAX_FORWARD_SKIP` in
 * packages/renderer/src/streams.ts).
 */
export const MAX_FORWARD_SKIP = 1;

/** Decoders kept open per consumer (render page); the least recently used beyond this is closed. */
const MAX_SESSIONS = 16;

/**
 * A decoder its consumer has not read from in this many requests (3 s of frames with one video
 * clip on screen) is closed when the consumer starts another: a paused 1080p decoder holds
 * about 180 MB, and a later cut that does come back to it only has to seek.
 */
const IDLE_REQUESTS = 90;

/**
 * Sequential video frame decoder: one FFmpeg process per stream streams frames at the project
 * frame rate, so exporting never seeks per frame. Frames are planar I420, BT.709 full range
 * (1.5 bytes per pixel; the render page converts them with `i420ToRgba`).
 */
class DecoderSession {
  private proc: ChildProcessWithoutNullStreams;
  private chunks: Buffer[] = [];
  private buffered = 0;
  private waiters: (() => void)[] = [];
  private ended = false;
  private err = '';
  /** Index of the next frame to be read; frame i shows source time t0 + i / fps. */
  next = 0;
  last: Buffer | null = null;
  lastUsed = Date.now();
  used = 0;
  readonly frameSize: number;

  constructor(readonly file: string, readonly t0: number, readonly fps: number, readonly width: number, readonly height: number) {
    this.frameSize = width * height * 1.5;
    decoderStats.started++;
    this.proc = spawn(FFMPEG, [
      '-hide_banner', '-nostdin', '-v', 'error', '-ss', t0.toFixed(6), '-i', file, '-an', '-sn', '-dn',
      '-vf', `fps=${fps},scale=${width}:${height}:flags=bicubic+accurate_rnd:out_color_matrix=bt709:out_range=pc,format=yuv420p`, '-f', 'rawvideo', 'pipe:1',
    ]);
    this.proc.stdout.on('data', (d: Buffer) => {
      this.chunks.push(d);
      this.buffered += d.length;
      if (this.buffered > this.frameSize * 4) this.proc.stdout.pause();
      this.wake();
    });
    this.proc.stderr.on('data', (d: Buffer) => { this.err = (this.err + d.toString()).slice(-4000); });
    this.proc.on('close', () => { this.ended = true; this.wake(); });
    this.proc.on('error', () => { this.ended = true; this.wake(); });
  }

  /**
   * The frame this decoder shows for source time t: the nearest one, the earlier one on a tie.
   * Equal to `next - 1` means the frame read last (held, as in slow motion).
   */
  indexOf(t: number) {
    return Math.ceil((t - this.t0) * this.fps - 0.5 - 1e-6);
  }

  private wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** Wait until `frames` frames are buffered or the source has ended. */
  private async fill(frames = 1) {
    while (this.buffered < this.frameSize * frames && !this.ended) {
      this.proc.stdout.resume();
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }

  /** Move one frame out of the buffer, into `into` when given. */
  private take(into?: Buffer) {
    let off = 0;
    while (off < this.frameSize) {
      const c = this.chunks[0];
      const n = Math.min(c.length, this.frameSize - off);
      if (into) c.copy(into, off, 0, n);
      off += n;
      if (n === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(n);
    }
    this.buffered -= this.frameSize;
    if (this.buffered < this.frameSize * 4) this.proc.stdout.resume();
    this.next++;
  }

  /** Next frame, or the last frame again once the source has ended (hold). */
  async read(): Promise<Buffer> {
    this.lastUsed = Date.now();
    await this.fill();
    if (this.buffered < this.frameSize) {
      if (this.last) return this.last;
      throw new Error(`No frames decoded from ${this.file} at ${this.t0}s. ${this.err.trim().split('\n').pop() ?? ''}`);
    }
    const frame = Buffer.allocUnsafe(this.frameSize);
    this.take(frame);
    this.last = frame;
    return frame;
  }

  /**
   * Read past frames up to (not including) frame `i`, without copying them. The source's last
   * frame is kept, so read() can hold it when `i` lies past the end.
   */
  async skipTo(i: number) {
    while (this.next < i) {
      await this.fill(2);
      if (this.buffered < this.frameSize) return;
      if (this.buffered < this.frameSize * 2) await this.read();
      else this.take();
    }
  }

  close() {
    killTree(this.proc);
  }
}

export function frameSize(asset: MediaAsset, maxSide: number): [number, number] {
  const w = asset.probe.width ?? 16;
  const h = asset.probe.height ?? 16;
  const k = Math.min(1, maxSide / Math.max(w, h));
  return [Math.max(2, Math.round((w * k) / 2) * 2), Math.max(2, Math.round((h * k) / 2) * 2)];
}

export class FrameServer {
  private sessions = new Map<string, DecoderSession>();
  private timer: NodeJS.Timeout;
  /** Requests per consumer so far; a session's `used` is the count at its last request. */
  private uses = new Map<string, number>();

  constructor() {
    this.timer = setInterval(() => this.reap(), 10_000);
    this.timer.unref();
  }

  /**
   * The frame of `asset` at source time t for decoder stream `key` of `consumer`. A stream reads
   * forward; it holds its frame when asked for the same frame again, and starts a new decoder for a
   * jump back or more than `MAX_FORWARD_SKIP` seconds ahead.
   */
  async frame(asset: MediaAsset, file: string, t: number, fps: number, key: string, maxSide: number, consumer = 'default'): Promise<{ data: Buffer; width: number; height: number }> {
    const [width, height] = frameSize(asset, maxSide);
    const id = `${consumer}|${key}|${file}|${fps}|${width}x${height}`;
    let s = this.sessions.get(id);
    const use = (this.uses.get(consumer) ?? 0) + 1;
    this.uses.set(consumer, use);
    if (s) {
      const i = s.indexOf(t);
      s.used = use;
      if (s.last && i === s.next - 1) {
        s.lastUsed = Date.now();
        return { data: s.last, width, height };
      }
      if (i < s.next - 1 || i - s.next > MAX_FORWARD_SKIP * fps) {
        s.close();
        this.sessions.delete(id);
        s = undefined;
      } else {
        await s.skipTo(i);
      }
    }
    if (!s) {
      this.evict(consumer, use);
      s = new DecoderSession(file, Math.max(0, t), fps, width, height);
      s.used = use;
      this.sessions.set(id, s);
      try {
        return { data: await s.read(), width, height };
      } catch (e) {
        if (t <= 0) throw e;
        // FFmpeg drops a frame that starts before the seek point, so seeking into the last frame of a
        // clip (or past its end) decodes nothing. Start a second earlier and read forward instead;
        // once the source ends, read() holds its last frame.
        s.close();
        const end = asset.probe.duration ?? t;
        s = new DecoderSession(file, Math.max(0, Math.min(t, end) - 1), fps, width, height);
        s.used = use;
        this.sessions.set(id, s);
        await s.skipTo(s.indexOf(t));
      }
    }
    const data = await s.read();
    return { data, width, height };
  }

  /** Before `consumer` starts a decoder: close its idle ones, and keep at most MAX_SESSIONS - 1 open. */
  private evict(consumer: string, use: number) {
    const mine = [...this.sessions].filter(([k]) => k.startsWith(`${consumer}|`)).sort((a, b) => a[1].used - b[1].used);
    while (mine.length && (mine.length >= MAX_SESSIONS || use - mine[0][1].used > IDLE_REQUESTS)) {
      const [k, old] = mine.shift()!;
      old.close();
      this.sessions.delete(k);
    }
  }

  private reap() {
    const now = Date.now();
    for (const [k, s] of this.sessions) {
      if (now - s.lastUsed > 30_000) {
        s.close();
        this.sessions.delete(k);
      }
    }
  }

  closeAll() {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
    this.uses.clear();
  }

  dispose() {
    this.closeAll();
    clearInterval(this.timer);
  }
}
