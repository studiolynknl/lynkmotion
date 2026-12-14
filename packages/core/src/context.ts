import { ANIMATION_PRESETS, BUILTIN_SCENES, CAPTION_STYLE_PRESETS, FONT_FAMILIES, TEXT_STYLE_PRESETS } from './presets.ts';
import { clipEnd, projectDuration } from './project.ts';
import { TEMPLATES } from './ops/templates.ts';
import { toTimecode } from './time.ts';
import { groupSentences, timelineSilences, timelineWords } from './transcript.ts';
import type { Analysis, Clip, Project, Transcript } from './types.ts';

export interface ContextOptions {
  /** List every timeline word with id and time (for text-based edits). */
  words?: boolean;
  /** Include the catalogue of presets/templates (default true). */
  catalogue?: boolean;
}

const s2 = (n: number) => n.toFixed(2);

function ratio(w: number, h: number) {
  const g = (a: number, b: number): number => (b ? g(b, a % b) : a);
  const d = g(w, h);
  return `${w / d}:${h / d}`;
}

function clipDetails(c: Clip): string {
  const bits: string[] = [];
  const anims = 'animations' in c && c.animations.length ? c.animations.map((a) => a.preset).join(',') : '';
  const kf = 'keyframes' in c ? Object.keys(c.keyframes ?? {}).filter((k) => (c.keyframes as Record<string, unknown[]>)[k]?.length) : [];
  switch (c.type) {
    case 'video':
    case 'audio':
      if (c.speed !== 1) bits.push(`speed ${c.speed}`);
      if (c.volume !== 1) bits.push(`vol ${c.volume}`);
      if (c.muted) bits.push('muted');
      if (c.fadeIn || c.fadeOut) bits.push(`fade ${c.fadeIn}/${c.fadeOut}`);
      break;
    case 'text':
      bits.push(JSON.stringify(c.text.length > 60 ? c.text.slice(0, 57) + '…' : c.text));
      if (c.style.preset) bits.push(c.style.preset);
      break;
    case 'captions':
      bits.push(`${c.words.length} words, ${c.style.mode ?? 'subtitle'}${c.style.preset ? ` (${c.style.preset})` : ''}`);
      break;
    case 'shape':
      bits.push(`${c.shape} ${c.width}×${c.height}${c.fill ? ' ' + c.fill : ''}`);
      break;
    case 'three':
      bits.push(c.scene);
      break;
    case 'image':
      bits.push(`fit ${c.fit}`);
      break;
  }
  if ('transform' in c) {
    const t = c.transform;
    const moved = t.x !== undefined || t.y !== undefined || t.scale !== 1 || t.rotation !== 0;
    if (moved) bits.push(`@${t.x ?? 'c'},${t.y ?? 'c'}${t.scale !== 1 ? ` ×${t.scale}` : ''}${t.rotation ? ` ${t.rotation}°` : ''}`);
    if (c.opacity !== 1) bits.push(`opacity ${c.opacity}`);
    if (c.transitionIn) bits.push(`← ${c.transitionIn.type} ${c.transitionIn.duration}s`);
  }
  if (anims) bits.push(`anim: ${anims}`);
  if (kf.length) bits.push(`keys: ${kf.join(',')}`);
  return bits.join(' · ');
}

/**
 * A compact Markdown description of a project for LLMs: ids, times in
 * seconds (usable directly in ops), the spoken text on the timeline,
 * silences, and what presets exist.
 */
