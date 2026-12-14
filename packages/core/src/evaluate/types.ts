import type { CaptionWord, Viewport, VisualClip } from '../types.ts';

export type Direction = 'up' | 'down' | 'left' | 'right';

export interface ResolvedFilters {
  blur: number;
  brightness: number;
  contrast: number;
  saturate: number;
  grayscale: number;
  hueRotate: number;
}

export interface RenderNode {
  clip: VisualClip;
  trackIndex: number;
  trackId: string;
  /** Seconds since clip start (can exceed duration for transition handles). */
  localTime: number;
  /** Source seconds for video clips. */
  sourceTime?: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  anchorX: number;
  anchorY: number;
  opacity: number;
  filters: ResolvedFilters;
  blendMode: string;
  /** Shape size after keyframes. */
  width?: number;
  height?: number;
  /** Reveal mask: progress 0 = hidden, 1 = fully visible. */
  wipe?: { progress: number; direction: Direction };
  /** Per-character / per-word text reveal for text clips. */
  textReveal?: { preset: 'typewriter' | 'wordByWord' | 'wordPop' | 'wordRise'; progress: number; duration: number; localTime: number };
  captions?: { words: CaptionWord[]; activeIndex: number; localTime: number };
  /** progress shape fill 0..1 */
  progress?: number;
  /** Rectangle of the frame the clip is clipped to (project pixels). */
  viewport?: Viewport;
  /** How far a transition or an in/out preset has moved the clip as a whole (project pixels); its background moves along. */
  move?: { x: number; y: number };
  /** Full-frame solid overlay (fade-through-colour transitions). */
  solid?: { color: string; alpha: number };
}
