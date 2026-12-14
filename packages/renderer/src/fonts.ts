import { resolveTextStyle } from './style.ts';
import type { Project } from '@lynkmotion/core';

export interface FontSpec { family: string; weight: number; italic: boolean; sample: string }

/** Every font face a project's text and captions use. */
export function projectFonts(project: Project): FontSpec[] {
  const seen = new Map<string, FontSpec>();
  for (const t of project.tracks) {
    for (const c of t.clips) {
      if (c.type !== 'text' && c.type !== 'captions') continue;
      const s = resolveTextStyle(c.style as Record<string, unknown>, project, c.type === 'text' ? 'text' : 'captions');
      const key = `${s.fontFamily}|${s.fontWeight}|${s.italic}`;
      const text = c.type === 'text' ? c.text : c.words.map((w) => w.text).join(' ');
      const sample = s.uppercase ? text.toUpperCase() : text;
      const prev = seen.get(key);
      if (prev) prev.sample += sample;
      else seen.set(key, { family: s.fontFamily, weight: s.fontWeight, italic: s.italic, sample });
    }
  }
  return [...seen.values()];
}

/** Register custom project fonts (fonts/ folder) and wait until every used face is loaded. */
export async function ensureFonts(project: Project, customFonts: { family: string; url: string }[] = []): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return;
  for (const f of customFonts) {
    const already = [...document.fonts].some((ff) => ff.family.replace(/"/g, '') === f.family);
    if (already) continue;
    try {
      const face = new FontFace(f.family, `url(${JSON.stringify(f.url)})`);
      document.fonts.add(await face.load());
    } catch (e) {
      console.warn(`[lynk] font ${f.family} failed to load`, e);
    }
  }
  await Promise.all(
    projectFonts(project).map((s) => {
      // pass the real characters so every unicode-range subset the text needs is loaded
      const chars = [...new Set(s.sample)].join('') || 'A';
      return document.fonts.load(`${s.italic ? 'italic ' : ''}${s.weight} 64px "${s.family}"`, chars).catch(() => []);
    }),
  );
  await document.fonts.ready;
}
