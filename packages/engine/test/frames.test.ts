import { describe, expect, it } from 'vitest';
import { FrameServer, ProjectStore } from '../src/index.ts';
import { rotatedVfrVideo, tempDir } from './fixtures.ts';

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
