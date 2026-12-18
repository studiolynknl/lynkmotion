import { ANIMATION_PRESETS, BUILTIN_SCENES, CAPTION_STYLE_PRESETS, FONT_FAMILIES, TEXT_STYLE_PRESETS } from './presets.ts';
import { clipEnd, projectDuration } from './project.ts';
import { TEMPLATES } from './ops/templates.ts';
import { toClock, toTimecode } from './time.ts';
import { groupSentences, timelineWords } from './transcript.ts';
import { timelineSilences } from './audio.ts';
import type { Analysis, Clip, Project, Transcript } from './types.ts';
import { clipBox, clipViewport, coverage } from './geometry.ts';
import { faceSegments } from './faces.ts';

export interface ContextOptions {
  /** List every timeline word with id and time (for text-based edits). */
  words?: boolean;
  /** Include the catalogue of presets/templates (default true). */
  catalogue?: boolean;
  /** Only the spoken text and silences from this time on (seconds on the timeline). */
  from?: number;
  /** Only the spoken text and silences before this time (seconds on the timeline). */
  to?: number;
  /**
   * The most characters the context may hold. When it would be longer, the spoken text stops at a
   * sentence (or a word) and one line says what was left out and how to ask for it with a range.
   */
  maxChars?: number;
}

/** One line of the spoken text, with the timeline time it starts at. */
interface SpokenLine { text: string; start: number }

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

const r0 = (n: number) => String(Math.round(n) || 0);

/** Where a visual clip lands at its start: box, viewport, background and how it fills the frame. */
/**
 * When a clip has finished coming in: after its transition and its in-animations. The context
 * describes the box from then on, so an agent checks the placement it chose, not a pop-in frame.
 */
function settledTime(c: Exclude<Clip, { type: 'audio' }>): number {
  let d = c.transitionIn?.duration ?? 0;
  for (const a of c.animations) {
    const preset = ANIMATION_PRESETS[a.preset];
    if (preset.kind === 'in') d = Math.max(d, a.delay + (a.duration ?? preset.defaultDuration));
  }
  return Math.min(c.start + d, clipEnd(c));
}

function geometryDetails(project: Project, c: Clip): string {
  if (c.type === 'audio') return '';
  const box = clipBox(project, c, settledTime(c));
  const bits: string[] = [];
  const animated = Object.values(c.keyframes ?? {}).some((k) => k?.length) || c.animations.length > 0 || !!c.transitionIn;
  if (box) {
    const b = box.bounds;
    bits.push(`box ${r0(b.x)},${r0(b.y)} ${r0(b.width)}×${r0(b.height)}`);
    const rot = Math.atan2(box.corners[1].y - box.corners[0].y, box.corners[1].x - box.corners[0].x) * (180 / Math.PI);
    if (Math.abs(rot) > 0.05) bits.push(`rot ${+rot.toFixed(1)}°`);
  }
  if (c.viewport) bits.push(`viewport ${r0(c.viewport.x)},${r0(c.viewport.y)} ${r0(c.viewport.width)}×${r0(c.viewport.height)}`);
  if ((c.type === 'video' || c.type === 'image') && c.background) bits.push(`bg ${c.background.type === 'blur' ? 'blur' : c.background.color}`);
  if (box) {
    const frame = { x: 0, y: 0, width: project.settings.width, height: project.settings.height };
    const vp = clipViewport(project, c);
    const cov = coverage(box, vp, frame);
    if (cov.covers) bits.push(c.viewport ? 'covers viewport' : 'covers frame');
    else if (cov.outside > 0.999) bits.push('outside frame');
    else if (cov.outside > 0.005) bits.push(`partly outside frame (${Math.round(cov.outside * 100)}%)`);
    else {
      const u = new Set(cov.uncovered);
      if (u.has('top') && u.has('bottom') && !u.has('left') && !u.has('right')) bits.push('bars top+bottom');
      else if (u.has('left') && u.has('right') && !u.has('top') && !u.has('bottom')) bits.push('bars left+right');
    }
  }
  if (animated) bits.push('animated');
  return bits.join(' · ');
}


