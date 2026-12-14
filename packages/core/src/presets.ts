/**
 * Catalogues of built-in presets. These are data, so agents can list them
 * (`lynk reference`, MCP `get_reference`) and the renderer implements them.
 */

export const EASINGS = [
  'linear', 'easeIn', 'easeOut', 'easeInOut', 'easeOutBack', 'easeInBack',
  'easeOutElastic', 'easeOutBounce', 'hold',
] as const;
export type Easing = (typeof EASINGS)[number];

export interface AnimationPresetInfo {
  kind: 'in' | 'out' | 'loop' | 'text';
  description: string;
  defaultDuration: number;
}

export const ANIMATION_PRESETS = {
  fadeIn: { kind: 'in', description: 'Opacity 0 → 1.', defaultDuration: 0.4 },
  slideIn: { kind: 'in', description: 'Slides in from `direction` (default up = from below) while fading in.', defaultDuration: 0.5 },
  popIn: { kind: 'in', description: 'Scales 0 → 1 with a springy overshoot.', defaultDuration: 0.45 },
  zoomIn: { kind: 'in', description: 'Scales 1.3 → 1 while fading in.', defaultDuration: 0.5 },
  blurIn: { kind: 'in', description: 'Blur 20px → 0 while fading in.', defaultDuration: 0.5 },
  riseIn: { kind: 'in', description: 'Small upward move (40px) + fade. Subtle, good for subtitles and lower thirds.', defaultDuration: 0.4 },
  dropIn: { kind: 'in', description: 'Drops from above with a bounce.', defaultDuration: 0.7 },
  spinIn: { kind: 'in', description: 'Rotates −180° → 0 while scaling up.', defaultDuration: 0.6 },
  wipeIn: { kind: 'in', description: 'Reveals left → right (or `direction`) with a hard edge.', defaultDuration: 0.5 },
  fadeOut: { kind: 'out', description: 'Opacity 1 → 0 at the end of the clip.', defaultDuration: 0.4 },
  slideOut: { kind: 'out', description: 'Slides out towards `direction` (default down) while fading.', defaultDuration: 0.5 },
  popOut: { kind: 'out', description: 'Scales 1 → 0.', defaultDuration: 0.35 },
  zoomOut: { kind: 'out', description: 'Scales 1 → 1.3 while fading out.', defaultDuration: 0.5 },
  blurOut: { kind: 'out', description: 'Blur 0 → 20px while fading out.', defaultDuration: 0.5 },
  wipeOut: { kind: 'out', description: 'Hides left → right (or `direction`).', defaultDuration: 0.5 },
  kenBurns: { kind: 'loop', description: 'Slow zoom 1 → 1+0.15·intensity with a gentle pan over the whole clip. Great for photos.', defaultDuration: 0 },
  float: { kind: 'loop', description: 'Gentle vertical bobbing (period 3s, 12px·intensity).', defaultDuration: 0 },
  pulse: { kind: 'loop', description: 'Scale breathing ±4%·intensity (period 1.2s).', defaultDuration: 0 },
  wiggle: { kind: 'loop', description: 'Small rotation wobble ±3°·intensity.', defaultDuration: 0 },
  spin: { kind: 'loop', description: 'Continuous rotation, 90°/s·intensity.', defaultDuration: 0 },
  shake: { kind: 'loop', description: 'Fast camera-shake jitter (deterministic), 8px·intensity.', defaultDuration: 0 },
  typewriter: { kind: 'text', description: 'Characters appear one by one over `duration`.', defaultDuration: 1 },
  wordByWord: { kind: 'text', description: 'Words appear one by one over `duration`.', defaultDuration: 1 },
  wordPop: { kind: 'text', description: 'Each word pops in (scale overshoot), staggered over `duration`.', defaultDuration: 1 },
  wordRise: { kind: 'text', description: 'Each word rises and fades in, staggered over `duration`.', defaultDuration: 1 },
} as const satisfies Record<string, AnimationPresetInfo>;
export type AnimationPresetName = keyof typeof ANIMATION_PRESETS;
export const ANIMATION_PRESET_NAMES = Object.keys(ANIMATION_PRESETS) as [AnimationPresetName, ...AnimationPresetName[]];

export const TRANSITION_TYPES = ['crossfade', 'fadeBlack', 'fadeWhite', 'slide', 'push', 'wipe', 'zoom'] as const;
export type TransitionType = (typeof TRANSITION_TYPES)[number];

export const FONT_FAMILIES = [
  'Inter', 'Montserrat', 'Poppins', 'Bebas Neue', 'Anton', 'Archivo Black', 'Roboto Mono',
] as const;

