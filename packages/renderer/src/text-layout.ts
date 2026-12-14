import { fontString, type ResolvedTextStyle } from './style.ts';

export interface Measurer {
  measure(text: string, font: string, letterSpacing: number): number;
}

export interface LaidWord {
  text: string;
  index: number;
  line: number;
  /** Left of the word, relative to the block's left edge. */
  x: number;
  /** Centre of the line, relative to the block top. */
  y: number;
  width: number;
}

export interface LaidLine { x: number; y: number; width: number; height: number; words: number[] }

export interface TextLayout {
  words: LaidWord[];
  lines: LaidLine[];
  width: number;
  height: number;
  lineHeightPx: number;
  font: string;
  spaceWidth: number;
}

/** Greedy word wrap. Pure given a measurer, so it is identical in preview and export. */
export function layoutText(text: string, style: ResolvedTextStyle, m: Measurer): TextLayout {
  const font = fontString(style);
  const src = style.uppercase ? text.toUpperCase() : text;
  // The outline is drawn centred on the glyph edge at 2× its width (see Compositor.drawWord), so it reaches
  // `stroke.width` past each word. Add both neighbours' reach so outlined words keep a visible gap.
  const spaceWidth = m.measure(' ', font, style.letterSpacing) + 2 * Math.max(0, style.stroke?.width ?? 0);
  const lineHeightPx = style.fontSize * style.lineHeight;
  const rows: { text: string; width: number }[][] = [];
  for (const para of src.split('\n')) {
    const tokens = para.split(/\s+/).filter(Boolean);
    let row: { text: string; width: number }[] = [];
    let rowWidth = 0;
    for (const tok of tokens) {
      const w = m.measure(tok, font, style.letterSpacing);
      const next = row.length ? rowWidth + spaceWidth + w : w;
      if (row.length && next > style.maxWidth) {
        rows.push(row);
        row = [{ text: tok, width: w }];
        rowWidth = w;
      } else {
        row.push({ text: tok, width: w });
        rowWidth = next;
      }
    }
    rows.push(row);
  }
  const lineWidths = rows.map((r) => r.reduce((s, w, i) => s + w.width + (i ? spaceWidth : 0), 0));
  const width = Math.max(0, ...lineWidths);
  const words: LaidWord[] = [];
  const lines: LaidLine[] = [];
  rows.forEach((r, li) => {
    const lw = lineWidths[li];
    const x0 = style.align === 'left' ? 0 : style.align === 'right' ? width - lw : (width - lw) / 2;
    const y = li * lineHeightPx + lineHeightPx / 2;
    let x = x0;
    const idx: number[] = [];
    for (const w of r) {
      idx.push(words.length);
      words.push({ text: w.text, index: words.length, line: li, x, y, width: w.width });
      x += w.width + spaceWidth;
    }
    lines.push({ x: x0, y, width: lw, height: lineHeightPx, words: idx });
  });
  return { words, lines, width, height: rows.length * lineHeightPx, lineHeightPx, font, spaceWidth };
}
