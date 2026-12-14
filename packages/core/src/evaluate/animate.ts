import { ease } from '../animation-math.ts';
import { ANIMATION_PRESETS } from '../presets.ts';
import type { Easing } from '../presets.ts';
import type { Animation } from '../types.ts';
import type { Direction } from './types.ts';

export interface Modifiers {
  dx: number;
  dy: number;
  scale: number;
  rotation: number;
  opacity: number;
  blur: number;
  /** The part of dx/dy from in- and out-presets: the clip moving in or out as a whole (its background moves along). */
  moveX: number;
  moveY: number;
  wipe?: { progress: number; direction: Direction };
  textReveal?: { preset: 'typewriter' | 'wordByWord' | 'wordPop' | 'wordRise'; progress: number; duration: number; localTime: number };
}

const DEFAULT_EASING: Partial<Record<string, Easing>> = {
  popIn: 'easeOutBack', dropIn: 'easeOutBounce', spinIn: 'easeOutBack', popOut: 'easeIn',
  fadeIn: 'easeInOut', fadeOut: 'easeInOut',
};

/** Deterministic smooth noise in [-1, 1]. */
export function noise1(x: number, seed = 0): number {
  const h = (n: number) => {
    const s = Math.sin(n * 127.1 + seed * 311.7) * 43758.5453;
    return (s - Math.floor(s)) * 2 - 1;
  };
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return h(i) * (1 - u) + h(i + 1) * u;
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967295;
}

function dirVector(d: Direction): [number, number] {
  switch (d) {
    case 'up': return [0, -1];
    case 'down': return [0, 1];
    case 'left': return [-1, 0];
    case 'right': return [1, 0];
  }
}

/**
 * Combine preset animations into transform modifiers at clip-local time.
 * `frame` is the canvas size, used for travel distances.
 */
export function applyPresets(
  animations: readonly Animation[],
  lt: number,
  clipDuration: number,
  frame: { width: number; height: number },
  seedKey: string,
): Modifiers {
  const m: Modifiers = { dx: 0, dy: 0, scale: 1, rotation: 0, opacity: 1, blur: 0, moveX: 0, moveY: 0 };
  const dist = Math.max(120, 0.12 * Math.max(frame.width, frame.height));
  for (const a of animations) {
    const info = ANIMATION_PRESETS[a.preset];
    if (!info) continue;
    const I = a.intensity ?? 1;
    const dur = Math.max(1e-6, a.duration ?? info.defaultDuration);
    const easing = a.easing ?? DEFAULT_EASING[a.preset] ?? 'easeOut';
    const [dx0, dy0] = [m.dx, m.dy];
    if (info.kind === 'in') {
      const raw = (lt - a.delay) / dur;
      const p = Math.min(1, Math.max(0, raw));
      const e = ease(easing, p);
      switch (a.preset) {
        case 'fadeIn': m.opacity *= e; break;
        case 'slideIn': {
          const [vx, vy] = dirVector(a.direction ?? 'up');
          m.dx += -vx * (1 - e) * dist * I;
          m.dy += -vy * (1 - e) * dist * I;
          m.opacity *= Math.min(1, p * 1.6);
          break;
        }
        case 'popIn': m.scale *= Math.max(0, e); m.opacity *= Math.min(1, p * 3); break;
        case 'zoomIn': m.scale *= 1 + 0.3 * I * (1 - e); m.opacity *= e; break;
        case 'blurIn': m.blur += 20 * I * (1 - e); m.opacity *= e; break;
        case 'riseIn': m.dy += 40 * I * (1 - e); m.opacity *= e; break;
        case 'dropIn': m.dy -= (1 - ease('easeOutBounce', p)) * dist * I; m.opacity *= Math.min(1, p * 4); break;
        case 'spinIn': m.rotation += -180 * I * (1 - e); m.scale *= Math.max(0, e); break;
        case 'wipeIn': m.wipe = { progress: e, direction: a.direction ?? 'right' }; break;
      }
    } else if (info.kind === 'out') {
      const endT = clipDuration - a.delay;
      const p = Math.min(1, Math.max(0, (lt - (endT - dur)) / dur));
      const e = ease(a.easing ?? DEFAULT_EASING[a.preset] ?? 'easeIn', p);
      switch (a.preset) {
        case 'fadeOut': m.opacity *= 1 - e; break;
        case 'slideOut': {
          const [vx, vy] = dirVector(a.direction ?? 'down');
          m.dx += vx * e * dist * I;
          m.dy += vy * e * dist * I;
          m.opacity *= 1 - Math.max(0, (p - 0.4) / 0.6);
          break;
        }
        case 'popOut': m.scale *= Math.max(0, 1 - e); break;
        case 'zoomOut': m.scale *= 1 + 0.3 * I * e; m.opacity *= 1 - e; break;
        case 'blurOut': m.blur += 20 * I * e; m.opacity *= 1 - e; break;
        case 'wipeOut': m.wipe = { progress: 1 - e, direction: a.direction ?? 'right' }; break;
      }
    }
    if (info.kind === 'in' || info.kind === 'out') {
      m.moveX += m.dx - dx0;
      m.moveY += m.dy - dy0;
    } else if (info.kind === 'loop') {
      const seed = hashString(seedKey + a.preset);
      switch (a.preset) {
        case 'kenBurns': {
          const p = Math.min(1, Math.max(0, lt / Math.max(1e-6, clipDuration)));
          m.scale *= 1 + 0.15 * I * p;
          const ang = seed * Math.PI * 2;
          m.dx += Math.cos(ang) * 40 * I * p;
          m.dy += Math.sin(ang) * 40 * I * p;
          break;
        }
        case 'float': m.dy += Math.sin((2 * Math.PI * lt) / 3) * 12 * I; break;
        case 'pulse': m.scale *= 1 + 0.04 * I * Math.sin((2 * Math.PI * lt) / 1.2); break;
        case 'wiggle': m.rotation += 3 * I * Math.sin((2 * Math.PI * lt) / 0.8); break;
        case 'spin': m.rotation += 90 * I * lt; break;
        case 'shake': m.dx += noise1(lt * 30, seed * 100) * 8 * I; m.dy += noise1(lt * 30 + 57, seed * 100) * 8 * I; break;
      }
    } else if (info.kind === 'text') {
      m.textReveal = {
        preset: a.preset as 'typewriter' | 'wordByWord' | 'wordPop' | 'wordRise',
        progress: Math.min(1, Math.max(0, (lt - a.delay) / dur)),
        duration: dur,
        localTime: lt - a.delay,
      };
    }
  }
  return m;
}
