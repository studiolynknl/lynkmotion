import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { rgbaToI420 } from '../src/yuv.ts';

/** An RGBA test image with gradients, saturated colours and hard edges. */
function testImage(w: number, h: number) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const band = Math.floor((y / h) * 4);
      px[i] = band === 0 ? (x * 255) / w : band === 1 ? 255 : band === 2 ? ((x * 7) % 2) * 255 : (x * 13) % 256;
      px[i + 1] = band === 0 ? (y * 255) / h : band === 1 ? (x * 255) / w : band === 2 ? 30 : (y * 29) % 256;
      px[i + 2] = band === 0 ? 128 : band === 1 ? 0 : band === 2 ? 220 : ((x + y) * 5) % 256;
      px[i + 3] = 255;
    }
  }
  return px;
}

describe('rgbaToI420', () => {
  it('matches FFmpeg bt709 limited-range conversion within 2 levels', () => {
    const w = 64;
    const h = 48;
    const rgba = testImage(w, h);
    const ours = rgbaToI420(rgba, w, h);
    const ref = execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0',
      '-vf', 'scale=out_color_matrix=bt709:out_range=tv:flags=area+accurate_rnd+full_chroma_inp,format=yuv420p', '-f', 'rawvideo', 'pipe:1',
    ], { input: Buffer.from(rgba.buffer) });
    expect(ours.length).toBe(w * h * 1.5);
    expect(ref.length).toBe(ours.length);
    let maxY = 0;
    for (let i = 0; i < w * h; i++) maxY = Math.max(maxY, Math.abs(ours[i] - ref[i]));
    let maxC = 0;
    for (let i = w * h; i < ours.length; i++) maxC = Math.max(maxC, Math.abs(ours[i] - ref[i]));
    expect(maxY).toBeLessThanOrEqual(2);
    expect(maxC).toBeLessThanOrEqual(3);
  });

  it('maps white and black to video levels', () => {
    const px = new Uint8ClampedArray([255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
    const yuv = rgbaToI420(px, 2, 2);
    expect([...yuv.subarray(0, 4)]).toEqual([235, 235, 16, 16]);
    expect([yuv[4], yuv[5]]).toEqual([128, 128]);
  });
});

describe('i420ToRgba', () => {
  it('matches FFmpeg full-range bt709 → RGB within 3 levels', async () => {
    const { i420ToRgba } = await import('../src/yuv.ts');
    const w = 64;
    const h = 48;
    const rgba = testImage(w, h);
    // Engine side: FFmpeg delivers full-range bt709 I420 (what the frame server sends).
    const i420 = execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0',
      '-vf', 'scale=out_color_matrix=bt709:out_range=pc:flags=area+accurate_rnd+full_chroma_inp,format=yuv420p', '-f', 'rawvideo', 'pipe:1',
    ], { input: Buffer.from(rgba.buffer) });
    const ref = execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-color_range', 'pc', '-s', `${w}x${h}`, '-i', 'pipe:0',
      '-vf', 'scale=in_color_matrix=bt709:in_range=pc:flags=neighbor+accurate_rnd,format=rgba', '-f', 'rawvideo', 'pipe:1',
    ], { input: i420 });
    const ours = i420ToRgba(new Uint8Array(i420), w, h);
    expect(ours.length).toBe(ref.length);
    let max = 0;
    for (let i = 0; i < ours.length; i++) max = Math.max(max, Math.abs(ours[i] - ref[i]));
    expect(max).toBeLessThanOrEqual(3);
    expect(ours[3]).toBe(255);
  });
});
