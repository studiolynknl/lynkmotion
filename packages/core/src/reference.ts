import { z } from 'zod';
import { OP_DEFS, OP_NAMES } from './ops/schema.ts';
import { TEMPLATES } from './ops/templates.ts';
import {
  ANIMATION_PRESETS, BUILTIN_SCENES, CAPTION_STYLE_PRESETS, EASINGS, FONT_FAMILIES, TEXT_STYLE_PRESETS, TRANSITION_TYPES,
} from './presets.ts';
import {
  AudioClipSchema, CaptionsClipSchema, ImageClipSchema, ShapeClipSchema, TextClipSchema, ThreeClipSchema, VideoClipSchema,
} from './schema/clips.ts';
import { AnimationSchema, TextStyleSchema, TransformSchema, TransitionSchema, FiltersSchema, ChromaKeySchema } from './schema/common.ts';
import { AnalysisSchema, ProjectSchema, TranscriptSchema } from './schema/project.ts';

type JS = { type?: string | string[]; properties?: Record<string, JS>; required?: string[]; description?: string; default?: unknown; enum?: unknown[]; const?: unknown; anyOf?: JS[]; oneOf?: JS[]; items?: JS; minimum?: number; maximum?: number };

function toJson(schema: z.ZodType): JS {
  return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JS;
}

function typeOf(s: JS): string {
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((e) => JSON.stringify(e)).join(' \\| ');
  const alts = s.anyOf ?? s.oneOf;
  if (alts) return alts.map(typeOf).join(' \\| ');
  if (s.type === 'array') return `${s.items ? typeOf(s.items) : 'any'}[]`;
  if (s.type === 'object') return 'object';
  if (Array.isArray(s.type)) return s.type.join(' \\| ');
  let t = s.type ?? 'any';
  if (s.minimum !== undefined || s.maximum !== undefined) t += ` (${s.minimum ?? ''}…${s.maximum ?? ''})`;
  return t;
}

function fieldTable(schema: z.ZodType, skip: string[] = []): string {
  const js = toJson(schema);
  const req = new Set(js.required ?? []);
  const rows = ['| field | type | default | description |', '|---|---|---|---|'];
  for (const [name, f] of Object.entries(js.properties ?? {})) {
    if (skip.includes(name)) continue;
    const def = f.default === undefined ? (req.has(name) ? '**required**' : '') : `\`${JSON.stringify(f.default)}\``;
    rows.push(`| \`${name}\` | ${typeOf(f).replace(/\|/g, '\\|').replace(/\\\\\|/g, '\\|')} | ${def} | ${(f.description ?? '').replace(/\n/g, ' ')} |`);
  }
  return rows.join('\n');
}

const CLIP_SCHEMAS: [string, z.ZodType][] = [
  ['video', VideoClipSchema], ['audio', AudioClipSchema], ['image', ImageClipSchema], ['text', TextClipSchema],
  ['captions', CaptionsClipSchema], ['shape', ShapeClipSchema], ['three', ThreeClipSchema],
];

export const ERROR_CODES: Record<string, string> = {
  INVALID_OP: 'Unknown `op` name.',
  INVALID: 'A field failed validation; `path` says which.',
  NOT_FOUND: 'An id (clip, track, media, word, marker) does not exist.',
  CLIP_OVERLAP: 'The clip would overlap another clip on the same track. Use another track or mode overwrite/ripple.',
  SOURCE_RANGE: 'The clip needs more source media than exists (`in + duration·speed > media duration`).',
  WRONG_TRACK_KIND: 'Audio clips go on audio tracks, everything else on visual tracks.',
  LOCKED_TRACK: 'The track is locked; unlock with track.update.',
  TRACK_NOT_EMPTY: 'track.remove on a track with clips without force.',
  MEDIA_IN_USE: 'media.remove on media used by clips without force.',
  DUPLICATE_ID: 'A provided id is already used.',
  NO_ADJACENT_CLIP: 'A crossfade/slide/push/wipe/zoom transition needs a previous clip ending exactly where this clip starts.',
  BAD_TIME: 'A time could not be parsed or a range is empty.',
  NO_WORDS: 'No transcript words on the timeline (transcribe first).',
};

