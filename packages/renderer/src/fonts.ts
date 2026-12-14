import { resolveTextStyle } from './style.ts';
import type { Project } from '@lynkmotion/core';

export interface FontSpec { family: string; weight: number; italic: boolean }

/** Every font face a project's text and captions use. */
export function projectFonts(project: Project): FontSpec[] {
  const seen = new Map<string, FontSpec>();
  for (const t of project.tracks) {
    for (const c of t.clips) {
      if (c.type !== 'text' && c.type !== 'captions') continue;
      const s = resolveTextStyle(c.style as Record<string, unknown>, project, c.type === 'text' ? 'text' : 'captions');
      const spec = { family: s.fontFamily, weight: s.fontWeight, italic: s.italic };
      seen.set(`${spec.family}|${spec.weight}|${spec.italic}`, spec);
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
    projectFonts(project).map((s) => document.fonts.load(`${s.italic ? 'italic ' : ''}${s.weight} 64px "${s.family}"`).catch(() => [])),
  );
  await document.fonts.ready;
}
