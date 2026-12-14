import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '@lynkmotion/core';
import { layoutText, type Measurer } from '../src/text-layout.ts';
import { resolveTextStyle } from '../src/style.ts';
import { applyChromaKey } from '../src/chroma.ts';

const project = ProjectSchema.parse({ format: 'lynkmotion.project', version: 1, id: 'p', settings: { width: 1000, height: 1000, fps: 30 } });
const mono: Measurer = { measure: (text, _font, spacing) => text.length * 10 + text.length * spacing };

describe('resolveTextStyle', () => {
  it('layers defaults < preset < explicit fields', () => {
    const s = resolveTextStyle({ preset: 'bold-title', color: '#ff0000' }, project, 'text');
    expect(s.fontFamily).toBe('Montserrat');
    expect(s.fontWeight).toBe(900);
    expect(s.color).toBe('#ff0000');
    expect(s.maxWidth).toBe(880);
  });
  it('uses caption defaults for captions', () => {
    const s = resolveTextStyle({}, project, 'captions');
    expect(s.mode).toBeTruthy();
    expect(s.activeColor).toBeTruthy();
  });
});

describe('layoutText', () => {
  const style = { ...resolveTextStyle({ fontSize: 20, lineHeight: 1 }, project, 'text'), maxWidth: 100 };
  it('wraps greedily and centres lines', () => {
    const l = layoutText('aaaa bbbb cccc', style, mono);
    expect(l.lines.length).toBe(2); // "aaaa bbbb" = 90px, + " cccc" > 100
    expect(l.width).toBe(90);
    expect(l.words[2].line).toBe(1);
    expect(l.words[2].x).toBe((90 - 40) / 2);
    expect(l.height).toBe(40);
  });
  it('respects explicit newlines and uppercase', () => {
    const l = layoutText('hi\nyou', { ...style, uppercase: true }, mono);
    expect(l.lines.length).toBe(2);
    expect(l.words[1].text).toBe('YOU');
  });
});

describe('applyChromaKey', () => {
  it('makes key-coloured pixels transparent and keeps others', () => {
    const data = new Uint8ClampedArray([0, 255, 0, 255, 200, 50, 60, 255]);
    applyChromaKey({ data, width: 2, height: 1 }, { color: '#00ff00', similarity: 0.35, smoothness: 0.08, spill: 0.15 });
    expect(data[3]).toBe(0);
    expect(data[7]).toBe(255);
  });
});
