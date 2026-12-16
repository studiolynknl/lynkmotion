/**
 * Which decoder ("stream") of the engine's frame server each video clip of a frame reads from.
 * The engine keeps one sequential FFmpeg decoder per stream key: reading forward is cheap, a
 * jump back starts a new decoder. Cuts of one source that continue forward share a stream,
 * so a 200-cut edit of one recording decodes it once instead of starting 200 decoders.
 */

/**
 * A new clip continues a stream that is at most this far behind it in the source. Further ahead,
 * a new decoder that seeks costs less than decoding every frame in between. The engine's frame
 * server uses the same limit (`MAX_FORWARD_SKIP` in packages/engine/src/frames.ts).
 */
export const MAX_FORWARD_SKIP = 1;

/** Streams remembered per page; the engine closes decoders beyond the same number. */
export const MAX_STREAMS = 16;

export interface StreamRequest { mediaId: string; clipId: string; t: number }

interface Stream { key: string; mediaId: string; clipId: string; t: number; frame: number }

export class VideoStreams {
  private streams: Stream[] = [];
  private frame = 0;
  private count = 0;

  /** `prefix` keeps keys of separate renders apart; `fps` is the rate frames are decoded at. */
  constructor(private prefix: string, private fps: number) {}

  get size() {
    return this.streams.length;
  }

  /**
   * Stream keys for the video requests of one frame, in order. A clip that was on the previous
   * frame keeps its stream. A clip that starts takes a stream of the same source that is free
   * in this frame and that it continues forward from (the nearest one); otherwise a new stream.
   * Call once per frame, also for frames without video, so a stream's clip is known to have left.
   */
  assign(requests: StreamRequest[]): string[] {
    this.frame++;
    const out: (Stream | undefined)[] = new Array(requests.length);
    const taken = new Set<Stream>();
    requests.forEach((r, i) => {
      const s = this.streams.find((x) => !taken.has(x) && x.frame === this.frame - 1 && x.clipId === r.clipId && x.mediaId === r.mediaId);
      if (s) { out[i] = s; taken.add(s); }
    });
    const hold = 0.5 / this.fps;
    requests.forEach((r, i) => {
      if (out[i]) return;
      let best: Stream | undefined;
      for (const s of this.streams) {
        if (taken.has(s) || s.mediaId !== r.mediaId) continue;
        const ahead = r.t - s.t;
        if (ahead < -hold || ahead > MAX_FORWARD_SKIP) continue;
        if (!best || ahead < r.t - best.t) best = s;
      }
      if (!best) {
        best = { key: `${this.prefix}${++this.count}`, mediaId: r.mediaId, clipId: r.clipId, t: r.t, frame: this.frame };
        this.streams.push(best);
      }
      out[i] = best;
      taken.add(best);
    });
    requests.forEach((r, i) => Object.assign(out[i]!, { clipId: r.clipId, t: r.t, frame: this.frame }));
    if (this.streams.length > MAX_STREAMS) {
      this.streams.sort((a, b) => b.frame - a.frame);
      this.streams.length = MAX_STREAMS;
    }
    return out.map((s) => s!.key);
  }
}
