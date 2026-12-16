import { describe, expect, it } from 'vitest';
import { decoderStats, FrameServer, ProjectStore } from '../src/index.ts';
import { codedFrame, frameCodedVideo, rotatedVfrVideo, tempDir } from './fixtures.ts';

/** Average Y (luma) of a full-range I420 frame's top-left quarter. */
function lumaLeft(data: Buffer, width: number, height: number) {
  let sum = 0;
  let n = 0;
  for (let y = 0; y < height / 2; y++) for (let x = 0; x < width / 2; x++) { sum += data[y * width + x]; n++; }
  return sum / n;
}

describe('frame server', () => {
  it('holds the last frame when asked for a time after the last decodable frame, instead of failing', async () => {
    const store = await ProjectStore.init(tempDir(), {});
    const asset = await store.importMedia(rotatedVfrVideo(), { analyze: false });
    const server = new FrameServer();
    try {
      // the clip ends at 2 s; its last frame (12 fps, green|yellow) starts at 1.917 s
      for (const t of [1.99, 2.3]) {
        const f = await server.frame(asset, store.mediaPath(asset), t, 30, `k${t}`, 360);
        expect(f.data.length).toBe(f.width * f.height * 1.5);
        // shown upright, the last second has yellow on top (Y≈237 full range); the first second has blue there (Y≈18)
        expect(lumaLeft(f.data, f.width, f.height)).toBeGreaterThan(200);
      }
    } finally {
      server.dispose();
      store.close();
    }
  });
});

/** The frame number a full-range frame of `frameCodedVideo` shows. */
function frameNumber(data: Buffer, width: number) {
  const tv = (x: number) => data[64 * width + x] * (219 / 255) + 16;
  return codedFrame(tv(32), tv(96));
}

describe('frame server decoders', () => {
  async function setup() {
    const store = await ProjectStore.init(tempDir(), { width: 128, height: 128 });
    const asset = await store.importMedia(frameCodedVideo(), { analyze: false });
    const server = new FrameServer();
    const at = async (t: number, key = 'a') => {
      const f = await server.frame(asset, store.mediaPath(asset), t, 30, key, 128);
      return frameNumber(f.data, f.width);
    };
    return { store, server, at };
  }

  it('reads forward on one decoder, holds the frame for slow motion, and starts a new one for a jump back', async () => {
    const { store, server, at } = await setup();
    try {
      const before = decoderStats.started;
      const got: number[] = [];
      for (let k = 0; k < 6; k++) got.push(await at((60 + k) / 30)); // frames 60-65
      for (let k = 0; k < 6; k++) got.push(await at((70 + k * 0.5) / 30)); // half speed from frame 70
      for (let k = 0; k < 3; k++) got.push(await at((80 + 2 * k) / 30)); // double speed from frame 80
      expect(got).toEqual([60, 61, 62, 63, 64, 65, 70, 70, 71, 71, 72, 72, 80, 82, 84]);
      expect(decoderStats.started - before).toBe(1);
      expect(await at(30 / 30)).toBe(30); // backwards: a new decoder
      expect(await at(31 / 30)).toBe(31);
      expect(decoderStats.started - before).toBe(2);
      expect(await at(600 / 30)).toBe(600); // far ahead: seeking beats decoding every frame in between
      expect(decoderStats.started - before).toBe(3);
    } finally {
      server.dispose();
      store.close();
    }
  });

  it('keeps one decoder per stream, so two streams of one source at different times both stay correct', async () => {
    const { store, server, at } = await setup();
    try {
      const before = decoderStats.started;
      for (let k = 0; k < 10; k++) {
        expect(await at((100 + k) / 30, 'a')).toBe(100 + k);
        expect(await at((300 + k) / 30, 'b')).toBe(300 + k);
      }
      expect(decoderStats.started - before).toBe(2);
    } finally {
      server.dispose();
      store.close();
    }
  });
});