/** Text style presets: partial TextStyle values, merged under the clip's own style. */
export const TEXT_STYLE_PRESETS: Record<string, { description: string; style: Record<string, unknown> }> = {
  'bold-title': {
    description: 'Big punchy headline: Montserrat 900, white, soft shadow.',
    style: { fontFamily: 'Montserrat', fontWeight: 900, fontSize: 96, color: '#ffffff', lineHeight: 1.05, shadow: { color: 'rgba(0,0,0,0.55)', blur: 18, x: 0, y: 6 } },
  },
  'clean-subtitle': {
    description: 'Neutral subtitle: Inter 600 on a translucent dark box.',
    style: { fontFamily: 'Inter', fontWeight: 600, fontSize: 52, color: '#ffffff', background: { color: 'rgba(0,0,0,0.6)', padding: 18, radius: 14, mode: 'lines' } },
  },
  'lower-third': {
    description: 'Name/title bar: Poppins 700, dark pill.',
    style: { fontFamily: 'Poppins', fontWeight: 700, fontSize: 48, color: '#ffffff', align: 'left', background: { color: '#111111', padding: 22, radius: 12, mode: 'box' } },
  },
  'impact-caps': {
    description: 'All-caps meme/impact style: Anton, white with thick black stroke.',
    style: { fontFamily: 'Anton', fontWeight: 400, fontSize: 110, color: '#ffffff', uppercase: true, stroke: { color: '#000000', width: 10 } },
  },
  'label': {
    description: 'Small tag/label: Inter 700 uppercase, letter-spaced, yellow box with black text.',
    style: { fontFamily: 'Inter', fontWeight: 700, fontSize: 36, color: '#111111', uppercase: true, letterSpacing: 2, background: { color: '#FFD60A', padding: 14, radius: 8, mode: 'box' } },
  },
  'quote': {
    description: 'Elegant quote: Poppins 500 italic, centred, generous line height.',
    style: { fontFamily: 'Poppins', fontWeight: 500, italic: true, fontSize: 64, color: '#ffffff', lineHeight: 1.3 },
  },
};

/** Caption looks: TextStyle + caption mode defaults. */
export const CAPTION_STYLE_PRESETS: Record<string, { description: string; style: Record<string, unknown> }> = {
  'bold-pop': {
    description: 'Social default: Montserrat 900 caps, white with black stroke, active word pops in yellow.',
    style: { mode: 'wordPop', fontFamily: 'Montserrat', fontWeight: 900, fontSize: 76, color: '#ffffff', uppercase: true, stroke: { color: '#000000', width: 9 }, activeColor: '#FFE600', maxWordsPerPage: 3 },
  },
  'karaoke': {
    description: 'Whole line visible, spoken words light up (karaoke). Inter 800.',
    style: { mode: 'karaoke', fontFamily: 'Inter', fontWeight: 800, fontSize: 64, color: 'rgba(255,255,255,0.55)', activeColor: '#ffffff', stroke: { color: '#000000', width: 6 }, maxWordsPerPage: 5 },
  },
  'highlight-box': {
    description: 'Active word gets a coloured rounded box behind it. Poppins 800.',
    style: { mode: 'highlight', fontFamily: 'Poppins', fontWeight: 800, fontSize: 66, color: '#ffffff', activeColor: '#ffffff', activeBackground: '#7C3AED', stroke: { color: '#000000', width: 5 }, maxWordsPerPage: 4 },
  },
  'one-word': {
    description: 'One big word at a time, punchy. Anton caps.',
    style: { mode: 'oneWord', fontFamily: 'Anton', fontWeight: 400, fontSize: 120, color: '#ffffff', uppercase: true, stroke: { color: '#000000', width: 10 }, activeColor: '#ffffff', maxWordsPerPage: 1 },
  },
  'subtitle': {
    description: 'Classic readable subtitles: Inter 600 on translucent box, no word animation.',
    style: { mode: 'subtitle', fontFamily: 'Inter', fontWeight: 600, fontSize: 50, color: '#ffffff', background: { color: 'rgba(0,0,0,0.65)', padding: 16, radius: 12, mode: 'lines' }, maxWordsPerPage: 8 },
  },
  'minimal': {
    description: 'Lowercase clean captions with a soft shadow, active word slightly brighter.',
    style: { mode: 'karaoke', fontFamily: 'Poppins', fontWeight: 600, fontSize: 58, color: 'rgba(255,255,255,0.7)', activeColor: '#ffffff', shadow: { color: 'rgba(0,0,0,0.6)', blur: 12, x: 0, y: 3 }, maxWordsPerPage: 5 },
  },
};

export const BUILTIN_SCENES: Record<string, { description: string; params: Record<string, string> }> = {
  'builtin:particles': { description: 'Drifting glowing particles, transparent background. Great as an overlay.', params: { color: 'hex colour (default #ffffff)', count: 'number of particles (default 400)', speed: 'drift speed multiplier (default 1)' } },
  'builtin:gradient-orbs': { description: 'Soft blurred colour orbs moving slowly — a background.', params: { colors: 'array of 3 hex colours', speed: 'multiplier (default 1)' } },
  'builtin:extruded-text': { description: 'Rotating 3D extruded text (uses a geometric built-in font).', params: { text: 'the text', color: 'hex colour', spin: 'degrees per second (default 30)' } },
  'builtin:confetti': { description: 'Confetti burst falling from the top, transparent background.', params: { colors: 'array of hex colours', count: 'pieces (default 250)' } },
};
