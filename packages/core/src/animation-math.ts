import type { Easing } from './presets.ts';
import type { Keyframe } from './types.ts';

const c1 = 1.70158;
const c3 = c1 + 1;

export const EASING_FUNCTIONS: Record<Easing, (x: number) => number> = {
  linear: (x) => x,
  easeIn: (x) => x * x * x,
  easeOut: (x) => 1 - Math.pow(1 - x, 3),
  easeInOut: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
  easeOutBack: (x) => 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2),
  easeInBack: (x) => c3 * x * x * x - c1 * x * x,
  easeOutElastic: (x) =>
    x === 0 ? 0 : x === 1 ? 1 : Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1,
  easeOutBounce: (x) => {
    const n1 = 7.5625;
    const d1 = 2.75;
    if (x < 1 / d1) return n1 * x * x;
    if (x < 2 / d1) return n1 * (x -= 1.5 / d1) * x + 0.75;
    if (x < 2.5 / d1) return n1 * (x -= 2.25 / d1) * x + 0.9375;
    return n1 * (x -= 2.625 / d1) * x + 0.984375;
  },
  hold: (x) => (x >= 1 ? 1 : 0),
};

export function ease(easing: Easing | undefined, x: number): number {
  const clamped = Math.min(1, Math.max(0, x));
  return (EASING_FUNCTIONS[easing ?? 'linear'] ?? EASING_FUNCTIONS.linear)(clamped);
}

/** Value of a keyframed property at clip-relative time t. Keyframes must be sorted by t. */
export function interpolateKeyframes(kfs: readonly Keyframe[], t: number): number | undefined {
  if (!kfs.length) return undefined;
  if (t <= kfs[0].t) return kfs[0].value;
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return last.value;
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i];
    const b = kfs[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      const p = span <= 0 ? 1 : (t - a.t) / span;
      return a.value + (b.value - a.value) * ease(a.easing, p);
    }
  }
  return last.value;
}