export function generateContext(
  project: Project,
  data: { transcripts?: Record<string, Transcript>; analysis?: Record<string, Analysis> } = {},
  opts: ContextOptions = {},
): string {
  const transcripts = data.transcripts ?? {};
  const analysis = data.analysis ?? {};
  const { width, height, fps } = project.settings;
  const dur = projectDuration(project);
  const L: string[] = [];
  L.push(`# ${project.name} — ${width}×${height} (${ratio(width, height)}) @ ${fps} fps · duration ${s2(dur)}s (${toTimecode(dur, fps)}) · revision ${project.revision}`);
  L.push('Times are seconds on the timeline. Track 0 is the bottom layer.');

  L.push('', '## Media');
  if (!project.media.length) L.push('(none — import with `lynk import`)');
  for (const m of project.media) {
    const p = m.probe;
    const parts = [`${m.id} ${m.kind} "${m.name}"`];
    if (p.duration) parts.push(`${s2(p.duration)}s`);
    if (p.width) parts.push(`${p.width}×${p.height}`);
    if (p.fps) parts.push(`${+p.fps.toFixed(2)}fps`);
    if (m.kind === 'video') parts.push(p.hasAudio ? 'with audio' : 'no audio');
    const tr = transcripts[m.id];
    if (tr) parts.push(`transcript: ${tr.words.length} words${tr.language ? ` (${tr.language})` : ''}`);
    else if (p.hasAudio) parts.push('no transcript');
    const a = analysis[m.id];
    if (a) parts.push(`${a.silences.length} silences${a.loudness ? `, ${a.loudness.integrated.toFixed(1)} LUFS` : ''}${a.scenes.length ? `, ${a.scenes.length} scene cuts` : ''}`);
    L.push(`- ${parts.join(' · ')}`);
  }

  L.push('', '## Tracks (bottom → top)');
  project.tracks.forEach((t, i) => {
    const flags = [t.muted && 'muted', t.hidden && 'hidden', t.locked && 'locked'].filter(Boolean).join(', ');
    L.push(`### ${i}. ${t.id} ${t.kind} "${t.name}"${flags ? ` (${flags})` : ''}${t.clips.length ? '' : ' — empty'}`);
    for (const c of t.clips) {
      const src = c.type === 'video' || c.type === 'audio' ? ` ← ${c.mediaId} ${s2(c.in)}–${s2(c.in + c.duration * c.speed)}` : 'mediaId' in c ? ` ← ${c.mediaId}` : '';
      const d = clipDetails(c);
      L.push(`- ${c.id} ${c.type} ${s2(c.start)}–${s2(clipEnd(c))}${src}${d ? ` · ${d}` : ''}`);
    }
  });

  const words = timelineWords(project, transcripts);
  if (words.length) {
    L.push('', '## Spoken text on the timeline');
    if (opts.words) {
      L.push('word-id start text');
      for (const w of words) L.push(`${w.id} ${s2(w.start)} ${w.text}`);
    } else {
      L.push('[start–end] (first…last word id) sentence');
      for (const s of groupSentences(words)) {
        L.push(`[${s2(s[0].start)}–${s2(s[s.length - 1].end)}] (${s[0].id}…${s[s.length - 1].id}) ${s.map((w) => w.text).join(' ')}`);
      }
      L.push('(Use `words: true` / `lynk context --words` for every word id.)');
    }
  } else if (project.media.some((m) => m.probe.hasAudio)) {
    L.push('', '## Spoken text', 'No transcript yet: run `lynk transcribe` (MCP: transcribe) to enable captions and text-based cuts.');
  }

  const silences = timelineSilences(project, analysis, 0.4);
  if (silences.length) {
    L.push('', `## Silences on the timeline (≥ 0.4s): ${silences.length}`);
    L.push(silences.map((s) => `${s2(s.start)}–${s2(s.end)}`).join(', '));
  }

  if (project.markers.length) {
    L.push('', '## Markers');
    for (const m of project.markers) L.push(`- ${m.id} ${s2(m.t)} ${m.label}`);
  }

  if (opts.catalogue !== false) {
    const byKind = (k: string) => Object.entries(ANIMATION_PRESETS).filter(([, v]) => v.kind === k).map(([n]) => n).join(', ');
    L.push('', '## Catalogue');
    L.push(`- animation presets — in: ${byKind('in')} · out: ${byKind('out')} · loop: ${byKind('loop')} · text: ${byKind('text')}`);
    L.push(`- text styles: ${Object.keys(TEXT_STYLE_PRESETS).join(', ')}`);
    L.push(`- caption styles: ${Object.keys(CAPTION_STYLE_PRESETS).join(', ')}`);
    L.push(`- templates: ${Object.keys(TEMPLATES).join(', ')}`);
    L.push(`- 3D scenes: ${Object.keys(BUILTIN_SCENES).join(', ')}`);
    L.push(`- fonts: ${FONT_FAMILIES.join(', ')}`);
  }
  return L.join('\n');
}