/**
 * Scene cuts or beats of a clip's media, on the timeline. Only marks strictly inside the visible source
 * range count: one at `clip.in` is the clip's own start, which is already a cut.
 */
export function clipMarks(clip: Pick<Clip & { type: 'video' | 'audio' }, 'start' | 'in' | 'speed' | 'duration'>, analysis: Analysis | undefined, kind: 'scenes' | 'beats'): number[] {
  const end = clip.in + clip.duration * clip.speed;
  return (analysis?.[kind] ?? []).filter((t) => t > clip.in && t < end).map((t) => clip.start + (t - clip.in) / clip.speed);
}

const MAX_SCENES = 20;
const MAX_BEATS = 64;

/** `label: 1.20, 4.85, … (and 3 more)`, or nothing when there are no marks. */
function marksLine(label: string, times: number[], max: number): string[] {
  if (!times.length) return [];
  const more = times.length > max ? `, … (and ${times.length - max} more)` : '';
  return [`  - ${label}: ${times.slice(0, max).map(s2).join(', ')}${more}`];
}

/** The lines under a media clip: its scene cuts or beats, and the audio settings that are on. */
function mediaClipLines(c: Clip, analysis: Record<string, Analysis>): string[] {
  if (c.type !== 'video' && c.type !== 'audio') return [];
  const a = analysis[c.mediaId];
  const lines = c.type === 'video'
    ? marksLine('scene cuts', clipMarks(c, a, 'scenes'), MAX_SCENES)
    : marksLine(`beats${a?.bpm ? ` (${Math.round(a.bpm)} bpm)` : ''}`, clipMarks(c, a, 'beats'), MAX_BEATS);
  const settings = [
    (c.duckUnderSpeech ?? 0) < 0 && `duck −${Math.abs(c.duckUnderSpeech!)} dB`,
    c.normalize && 'even level',
    c.denoise && 'noise removal',
  ].filter(Boolean);
  if (settings.length) lines.push(`  - ${settings.join(' · ')}`);
  return lines;
}

