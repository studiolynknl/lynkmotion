import type { CaptionWord } from './types.ts';

export interface CaptionPageOptions {
  maxWordsPerPage?: number;
  maxCharsPerPage?: number;
  maxGap?: number;
}

/**
 * Assign page numbers to words. A new page starts when the word budget or
 * character budget is reached, after sentence punctuation, or after a pause.
 */
export function buildCaptionPages(
  words: { text: string; start: number; end: number; sourceWordId?: string }[],
  opts: CaptionPageOptions = {},
): CaptionWord[] {
  const maxWords = opts.maxWordsPerPage ?? 4;
  const maxChars = opts.maxCharsPerPage ?? Math.max(16, maxWords * 9);
  const maxGap = opts.maxGap ?? 0.6;
  const out: CaptionWord[] = [];
  let page = 0;
  let count = 0;
  let chars = 0;
  let prevEnd = -Infinity;
  let prevText = '';
  for (const w of words) {
    const text = w.text.trim();
    if (!text) continue;
    const breakHere =
      count > 0 &&
      (count >= maxWords || chars + text.length + 1 > maxChars || w.start - prevEnd > maxGap || /[.!?…,;:]["')\]]*$/.test(prevText));
    if (breakHere) {
      page++;
      count = 0;
      chars = 0;
    }
    out.push({ text, start: w.start, end: Math.max(w.end, w.start), page, ...(w.sourceWordId ? { sourceWordId: w.sourceWordId } : {}) });
    count++;
    chars += text.length + 1;
    prevEnd = w.end;
    prevText = text;
  }
  return out;
}
