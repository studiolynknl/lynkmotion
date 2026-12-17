import { z } from 'zod';
import {
  AnimationSchema, BlendModeSchema, ChromaKeySchema, ColorSchema, CropSchema, DurationSchema,
  BackgroundSchema, FiltersSchema, KeyframesSchema, TextStyleSchema, TimeSchema, TransformSchema, TransitionSchema,
  ViewportSchema,
} from './common.ts';

const base = {
  id: z.string().min(1),
  name: z.string().optional().describe('Optional label shown on the timeline.'),
  start: TimeSchema.describe('Timeline start in seconds.'),
  duration: DurationSchema.describe('Length on the timeline in seconds.'),
};

const visual = {
  transform: TransformSchema.prefault({}),
  opacity: z.number().min(0).max(1).default(1),
  keyframes: KeyframesSchema,
  animations: z.array(AnimationSchema).default([]),
  filters: FiltersSchema.optional(),
  blendMode: BlendModeSchema.default('normal'),
  transitionIn: TransitionSchema.optional(),
  viewport: ViewportSchema.optional(),
};

const mediaTiming = {
  mediaId: z.string().min(1),
  in: TimeSchema.default(0).describe('Source time (seconds) of the clip\'s first frame.'),
  speed: z.number().min(0.1).max(10).default(1).describe('Playback speed. Source range = in … in + duration·speed.'),
  volume: z.number().min(0).max(4).default(1),
  muted: z.boolean().default(false),
  fadeIn: z.number().min(0).default(0).describe('Audio fade-in seconds.'),
  fadeOut: z.number().min(0).default(0).describe('Audio fade-out seconds.'),
  duckUnderSpeech: z.number().min(-30).max(0).nullable().optional().describe('Lower this clip by this many dB while other clips speak (e.g. music under a voice). Off when absent or null.'),
  normalize: z.boolean().optional().describe('Even loudness: bring this clip to a common loudness (-14 LUFS) using its measured level.'),
  denoise: z.boolean().optional().describe('Remove background noise from the audio of this clip.'),
};

const fitSchema = z.enum(['cover', 'contain', 'fill', 'none']).describe('How the source fits the viewport (default: the whole frame) before transform. none = natural pixel size.');

export const VideoClipSchema = z.object({
  type: z.literal('video'), ...base, ...visual, ...mediaTiming,
  fit: fitSchema.default('cover'),
  crop: CropSchema.optional(),
  chromaKey: ChromaKeySchema.optional(),
  background: BackgroundSchema.optional(),
}).describe('A video file on a visual track. Its audio plays unless muted.');

export const AudioClipSchema = z.object({
  type: z.literal('audio'), ...base, ...mediaTiming,
}).describe('Audio-only clip (music, voice-over, SFX) on an audio track.');

export const ImageClipSchema = z.object({
  type: z.literal('image'), ...base, ...visual,
  mediaId: z.string().min(1),
  fit: fitSchema.default('contain'),
  crop: CropSchema.optional(),
  chromaKey: ChromaKeySchema.optional(),
  background: BackgroundSchema.optional(),
}).describe('A still image (png, jpg, webp, svg, gif first frame).');

export const TextClipSchema = z.object({
  type: z.literal('text'), ...base, ...visual,
  text: z.string().describe('Text; use \\n for line breaks.'),
  style: TextStyleSchema.prefault({}),
}).describe('Styled, animatable text.');

export const CaptionWordSchema = z.object({
  text: z.string(),
  start: TimeSchema.describe('Clip-relative seconds.'),
  end: TimeSchema.describe('Clip-relative seconds.'),
  page: z.number().int().min(0).describe('Words with the same page are shown together.'),
  sourceWordId: z.string().optional().describe('Transcript word this came from.'),
});

export const CaptionStyleSchema = TextStyleSchema.extend({
  mode: z.enum(['subtitle', 'karaoke', 'wordPop', 'highlight', 'oneWord']).optional()
    .describe('subtitle: plain page; karaoke: spoken words light up; wordPop: active word pops; highlight: box behind active word; oneWord: one word at a time.'),
  activeColor: ColorSchema.optional(),
  activeBackground: ColorSchema.optional(),
  maxWordsPerPage: z.number().int().min(1).max(20).optional(),
});

export const CaptionsClipSchema = z.object({
  type: z.literal('captions'), ...base, ...visual,
  words: z.array(CaptionWordSchema).default([]),
  style: CaptionStyleSchema.prefault({}),
}).describe('Captions built from words. Generate with captions.generate; fix text with captions.editWord.');

export const ShapeClipSchema = z.object({
  type: z.literal('shape'), ...base, ...visual,
  shape: z.enum(['rect', 'ellipse', 'line', 'progress']).describe('progress: a bar that fills left→right over the clip.'),
  width: z.number().positive().default(400),
  height: z.number().positive().default(400),
  fill: ColorSchema.optional().default('#ffffff'),
  gradient: z.object({ from: ColorSchema, to: ColorSchema, angle: z.number().default(90) }).optional(),
  stroke: z.object({ color: ColorSchema, width: z.number().min(0) }).optional(),
  radius: z.number().min(0).default(0),
}).describe('Vector shape for small motion graphics.');

export const ThreeClipSchema = z.object({
  type: z.literal('three'), ...base, ...visual,
  scene: z.string().min(1).describe('"builtin:<name>" or a project path like "scenes/logo.js".'),
  params: z.record(z.string(), z.unknown()).default({}),
}).describe('A Three.js scene rendered as a full-frame transparent layer; a pure function of clip time.');

export const ClipSchema = z.discriminatedUnion('type', [
  VideoClipSchema, AudioClipSchema, ImageClipSchema, TextClipSchema,
  CaptionsClipSchema, ShapeClipSchema, ThreeClipSchema,
]);
