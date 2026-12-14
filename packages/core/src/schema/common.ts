import { z } from 'zod';
import { ANIMATION_PRESET_NAMES, EASINGS, TRANSITION_TYPES } from '../presets.ts';

export const TimeSchema = z.number().min(0).describe('Seconds (≥ 0).');
export const DurationSchema = z.number().positive().describe('Seconds (> 0).');
export const ColorSchema = z.string().min(1).describe('CSS colour: #rrggbb, #rrggbbaa, rgb()/rgba() or a named colour.');

export const EasingSchema = z.enum(EASINGS).describe('Easing curve.');

export const ANIMATABLE_PROPERTIES = [
  'x', 'y', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity',
  'blur', 'brightness', 'contrast', 'saturate', 'width', 'height',
] as const;
export const AnimatablePropertySchema = z.enum(ANIMATABLE_PROPERTIES);

export const KeyframeSchema = z.object({
  t: TimeSchema.describe('Clip-relative time in seconds.'),
  value: z.number(),
  easing: EasingSchema.default('easeInOut').describe('Easing from this keyframe to the next.'),
});

export const KeyframesSchema = z
  .partialRecord(AnimatablePropertySchema, z.array(KeyframeSchema))
  .default({})
  .describe('Keyframes per property, clip-relative. Overrides the static value of that property.');

export const TransformSchema = z.object({
  x: z.number().optional().describe('Centre x in project pixels. Default: frame centre.'),
  y: z.number().optional().describe('Centre y in project pixels. Default: frame centre (captions: 70% of height).'),
  scale: z.number().default(1),
  scaleX: z.number().default(1).describe('Multiplied with scale.'),
  scaleY: z.number().default(1).describe('Multiplied with scale.'),
  rotation: z.number().default(0).describe('Degrees, clockwise.'),
  anchorX: z.number().default(0.5).describe('Which point of the element sits at x: 0 = left edge, 0.5 = centre, 1 = right edge.'),
  anchorY: z.number().default(0.5).describe('Which point of the element sits at y: 0 = top, 0.5 = centre, 1 = bottom.'),
});

export const DirectionSchema = z.enum(['up', 'down', 'left', 'right']);

export const AnimationSchema = z.object({
  preset: z.enum(ANIMATION_PRESET_NAMES),
  duration: z.number().min(0).optional().describe('Seconds. Default depends on the preset; loop presets ignore it.'),
  delay: z.number().min(0).default(0).describe('In-presets: offset after clip start. Out-presets: offset before clip end.'),
  easing: EasingSchema.optional(),
  direction: DirectionSchema.optional(),
  intensity: z.number().min(0).default(1),
});

export const TransitionSchema = z.object({
  type: z.enum(TRANSITION_TYPES),
  duration: z.number().positive().max(3).default(0.5),
  direction: DirectionSchema.optional(),
}).describe('Transition from the previous clip on the same track into this clip. Starts at this clip\'s start; the previous clip continues underneath for `duration` (held on its last frame if the source runs out).');

export const FiltersSchema = z.object({
  brightness: z.number().min(0).default(1),
  contrast: z.number().min(0).default(1),
  saturate: z.number().min(0).default(1),
  blur: z.number().min(0).default(0).describe('Pixels.'),
  grayscale: z.number().min(0).max(1).default(0),
  hueRotate: z.number().default(0).describe('Degrees.'),
});

export const CropSchema = z.object({
  top: z.number().min(0).max(1).default(0),
  right: z.number().min(0).max(1).default(0),
  bottom: z.number().min(0).max(1).default(0),
  left: z.number().min(0).max(1).default(0),
}).describe('Fractions of the source to cut away on each side.');

export const ViewportSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
}).describe('Rectangle of the frame, in project pixels, that the clip is drawn into. fit and the default x/y use it instead of the whole frame; outside it nothing of the clip is drawn.');

/** Default blur radius (project pixels) and darkening of a blurred background. */
export const BG_BLUR = 40;
export const BG_DIM = 0.25;

export const BackgroundSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('blur'),
    amount: z.number().min(0).default(BG_BLUR).describe('Blur radius in project pixels.'),
    dim: z.number().min(0).max(1).default(BG_DIM).describe('How much to darken it: 0 = not at all, 1 = black.'),
  }),
  z.object({ type: z.literal('color'), color: ColorSchema.default('#000000') }),
]).describe('What fills the viewport behind the clip: a blurred copy of the clip covering it, or a colour. For landscape footage fitted into a vertical frame.');

export const ChromaKeySchema = z.object({
  color: ColorSchema.default('#00ff00'),
  similarity: z.number().min(0).max(1).default(0.35),
  smoothness: z.number().min(0).max(1).default(0.08),
  spill: z.number().min(0).max(1).default(0.15),
}).describe('Removes a solid background colour (green/blue screen, or cut-out provider output).');

export const BlendModeSchema = z.enum(['normal', 'multiply', 'screen', 'overlay', 'lighten', 'darken', 'add']);

export const ShadowSchema = z.object({
  color: ColorSchema.default('rgba(0,0,0,0.5)'),
  blur: z.number().min(0).default(10),
  x: z.number().default(0),
  y: z.number().default(4),
});

export const StrokeSchema = z.object({
  color: ColorSchema.default('#000000'),
  width: z.number().min(0).default(6),
});

export const TextBackgroundSchema = z.object({
  color: ColorSchema.default('rgba(0,0,0,0.6)'),
  padding: z.number().min(0).default(16),
  radius: z.number().min(0).default(12),
  mode: z.enum(['box', 'lines']).default('box').describe('box: one box around all lines; lines: a pill per line.'),
});

export const TextStyleSchema = z.object({
  preset: z.string().optional().describe('Name of a text style preset; its values apply under the fields set here.'),
  fontFamily: z.string().optional(),
  fontWeight: z.number().int().min(100).max(900).optional(),
  fontSize: z.number().positive().optional().describe('Project pixels.'),
  color: ColorSchema.optional(),
  align: z.enum(['left', 'center', 'right']).optional(),
  lineHeight: z.number().positive().optional(),
  letterSpacing: z.number().optional().describe('Extra pixels between characters.'),
  uppercase: z.boolean().optional(),
  italic: z.boolean().optional(),
  maxWidth: z.number().positive().optional().describe('Wrap width in pixels. Default 88% of frame width.'),
  stroke: StrokeSchema.optional(),
  shadow: ShadowSchema.optional(),
  background: TextBackgroundSchema.optional(),
});
