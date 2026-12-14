import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LYNK_MARK_PATH } from '../src/components/brand/LynkMark.tsx';
import { ICONS } from '../src/components/Icon.tsx';
import { resolveReducedMotion } from '../src/lib/motion.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (p: string) => readFileSync(`${root}design/lynk-motion/${p}`, 'utf8');
const pathData = (svg: string) => [...svg.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]);

describe('brand', () => {
  it('LynkMark path equals the design system mark', () => {
    const [d] = pathData(read('logos/lynk-mark-lime.svg'));
    expect(LYNK_MARK_PATH).toBe(d);
  });

  it('every design system icon is available', () => {
    const files = readdirSync(`${root}design/lynk-motion/icons`).filter((f) => f.endsWith('.svg'));
    expect(files.length).toBeGreaterThanOrEqual(36);
    for (const f of files) {
      const name = f.replace(/\.svg$/, '');
      expect(ICONS[name], name).toBeDefined();
      expect(pathData(ICONS[name]!.markup), name).toEqual(pathData(read(`icons/${f}`)));
      expect(ICONS[name]!.viewBox).toBe('0 0 24 24');
    }
  });

  it('keeps legacy names working', () => {
    for (const n of ['start', 'end', 'stepBack', 'stepFwd', 'ripple', 'zoomIn', 'zoomOut', 'eyeOff', 'unlock', 'agent', 'film']) {
      expect(ICONS[n], n).toBeDefined();
    }
  });
});

describe('resolveReducedMotion', () => {
  it('follows the system by default', () => {
    expect(resolveReducedMotion('system', true)).toBe(true);
    expect(resolveReducedMotion('system', false)).toBe(false);
  });
  it('on forces reduced motion, off forces motion', () => {
    expect(resolveReducedMotion('on', false)).toBe(true);
    expect(resolveReducedMotion('off', true)).toBe(false);
  });
});
