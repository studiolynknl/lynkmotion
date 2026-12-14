import type { RawTranscript, RawWord } from './types.ts';

function ts(s: string): number {
  const m = /(?:(\d+):)?(\d+):(\d+)[.,](\d+)/.exec(s.trim());
  if (!m) throw new Error(`Bad subtitle timestamp "${s}"`);
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(`0.${m[4]}`);
}

/** Split a cue's text into words, spreading time by character length. */
function cueWords(text: string, start: number, end: number): RawWord[] {
  const tokens = text.replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').split(/\s+/).filter(Boolean);
  const total = tokens.reduce((s, t) => s + t.length + 1, 0) || 1;
  const out: RawWord[] = [];
  let t = start;
  for (const tok of tokens) {
    const d = ((tok.length + 1) / total) * (end - start);
    out.push({ text: tok, start: +t.toFixed(3), end: +(t + d * 0.92).toFixed(3) });
    t += d;
  }
  return out;
}

/** Parse SRT or WebVTT into words (cue times spread over words). */
export function parseSubtitles(src: string): RawTranscript {
  const words: RawWord[] = [];
  const blocks = src.replace(/\r/g, '').split(/\n\n+/);
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i].split('-->');
    const text = lines.slice(i + 1).join(' ');
    words.push(...cueWords(text, ts(a), ts(z.trim().split(/\s+/)[0])));
  }
  return { words };
}

/** Accept our transcript JSON, whisper.cpp JSON, or {words:[{text|word,start,end}]}. */
export function parseTranscriptJson(json: unknown): RawTranscript {
  const j = json as Record<string, unknown>;
  if (Array.isArray(j.transcription)) {
    return {
      words: (j.transcription as { offsets: { from: number; to: number }; text: string }[]).map((s) => ({ text: s.text.trim(), start: s.offsets.from / 1000, end: s.offsets.to / 1000 })).filter((w) => w.text),
    };
  }
  if (Array.isArray(j.words)) {
    return {
      language: typeof j.language === 'string' ? j.language : undefined,
      words: (j.words as Record<string, unknown>[]).map((w) => ({ text: String(w.text ?? w.word ?? w.punctuated_word ?? '').trim(), start: Number(w.start), end: Number(w.end), speaker: w.speaker === undefined ? undefined : String(w.speaker) })).filter((w) => w.text),
    };
  }
  throw new Error('Unrecognised transcript JSON: expected { words: [...] } or whisper.cpp output.');
}