/** One line per scene segment: how many faces and where (source pixels). */
function faceLines(a: Analysis): string[] {
  if (!a.faces) return [];
  const segs = faceSegments(a);
  const of = a.faces.frames.length ? ` (of ${a.probe.width ?? '?'})` : '';
  const lines = segs.slice(0, 12).map((s) => {
    const where = s.faces.map((f) => `${r0(f.x)}–${r0(f.x + f.w)}`).join(', ');
    return `  - faces ${toClock(s.start)}–${toClock(s.end)} ${s.faces.length ? `${s.faces.length}× at x ${where}${of}` : 'none'}`;
  });
  if (segs.length > 12) lines.push(`  - … ${segs.length - 12} more scene segments`);
  return lines;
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
    if (a) L.push(...faceLines(a), ...(a.warnings ?? []).map((w) => `  - ! ${w}`));
  }

  L.push('', '## Tracks (bottom → top)');
  project.tracks.forEach((t, i) => {
    const flags = [t.muted && 'muted', t.hidden && 'hidden', t.locked && 'locked'].filter(Boolean).join(', ');
    L.push(`### ${i}. ${t.id} ${t.kind} "${t.name}"${flags ? ` (${flags})` : ''}${t.clips.length ? '' : ' — empty'}`);
    for (const c of t.clips) {
      const src = c.type === 'video' || c.type === 'audio' ? ` ← ${c.mediaId} ${s2(c.in)}–${s2(c.in + c.duration * c.speed)}` : 'mediaId' in c ? ` ← ${c.mediaId}` : '';
      const d = [clipDetails(c), geometryDetails(project, c)].filter(Boolean).join(' · ');
      L.push(`- ${c.id} ${c.type} ${s2(c.start)}–${s2(clipEnd(c))}${src}${d ? ` · ${d}` : ''}`);
      L.push(...mediaClipLines(c, analysis));
    }
  });

  const from = opts.from ?? -Infinity;
  const to = opts.to ?? Infinity;
  const ranged = opts.from !== undefined || opts.to !== undefined;
  const all = timelineWords(project, transcripts);
  const words = ranged ? all.filter((w) => w.start >= from && w.start < to) : all;
  // the spoken text is kept apart, so it can stop where maxChars says (see the end)
  const head = L.splice(0);
  let spoken: SpokenLine[] = [];
  let unit = 'sentences';
  if (words.length || (ranged && all.length)) {
    L.push('', '## Spoken text on the timeline');
    if (ranged) L.push(`(only from ${s2(Math.max(0, from))}${Number.isFinite(to) ? ` to ${s2(to)}` : ''})`);
    if (opts.words) {
      unit = 'words';
      L.push('word-id start text');
      spoken = words.map((w) => ({ text: `${w.id} ${s2(w.start)} ${w.text}`, start: w.start }));
    } else {
      L.push('[start–end] (first…last word id) sentence');
      spoken = groupSentences(words).map((s) => ({
        text: `[${s2(s[0].start)}–${s2(s[s.length - 1].end)}] (${s[0].id}…${s[s.length - 1].id}) ${s.map((w) => w.text).join(' ')}`,
        start: s[0].start,
      }));
    }
  } else if (project.media.some((m) => m.probe.hasAudio)) {
    L.push('', '## Spoken text', 'No transcript yet: run `lynk transcribe` (MCP: transcribe) to enable captions and text-based cuts.');
  }
  const spokenHead = L.splice(0);
  if (spoken.length && !opts.words) L.push('(Use `words: true` / `lynk context --words` for every word id.)');
  const spokenFoot = L.splice(0);

  const silences = timelineSilences(project, { analysis, transcripts }, 0.4).filter((s) => !ranged || (s.end > from && s.start < to));
  if (silences.length) {
    L.push('', `## Silences on the timeline (≥ 0.4s): ${silences.length}`);
    L.push(silences.map((s) => `${s2(s.start)}–${s2(s.end)}`).join(', '));
  }

  const notes = project.markers.filter((m) => m.kind === 'note');
  const plain = project.markers.filter((m) => m.kind !== 'note');
  if (notes.length) {
    L.push('', '## Notes from the person');
    for (const m of notes) L.push(`- ${m.id} ${s2(m.t)} ${m.label}`);
  }
  if (plain.length) {
    L.push('', '## Markers');
    for (const m of plain) L.push(`- ${m.id} ${s2(m.t)} ${m.label}`);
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
  const tail = L;
  const join = (lines: string[]) => [...head, ...spokenHead, ...lines, ...spokenFoot, ...tail].join('\n');
  const full = join(spoken.map((l) => l.text));
  // without spoken text there is nothing to shorten, and no sentences to point to
  if (opts.maxChars === undefined || full.length <= opts.maxChars || !spoken.length) return full;

  // Too long: as many lines of the spoken text as fit, then where the rest starts and how to ask for it.
  const left = (n: number) => {
    const at = spoken[spoken.length - n].start;
    return `(… ${n} more ${unit} from ${toClock(at)} (${s2(at)} s) left out: ask with a range, from: ${s2(at)}.)`;
  };
  let room = opts.maxChars - join([]).length;
  const kept: string[] = [];
  for (const [i, l] of spoken.entries()) {
    // each line costs its text and a newline; the note after it must still fit
    if (room - (l.text.length + 1) < left(spoken.length - i).length + 1) break;
    kept.push(l.text);
    room -= l.text.length + 1;
  }
  return join([...kept, left(spoken.length - kept.length)]);
}
