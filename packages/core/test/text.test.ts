import { describe, expect, it } from 'vitest';
import {
  applyOps, buildCaptionPages, generateContext, OP_NAMES, ANIMATION_PRESET_NAMES, CAPTION_STYLE_PRESETS,
  projectJsonSchema, referenceMarkdown, timelineSilences, timelineWords,
} from '../src/index.ts';
import { fixtureAnalysis, fixtureProject, fixtureTranscript } from './fixtures.ts';

describe('timelineWords', () => {
  it('drops words outside clip source ranges and maps through cuts', () => {
    const words = timelineWords(fixtureProject(), { m_v: fixtureTranscript() });
    expect(words.map((w) => w.id).slice(0, 2)).toEqual(['w_0', 'w_1']);
    expect(words.some((w) => w.id === 'w_10')).toBe(false); // src 5.0 is outside both clips
    const w20 = words.find((w) => w.id === 'w_20')!;
    expect(w20.start).toBeCloseTo(5);
    expect(w20.clipId).toBe('c_b');
  });

  it('halves times for speed 2', () => {
    const r = applyOps(fixtureProject(), [{ op: 'clip.update', id: 'c_b', set: { speed: 2, duration: 2.5 } }]);
    if (!r.ok) throw new Error(r.error.message);
    const w22 = timelineWords(r.project, { m_v: fixtureTranscript() }).find((w) => w.id === 'w_22')!;
    expect(w22.start).toBeCloseTo(5 + 0.5);
  });

  it('maps both halves of a split clip', () => {
    const r = applyOps(fixtureProject(), [{ op: 'clip.split', id: 'c_a', at: 2 }]);
    if (!r.ok) throw new Error(r.error.message);
    const ws = timelineWords(r.project, { m_v: fixtureTranscript() });
    expect(new Set(ws.filter((w) => w.start < 5).map((w) => w.clipId)).size).toBe(2);
  });
});

describe('buildCaptionPages', () => {
  const w = (text: string, start: number) => ({ text, start, end: start + 0.3 });
  it('breaks on word budget, pauses and punctuation', () => {
    const pages = buildCaptionPages([w('one', 0), w('two', 0.35), w('three', 0.7), w('four.', 1.05), w('five', 1.4), w('six', 3)], { maxWordsPerPage: 3 });
    expect(pages.map((p) => p.page)).toEqual([0, 0, 0, 1, 2, 3]);
  });
});

describe('timelineSilences', () => {
  it('maps analysis silences onto the timeline', () => {
    const s = timelineSilences(fixtureProject(), { m_v: fixtureAnalysis() }, 0.5);
    expect(s).toEqual([{ start: 2, end: 3 }, { start: 8, end: 9 }]);
  });
});

describe('generateContext', () => {
  it('is compact and names ids, times, sentences, presets', () => {
    const ctx = generateContext(fixtureProject(), { transcripts: { m_v: fixtureTranscript() }, analysis: { m_v: fixtureAnalysis() } });
    expect(ctx).toContain('c_a');
    expect(ctx).toContain('m_v');
    expect(ctx).toContain('word0');
    expect(ctx).toMatch(/w_0…w_7/);
    expect(ctx).toContain('Silences');
    expect(ctx).toContain('popIn');
    expect(ctx.length).toBeLessThan(6000);
  });

  it('lists every word with ids when asked', () => {
    const ctx = generateContext(fixtureProject(), { transcripts: { m_v: fixtureTranscript() } }, { words: true });
    expect(ctx).toContain('w_3 ');
  });
});

describe('reference', () => {
  it('documents every op, clip type and preset', () => {
    const md = referenceMarkdown();
    for (const op of OP_NAMES) expect(md).toContain(`\`${op}\``);
    for (const t of ['video', 'audio', 'image', 'text', 'captions', 'shape', 'three']) expect(md).toContain(`\`${t}\``);
    for (const p of ANIMATION_PRESET_NAMES) expect(md).toContain(p);
    for (const p of Object.keys(CAPTION_STYLE_PRESETS)) expect(md).toContain(p);
    expect(md).toContain('CLIP_OVERLAP');
  });

  it('exports a JSON schema for project.json', () => {
    const s = projectJsonSchema() as any;
    expect(s.type).toBe('object');
    expect(s.properties.tracks).toBeTruthy();
  });
});