/** Markdown reference generated from the schemas: the single source of truth for agents. */
export function referenceMarkdown(section?: 'project' | 'clips' | 'ops' | 'presets'): string {
  const L: string[] = [];
  const want = (s: string) => !section || section === s;
  if (want('project')) {
    L.push('# Project format', '', 'A project is a folder with `project.json` (the timeline), `media/`, `transcripts/`, `analysis/`, `scenes/`, `fonts/`, `exports/`. Times are seconds; edits snap to the frame grid. Track index 0 is the bottom layer.', '');
    L.push('## project.json', fieldTable(ProjectSchema), '');
    L.push('## Transform (all visual clips)', fieldTable(TransformSchema), '');
    L.push('## Animation (preset entries in `animations`)', fieldTable(AnimationSchema), '');
    L.push('## Transition (`transitionIn`)', fieldTable(TransitionSchema), '');
    L.push('## Filters', fieldTable(FiltersSchema), '');
    L.push('## Chroma key', fieldTable(ChromaKeySchema), '');
    L.push('## Text style (`style` of text clips; captions add mode/activeColor/activeBackground/maxWordsPerPage)', fieldTable(TextStyleSchema), '');
    L.push('## Keyframes', 'Shape: `{ "<property>": [{ "t": <clip seconds>, "value": <number>, "easing": "<easing>" }] }`. Properties: x, y, scale, scaleX, scaleY, rotation, opacity, blur, brightness, contrast, saturate, width, height. Keyframes override the static value and stack with presets.', '');
    L.push('## transcripts/<mediaId>.json', fieldTable(TranscriptSchema), '');
    L.push('## analysis/<mediaId>.json', fieldTable(AnalysisSchema), '');
  }
  if (want('clips')) {
    L.push('# Clip types', '', 'Every clip has `id`, `type`, `start`, `duration`. Visual clips also have `transform`, `opacity`, `keyframes`, `animations`, `filters`, `blendMode`, `transitionIn`.', '');
    const common = ['id', 'type', 'start', 'duration', 'name', 'transform', 'opacity', 'keyframes', 'animations', 'filters', 'blendMode', 'transitionIn'];
    for (const [name, s] of CLIP_SCHEMAS) {
      L.push(`## \`${name}\``, (s.description ?? ''), '', fieldTable(s, common), '');
    }
  }
  if (want('ops')) {
    L.push('# Operations', '', 'Send a JSON array of ops (`lynk ops <project> ops.json`, MCP `apply_ops`). `POST /api/ops` takes `{ "source": "<who>", "ops": [...] }`, where source is "studio" for the editor or the name of the tool that edits (for example "cli"). A batch is atomic and is one undo step. Times accept seconds (1.5), "1.5s", "00:00:01:15" or "m:ss.s".', '');
    for (const name of OP_NAMES) {
      const s = OP_DEFS[name] as z.ZodType;
      L.push(`## \`${name}\``, s.description ?? '', '', fieldTable(s), '');
    }
    L.push('## Error codes', '| code | meaning |', '|---|---|', ...Object.entries(ERROR_CODES).map(([k, v]) => `| ${k} | ${v} |`), '');
  }
  if (want('presets')) {
    L.push('# Presets', '', '## Animation presets', '| preset | kind | default duration | description |', '|---|---|---|---|');
    for (const [n, p] of Object.entries(ANIMATION_PRESETS)) L.push(`| ${n} | ${p.kind} | ${p.defaultDuration || '—'} | ${p.description} |`);
    L.push('', `Easings: ${EASINGS.join(', ')}.`, `Transitions: ${TRANSITION_TYPES.join(', ')}.`, '');
    L.push('## Text style presets', '| preset | description |', '|---|---|', ...Object.entries(TEXT_STYLE_PRESETS).map(([n, p]) => `| ${n} | ${p.description} |`), '');
    L.push('## Caption style presets', '| preset | description |', '|---|---|', ...Object.entries(CAPTION_STYLE_PRESETS).map(([n, p]) => `| ${n} | ${p.description} |`), '');
    L.push('## Templates (`template.apply`)', '| template | description | params |', '|---|---|---|', ...Object.entries(TEMPLATES).map(([n, t]) => `| ${n} | ${t.description} | ${Object.entries(t.params).map(([k, v]) => `\`${k}\`: ${v}`).join('; ')} |`), '');
    L.push('## 3D scenes (`three` clips)', '| scene | description | params |', '|---|---|---|', ...Object.entries(BUILTIN_SCENES).map(([n, s]) => `| ${n} | ${s.description} | ${Object.entries(s.params).map(([k, v]) => `\`${k}\`: ${v}`).join('; ')} |`), '');
    L.push('Custom scene: `scenes/<name>.js` exporting `export default function ({ THREE, width, height, params }) { …; return { scene, camera, update(t) {} } }`. `t` is clip-relative seconds; render must depend only on `t`.', '');
    L.push(`## Fonts`, `${FONT_FAMILIES.join(', ')} (bundled), plus any .ttf/.otf/.woff2 in the project's \`fonts/\` folder (family = file name without extension).`, '');
  }
  return L.join('\n');
}

export function projectJsonSchema(): object {
  return z.toJSONSchema(ProjectSchema, { io: 'input', unrepresentable: 'any' });
}
