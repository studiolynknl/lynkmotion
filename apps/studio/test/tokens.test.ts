import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const tokens = JSON.parse(readFileSync(`${root}design/lynk-motion/tokens.json`, 'utf8'));

function readCss(): string {
  return readFileSync(`${root}apps/studio/src/theme/tokens.css`, 'utf8');
}

const FAMILIES = ['color', 'spacing', 'radius', 'shadow', 'size', 'blur', 'duration', 'easing'] as const;

function tokenMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const family of FAMILIES) {
    for (const t of tokens[family].tokens as { name: string; value: string }[]) map.set(t.name, t.value);
  }
  return map;
}

function luminance(hex: string): number {
  const n = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(n.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe('design tokens', () => {
  it('declares every token from tokens.json', () => {
    const css = readCss();
    const names = [...tokenMap().keys()];
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(css, `--${name}`).toContain(`--${name}:`);
    expect(css).toContain('--font-sans:');
    expect(css).toContain('--font-display:');
    for (const group of tokens.type.groups) {
      for (const style of group.styles) expect(css, style.name).toContain(`.t-${style.name} {`);
    }
  });

  it('has no monospaced family', () => {
    expect(readCss()).not.toMatch(/mono/i);
  });

  it('keeps the text pairs at AA', () => {
    const t = tokenMap();
    const v = (name: string) => t.get(name) as string;
    expect(contrast(v('text'), v('bg-000'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('text-dim'), v('bg-300'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('text-dim-glass'), '#353739')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('accent-ink'), v('accent'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('line-strong'), v('bg-100'))).toBeGreaterThanOrEqual(3);
  });
});
