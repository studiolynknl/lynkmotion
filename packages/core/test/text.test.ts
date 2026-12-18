import { describe, expect, it } from 'vitest';
import {
  applyOps, buildCaptionPages, generateContext, OP_NAMES, ANIMATION_PRESET_NAMES, CAPTION_STYLE_PRESETS,
  projectJsonSchema, referenceMarkdown, timelineSilences, timelineWords,
} from '../src/index.ts';
import { toClock } from '../src/time.ts';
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
    const s = timelineSilences(fixtureProject(), { analysis: { m_v: fixtureAnalysis() }, transcripts: {} }, 0.5);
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

  it('lists only the spoken text and silences between from and to', () => {
    const data = { transcripts: { m_v: fixtureTranscript() }, analysis: { m_v: fixtureAnalysis() } };
    const all = generateContext(fixtureProject(), data);
    expect(all).toContain('2.00–3.00, 8.00–9.00');
    // c_b plays source 10–15 at 5–10 on the timeline: its words are w_20 to w_29
    const part = generateContext(fixtureProject(), data, { from: 5, to: 10 });
    expect(part).toContain('(w_20…w_23)');
    expect(part).not.toContain('(w_0…');
    expect(part).toContain('8.00–9.00');
    expect(part).not.toContain('2.00–3.00');
    expect(part).toContain('from 5.00 to 10.00');
    // the clips stay whole: their ids are needed for any edit
    expect(part).toContain('- c_a video');
    const words = generateContext(fixtureProject(), data, { words: true, from: 0, to: 1 });
    expect(words).toContain('w_0 0.00 word0');
    expect(words).not.toContain('w_2 ');
  });

  it('a project without spoken text over maxChars comes back whole, without a note about sentences left out', () => {
    const all = generateContext(fixtureProject(), {}, { catalogue: false });
    const short = generateContext(fixtureProject(), {}, { catalogue: false, maxChars: 10 });
    expect(short).toBe(all);
    expect(short).not.toContain('left out');
  });

  it('stops the spoken text at maxChars and says where the rest starts and how to ask for it', () => {
    const data = { transcripts: { m_v: fixtureTranscript() } };
    const all = generateContext(fixtureProject(), data, { catalogue: false });
    // unchanged when it fits
    expect(generateContext(fixtureProject(), data, { catalogue: false, maxChars: all.length })).toBe(all);
    // one character too many: the last sentences make way for the note
    const maxChars = all.length - 1;
    const short = generateContext(fixtureProject(), data, { catalogue: false, maxChars });
    expect(short.length).toBeLessThanOrEqual(maxChars);
    expect(short).toContain('(w_0…w_7)');
    const note = /\(… (\d+) more sentences from (\d+:\d\d) \((\d+\.\d\d) s\) left out: ask with a range, from: (\d+\.\d\d)\.\)/.exec(short);
    expect(note).not.toBeNull();
    const [, n, clock, at, again] = note!;
    expect(at).toBe(again);
    expect(toClock(Number(at))).toBe(clock);
    // the sentences left out are exactly those the range asks for
    const rest = generateContext(fixtureProject(), data, { catalogue: false, from: Number(at) });
    const restLines = rest.split('\n').filter((l) => /^\[\d/.test(l));
    expect(restLines).toHaveLength(Number(n));
    for (const l of restLines) expect(all).toContain(l);
    for (const l of restLines) expect(short).not.toContain(l);
    const words = generateContext(fixtureProject(), data, { catalogue: false, words: true, maxChars: all.length });
    expect(words.length).toBeLessThanOrEqual(all.length);
    expect(words).toMatch(/\(… \d+ more words from \d+:\d\d \(\d+\.\d\d s\) left out: ask with a range, from: \d+\.\d\d\.\)/);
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
