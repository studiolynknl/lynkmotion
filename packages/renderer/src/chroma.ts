export interface ChromaOptions { color: string; similarity: number; smoothness: number; spill: number }

export function parseHexColor(c: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})/i.exec(c.trim());
  if (!m) return [0, 255, 0];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const toUV = (r: number, g: number, b: number): [number, number] => [
  (-0.169 * r - 0.331 * g + 0.5 * b) / 255,
  (0.5 * r - 0.419 * g - 0.081 * b) / 255,
];

/** In-place chroma key on RGBA pixels (distance in the UV plane, like OBS/ffmpeg chromakey). */
export function applyChromaKey(img: { data: Uint8ClampedArray; width: number; height: number }, o: ChromaOptions) {
  const [kr, kg, kb] = parseHexColor(o.color);
  const [ku, kv] = toUV(kr, kg, kb);
  const d = img.data;
  const lo = o.similarity * 0.5;
  const hi = lo + Math.max(1e-4, o.smoothness * 0.5);
  const keyCh = kg >= kr && kg >= kb ? 1 : kb >= kr ? 2 : 0;
  for (let i = 0; i < d.length; i += 4) {
    const [u, v] = toUV(d[i], d[i + 1], d[i + 2]);
    const dist = Math.hypot(u - ku, v - kv);
    let a = dist <= lo ? 0 : dist >= hi ? 1 : (dist - lo) / (hi - lo);
    d[i + 3] = Math.round(d[i + 3] * a);
    if (o.spill > 0 && a > 0) {
      const others = (d[i + ((keyCh + 1) % 3)] + d[i + ((keyCh + 2) % 3)]) / 2;
      const excess = d[i + keyCh] - others;
      if (excess > 0) d[i + keyCh] -= excess * Math.min(1, o.spill * 2);
    }
  }
}
