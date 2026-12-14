import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { MediaAsset } from '@lynkmotion/core';
import { FFMPEG } from './ffmpeg.ts';

/**
 * Sequential video frame decoder: one FFmpeg process per clip streams frames
 * at the project frame rate, so exporting never seeks per frame. Frames are
 * planar I420, BT.709 full range (1.5 bytes per pixel; the render page
 * converts them with `i420ToRgba`).
 */
class DecoderSession {
  private proc: ChildProcessWithoutNullStreams;
  private chunks: Buffer[] = [];
  private buffered = 0;
  private waiters: (() => void)[] = [];
  private ended = false;
  private err = '';
  next = 0;
  last: Buffer | null = null;
  lastUsed = Date.now();
  readonly frameSize: number;

  constructor(readonly file: string, readonly t0: number, readonly fps: number, readonly width: number, readonly height: number) {
    this.frameSize = width * height * 1.5;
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
    this.proc.stderr.on('data', (d: Buffer) => { this.err += d.toString(); });
    this.proc.on('close', () => { this.ended = true; this.wake(); });
    this.proc.on('error', () => { this.ended = true; this.wake(); });
  }

  /** The source has ended and every decoded frame has been read. */
  get exhausted() {
    return this.ended && this.buffered < this.frameSize && this.last !== null;
  }

  get expectedTime() {
    return this.t0 + this.next / this.fps;
  }

  private wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** Next frame, or the last frame again once the source has ended (hold). */
  async read(): Promise<Buffer> {
    this.lastUsed = Date.now();
    while (this.buffered < this.frameSize && !this.ended) {
      this.proc.stdout.resume();
      await new Promise<void>((r) => this.waiters.push(r));
    }
    if (this.buffered < this.frameSize) {
      if (this.last) return this.last;
      throw new Error(`No frames decoded from ${this.file} at ${this.t0}s. ${this.err.trim().split('\n').pop() ?? ''}`);
    }
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const frame = Buffer.from(all.subarray(0, this.frameSize));
    const rest = all.subarray(this.frameSize);
    this.chunks = rest.length ? [rest] : [];
    this.buffered = rest.length;
    if (this.buffered < this.frameSize * 4) this.proc.stdout.resume();
    this.next++;
    this.last = frame;
    return frame;
  }

  close() {
    this.proc.kill('SIGKILL');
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

  constructor() {
    this.timer = setInterval(() => this.reap(), 10_000);
    this.timer.unref();
  }

  async frame(asset: MediaAsset, file: string, t: number, fps: number, key: string, maxSide: number): Promise<{ data: Buffer; width: number; height: number }> {
    const [width, height] = frameSize(asset, maxSide);
    const id = `${key}|${asset.id}|${fps}|${width}x${height}`;
    let s = this.sessions.get(id);
    const half = 0.5 / fps;
    if (s) {
      const ahead = t - s.expectedTime;
      if (ahead < -half || ahead > 2) {
        s.close();
        s = undefined;
      } else {
        while (t - s.expectedTime > half) await s.read();
      }
    }
    if (!s) {
      s = new DecoderSession(file, Math.max(0, t), fps, width, height);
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
        this.sessions.set(id, s);
        while (t - s.expectedTime > half && !s.exhausted) await s.read();
      }
    }
    const data = await s.read();
    return { data, width, height };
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
  }

  dispose() {
    this.closeAll();
    clearInterval(this.timer);
  }
}
