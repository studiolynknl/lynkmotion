import { describe, expect, it } from 'vitest';
import { copyBlur, edgePad, footageFilter, parsePx } from '../src/lib/backdrop.ts';

describe('backdrop blur in the copy', () => {
  it('converts the token from CSS px of the frame to pixels of the copy, as object-fit: cover scales it', () => {
    // 1600x1000 window: the frame is 124% of it, 1984x1240; a 64x114 copy covers it at 31 CSS px per copy pixel
    expect(copyBlur(80, { width: 1984, height: 1240 }, { width: 64, height: 114 })).toBeCloseTo(80 / 31, 6);
    // a landscape copy in a tall frame: cover follows the height
    expect(copyBlur(80, { width: 500, height: 1000 }, { width: 64, height: 36 })).toBeCloseTo(80 / (1000 / 36), 6);
    // half the token, half the blur
    expect(copyBlur(40, { width: 1984, height: 1240 }, { width: 64, height: 114 })).toBeCloseTo(40 / 31, 6);
  });

  it('pads the copy by more than three blur radii, so the blurred edges stay opaque', () => {
    expect(edgePad(2.58)).toBeGreaterThan(3 * 2.58);
    expect(Number.isInteger(edgePad(2.58))).toBe(true);
    expect(edgePad(0)).toBeGreaterThanOrEqual(1);
  });

  it('blurs and desaturates like the CSS filter it replaces', () => {
    expect(footageFilter(2.5806451)).toBe('blur(2.581px) saturate(0.75)');
  });

  it('reads a px token and refuses anything else', () => {
    expect(parsePx('80px')).toBe(80);
    expect(parsePx(' 28.5px ')).toBe(28.5);
    expect(parsePx('')).toBeNull();
    expect(parsePx('2em')).toBeNull();
    expect(parsePx('-4px')).toBeNull();
  });
});
