import type { SceneFactory } from '../three-host.ts';
import { confetti } from './confetti.ts';
import { extrudedText } from './extruded-text.ts';
import { gradientOrbs } from './gradient-orbs.ts';
import { particles } from './particles.ts';

export const BUILTIN_SCENE_FACTORIES: Record<string, SceneFactory> = {
  'builtin:particles': particles,
  'builtin:gradient-orbs': gradientOrbs,
  'builtin:extruded-text': extrudedText,
  'builtin:confetti': confetti,
};
