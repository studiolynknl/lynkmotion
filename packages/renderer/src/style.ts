import { CAPTION_STYLE_PRESETS, TEXT_STYLE_PRESETS, type Project } from '@lynkmotion/core';

export interface ResolvedTextStyle {
  fontFamily: string;
  fontWeight: number;
  fontSize: number;
  color: string;
  align: 'left' | 'center' | 'right';
  lineHeight: number;
  letterSpacing: number;
  uppercase: boolean;
  italic: boolean;
  maxWidth: number;
  stroke?: { color: string; width: number };
  shadow?: { color: string; blur: number; x: number; y: number };
  background?: { color: string; padding: number; radius: number; mode: 'box' | 'lines' };
  mode: 'subtitle' | 'karaoke' | 'wordPop' | 'highlight' | 'oneWord';
  activeColor: string;
  activeBackground?: string;
  maxWordsPerPage: number;
}

const BASE = {
  fontFamily: 'Inter', fontWeight: 700, fontSize: 64, color: '#ffffff', align: 'center', lineHeight: 1.15,
  letterSpacing: 0, uppercase: false, italic: false, mode: 'subtitle', activeColor: '#ffffff', maxWordsPerPage: 4,
};

function defined(o: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** Merge built-in defaults, the named preset and the explicit style fields. */
export function resolveTextStyle(style: Record<string, unknown>, project: Project, kind: 'text' | 'captions'): ResolvedTextStyle {
  const presetName = typeof style.preset === 'string' ? style.preset : undefined;
  const preset =
    (presetName && (kind === 'captions' ? CAPTION_STYLE_PRESETS[presetName] ?? TEXT_STYLE_PRESETS[presetName] : TEXT_STYLE_PRESETS[presetName] ?? CAPTION_STYLE_PRESETS[presetName])) ||
    (kind === 'captions' ? CAPTION_STYLE_PRESETS['bold-pop'] : undefined);
  const merged = { ...BASE, ...(preset?.style ?? {}), ...defined(style) } as Record<string, unknown>;
  delete merged.preset;
  if (merged.maxWidth === undefined) merged.maxWidth = Math.round(project.settings.width * 0.88);
  return merged as unknown as ResolvedTextStyle;
}

export function fontString(s: Pick<ResolvedTextStyle, 'italic' | 'fontWeight' | 'fontSize' | 'fontFamily'>, size = s.fontSize): string {
  return `${s.italic ? 'italic ' : ''}${s.fontWeight} ${size}px "${s.fontFamily}"`;
}
