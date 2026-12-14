/**
 * RGBA → planar YUV 4:2:0 (I420), BT.709 limited range — the exact format of
 * the final H.264 export. Converting in the render page cuts each frame from
 * 4 to 1.5 bytes per pixel, which is what makes frame transport fast.
 * Chroma is the average of each 2×2 block. Width and height must be even.
 */
export function rgbaToI420(src: Uint8ClampedArray | Uint8Array, width: number, height: number, out?: Uint8Array): Uint8Array {
  const size = width * height;
  const dst = out ?? new Uint8Array(size * 1.5);
  const cw = width >> 1;
  const uOff = size;
  const vOff = size + (size >> 2);
  // BT.709: Kr = 0.2126, Kb = 0.0722; limited range Y 16–235, C 16–240 (scaled by 1/255).
  const yr = (0.2126 * 219) / 255, yg = (0.7152 * 219) / 255, yb = (0.0722 * 219) / 255;
  const ur = (-0.2126 / 1.8556) * (224 / 255), ug = (-0.7152 / 1.8556) * (224 / 255), ub = (0.5 * 224) / 255;
  const vr = (0.5 * 224) / 255, vg = (-0.7152 / 1.5748) * (224 / 255), vb = (-0.0722 / 1.5748) * (224 / 255);
  for (let y = 0; y < height; y += 2) {
    const row0 = y * width;
    const row1 = row0 + width;
    const crow = (y >> 1) * cw;
    for (let x = 0; x < width; x += 2) {
      const a = (row0 + x) << 2, b = a + 4, c = (row1 + x) << 2, d = c + 4;
      const r0 = src[a], g0 = src[a + 1], b0 = src[a + 2];
      const r1 = src[b], g1 = src[b + 1], b1 = src[b + 2];
      const r2 = src[c], g2 = src[c + 1], b2 = src[c + 2];
      const r3 = src[d], g3 = src[d + 1], b3 = src[d + 2];
      dst[row0 + x] = 16.5 + yr * r0 + yg * g0 + yb * b0;
      dst[row0 + x + 1] = 16.5 + yr * r1 + yg * g1 + yb * b1;
      dst[row1 + x] = 16.5 + yr * r2 + yg * g2 + yb * b2;
      dst[row1 + x + 1] = 16.5 + yr * r3 + yg * g3 + yb * b3;
      const rs = r0 + r1 + r2 + r3, gs = g0 + g1 + g2 + g3, bs = b0 + b1 + b2 + b3;
      const ci = crow + (x >> 1);
      dst[uOff + ci] = 128.5 + (ur * rs + ug * gs + ub * bs) / 4;
      dst[vOff + ci] = 128.5 + (vr * rs + vg * gs + vb * bs) / 4;
    }
  }
  return dst;
}

/**
 * Planar I420, BT.709 full range → RGBA (opaque). Used for video frames from
 * the engine's frame server; each 2×2 block shares its chroma sample.
 */
export function i420ToRgba(src: Uint8Array, width: number, height: number, out?: Uint8ClampedArray): Uint8ClampedArray {
  const size = width * height;
  const dst = out ?? new Uint8ClampedArray(size * 4);
  const cw = width >> 1;
  const uOff = size;
  const vOff = size + (size >> 2);
  const rv = 1.5748, gu = -0.1873, gv = -0.4681, bu = 1.8556;
  for (let y = 0; y < height; y++) {
    const crow = (y >> 1) * cw;
    let o = y * width * 4;
    let yi = y * width;
    for (let x = 0; x < width; x += 2) {
      const ci = crow + (x >> 1);
      const u = src[uOff + ci] - 128;
      const v = src[vOff + ci] - 128;
      const dr = rv * v, dg = gu * u + gv * v, db = bu * u; // Uint8ClampedArray rounds on store
      let l = src[yi++];
      dst[o] = l + dr; dst[o + 1] = l + dg; dst[o + 2] = l + db; dst[o + 3] = 255;
      l = src[yi++];
      dst[o + 4] = l + dr; dst[o + 5] = l + dg; dst[o + 6] = l + db; dst[o + 7] = 255;
      o += 8;
    }
  }
  return dst;
}
