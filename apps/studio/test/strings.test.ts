import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_SCENES, CAPTION_STYLE_PRESETS, TEMPLATES, TEXT_STYLE_PRESETS } from '@lynkmotion/core';
import { en, nl, getLang, setLang, t } from '../src/strings/index.ts';

const EM_DASH = String.fromCharCode(0x2014);
const SAMPLES: unknown[][] = [[3, 6], ['Instagram Reels', '14:32'], [3], ['Instagram Reels'], ['14:32'], [3, 6, 'x']];

type Leaf = { path: string; kind: 'string' | 'function'; value: unknown };

function leaves(obj: unknown, prefix = ''): Leaf[] {
  const out: Leaf[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push({ path, kind: 'string', value: v });
    else if (typeof v === 'function') out.push({ path, kind: 'function', value: v });
    else if (v && typeof v === 'object') out.push(...leaves(v, path));
    else throw new Error(`unexpected value kind at ${path}`);
  }
  return out;
}

/** Every string a leaf can produce: itself, or the results of a function over sample args. */
function outputs(l: Leaf): string[] {
  if (l.kind === 'string') return [l.value as string];
  const res: string[] = [];
  for (const args of SAMPLES) {
    try {
      const r = (l.value as (...a: unknown[]) => unknown)(...args);
      if (typeof r === 'string') res.push(r);
    } catch { /* wrong arity for this sample */ }
  }
  return res;
}

const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
/** How code names the table: `s` from useStrings(), `t()`, or the desktop's `(lang === 'en' ? en : nl)`. */
const TABLE = String.raw`(?:\bs|\bt\(\)|useStrings\(\)|\(lang === 'en' \? en : nl\))`;

/**
 * The code that shows strings: the studio's and the desktop app's sources that import the tables (the
 * start screen uses `start`). Aliases are written out, so `const E = s.export; E.title` reads as
 * `s.export.title`, and `const { appName } = useStrings()` as `s.appName`.
 */
function codeThatShowsStrings(): string {
  const root = join(import.meta.dirname, '..', '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) { if (f !== 'strings') walk(p); } else if (/\.(tsx?|html)$/.test(f)) files.push(p);
    }
  };
  walk(join(root, 'studio', 'src'));
  walk(join(root, 'desktop', 'src'));
  let all = '';
  for (const file of files) {
    let text = readFileSync(file, 'utf8');
    // only code that reads the tables (`s` is the store elsewhere)
    if (!/from '[./]*(?:\.\.\/)*(?:[\w/]*\/)?strings\/(?:index|en|nl)\.ts'/.test(text) && !file.endsWith('.html')) continue;
    for (const m of [...text.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*lang === 'en' \? en : nl;/g)]) text = text.replace(new RegExp(`\\b${m[1]}\\.`, 'g'), 's.');
    for (const m of [...text.matchAll(new RegExp(String.raw`\b(?:const|let)\s+(\w+)\s*=\s*${TABLE}((?:\.\w+)+)\s*;`, 'g'))]) {
      text = text.replace(m[0], '').replace(new RegExp(`\\b${m[1]}(?=[.\\[])`, 'g'), `s${m[2]}`);
    }
    for (const m of [...text.matchAll(new RegExp(String.raw`\b(?:const|let)\s*\{([^}]+)\}\s*=\s*${TABLE}((?:\.\w+)*)\s*;`, 'g'))]) {
      for (const k of m[1].split(',').map((x) => x.trim().split(':')[0].trim())) text += `\ns${m[2]}.${k}\n`;
    }
    all += `${text}\n`;
  }
  return all;
}

describe('strings', () => {
  it('has no strings that no component uses', () => {
    const code = codeThatShowsStrings();
    const unused = leaves(en).map((l) => l.path).filter((path) => {
      const parts = path.split('.');
      // a top-level key is only read off the table itself: `x.undo` elsewhere is someone else's undo
      if (new RegExp(`${parts.length === 1 ? TABLE : ''}\\.${escape(path)}(?![\\w-])`).test(code)) return false;
      // a group handed on whole (`s.presets.text` to a helper) or indexed (`E.platforms[id]`) uses all of it
      for (let i = 1; i < parts.length; i++) {
        const group = parts.slice(0, i).join('.');
        if (new RegExp(`${i === 1 ? `${TABLE}\\.` : '\\.'}${escape(group)}(?![\\w.-])`).test(code)) return false;
      }
      return true;
    });
    expect(unused).toEqual([]);
  });

  it('nl has every key of en with the same value kind', () => {
    const a = leaves(en).map((l) => `${l.path}:${l.kind}`).sort();
    const b = leaves(nl).map((l) => `${l.path}:${l.kind}`).sort();
    expect(b).toEqual(a);
  });

  it('has no empty strings', () => {
    for (const table of [en, nl]) {
      for (const l of leaves(table)) {
        const outs = outputs(l);
        expect(outs.length, l.path).toBeGreaterThan(0);
        for (const o of outs) expect(o.trim(), l.path).not.toBe('');
      }
    }
  });

  it('has no em dash', () => {
    for (const table of [en, nl]) {
      for (const l of leaves(table)) for (const o of outputs(l)) expect(o.includes(EM_DASH), l.path).toBe(false);
    }
  });

  it('names and explains every text style, caption style, template and 3D scene the panels show, in both languages', () => {
    const keys = (o: object) => Object.keys(o).sort();
    for (const table of [en, nl]) {
      expect(keys(table.presets.text)).toEqual(keys(TEXT_STYLE_PRESETS));
      expect(keys(table.presets.captions)).toEqual(keys(CAPTION_STYLE_PRESETS));
      expect(keys(table.presets.scenes)).toEqual(keys(BUILTIN_SCENES));
      expect(keys(table.presets.templates)).toEqual(keys(TEMPLATES));
      for (const [id, info] of Object.entries(TEMPLATES)) {
        const t = (table.presets.templates as Record<string, { params: object }>)[id];
        expect(keys(t.params), id).toEqual(keys(info.params));
      }
    }
    // Dutch copy is its own, not the English core text
    const english = new Set([...Object.values(TEXT_STYLE_PRESETS), ...Object.values(CAPTION_STYLE_PRESETS), ...Object.values(BUILTIN_SCENES), ...Object.values(TEMPLATES)].map((p) => p.description));
    for (const group of [nl.presets.text, nl.presets.captions, nl.presets.scenes, nl.presets.templates]) {
      for (const [id, p] of Object.entries(group as Record<string, { hint: string }>)) expect(english.has(p.hint), id).toBe(false);
    }
  });

  it('the running export button\'s accessible name starts with its visible text (WCAG 2.5.3)', () => {
    for (const table of [en, nl]) expect(table.export.runningLabel(42).startsWith(table.export.running(42))).toBe(true);
  });

  it('defaults to Dutch and switches with setLang', () => {
    expect(getLang()).toBe('nl');
    expect(t().status.live('Claude')).toBe('Claude is bezig');
    try {
      setLang('en');
      expect(getLang()).toBe('en');
      expect(t().status.live('the AI')).toBe('The AI is working');
    } finally {
      setLang('nl');
    }
  });
});
