import { describe, expect, it } from 'vitest';
import { MAX_FORWARD_SKIP, VideoStreams } from '../src/streams.ts';

const req = (clipId: string, t: number, mediaId = 'm1') => ({ mediaId, clipId, t });

describe('video decoder streams', () => {
  it('keeps one stream while cuts of a source continue forward, across gaps', () => {
    const v = new VideoStreams('p', 30);
    const keys = new Set<string>();
    let src = 0;
    for (let cut = 0; cut < 200; cut++) {
      src += (cut % 4) / 30; // gaps of 0 to 3 frames between cuts
      for (let f = 0; f < 3; f++) keys.add(v.assign([req(`c${cut}`, src + f / 30)])[0]);
      src += 3 / 30;
      if (cut % 50 === 0) v.assign([]); // a frame with no video (a gap in the timeline)
    }
    expect([...keys]).toEqual(['p1']);
  });

  it('starts a new stream for a jump back or far ahead in the source', () => {
    const v = new VideoStreams('p', 30);
    expect(v.assign([req('a', 10)])).toEqual(['p1']);
    expect(v.assign([req('b', 5)])).toEqual(['p2']);
    expect(v.assign([req('c', 5 + MAX_FORWARD_SKIP + 1)])).toEqual(['p3']);
    // a later cut that continues from the first one picks it up again
    expect(v.assign([req('d', 10.5)])).toEqual(['p1']);
  });

  it('gives two clips of one source on screen together a stream each, every frame', () => {
    const v = new VideoStreams('p', 30);
    for (let f = 0; f < 30; f++) {
      // the clip that is ahead in the source asks first; it must not take the other clip's stream
      expect(v.assign([req('top', 2 + f / 30), req('bottom', 1 + f / 30)])).toEqual(['p1', 'p2']);
    }
    // a new cut of the top clip continues forward; the bottom clip keeps its own stream
    expect(v.assign([req('top2', 3.2), req('bottom', 2)])).toEqual(['p1', 'p2']);
  });

  it('keeps the outgoing clip on its stream during a crossfade between two cuts of one source', () => {
    const v = new VideoStreams('p', 30);
    for (let f = 0; f < 10; f++) v.assign([req('a', f / 30)]);
    // crossfade: a continues past its end, b starts later in the source
    expect(v.assign([req('a', 10 / 30), req('b', 1)])).toEqual(['p1', 'p2']);
    expect(v.assign([req('a', 11 / 30), req('b', 1 + 1 / 30)])).toEqual(['p1', 'p2']);
    // after the crossfade a's stream is free again
    expect(v.assign([req('b', 1 + 2 / 30)])).toEqual(['p2']);
  });

  it('keeps sources apart', () => {
    const v = new VideoStreams('p', 30);
    expect(v.assign([req('a', 1, 'm1'), req('b', 1, 'm2')])).toEqual(['p1', 'p2']);
    expect(v.assign([req('c', 1.1, 'm2')])).toEqual(['p2']);
  });

  it('remembers a bounded number of streams', () => {
    const v = new VideoStreams('p', 30);
    for (let k = 0; k < 100; k++) v.assign([req(`c${k}`, 100 - k)]); // every cut jumps back
    expect(v.size).toBeLessThanOrEqual(16);
  });
});
