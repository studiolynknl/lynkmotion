/**
 * The handover from "Claude bewerkt je video" to the editor (screen 04), as data: which part moves when,
 * how long and from where. The Handover component plays it with the Web Animations API. Timings follow
 * the design system README (Motion): the card fades and slides 24 px right (400 to 500 ms), the video
 * moves into the editor stage (duration-video), the top bar drops in from 24 px above, rail and
 * inspector slide in from 32 px at the sides (duration-panel, 80 ms stagger) and the timeline rises
 * 40 px (500 ms, 160 ms delay). Under reduced motion nothing slides or scales: everything only fades,
 * at most 300 ms.
 */

export type HandoverPart = 'card-fade' | 'card-slide' | 'footer' | 'stage-out' | 'stage' | 'topbar' | 'rail' | 'inspector' | 'timeline' | 'tools';

export interface Frame { opacity?: number; transform?: string }

export interface Move {
  part: HandoverPart;
  delay: number;
  duration: number;
  easing: string;
  from: Frame;
  to: Frame;
  /** The stage: animate from its working transform (measured at run time) to none. */
  flip?: boolean;
}

export interface HandoverPlan {
  moves: Move[];
  /** When the stage loses its working transform (reduced motion: while it is invisible). 0 = at the start. */
  jumpAt: number;
  /** When everything has finished. */
  total: number;
}

export interface MotionTokens {
  /** duration-panel, ms */
  panel: number;
  /** duration-video, ms */
  video: number;
  /** duration-fast, ms */
  fast: number;
  /** ease-out */
  easeOut: string;
}

/** A CSS time ("450ms", "0.45s") in milliseconds; NaN when it is not one. */
export function parseTime(v: string): number {
  const m = /^\s*(-?[\d.]+)\s*(ms|s)\s*$/i.exec(v);
  if (!m) return NaN;
  return m[2].toLowerCase() === 's' ? parseFloat(m[1]) * 1000 : parseFloat(m[1]);
}

/** The values in tokens.css, for code without a document (tests). */
export const DEFAULT_TOKENS: MotionTokens = { panel: 450, video: 700, fast: 150, easeOut: 'cubic-bezier(0.22, 1, 0.36, 1)' };

/** "Je video is klaar" stays this long before anything moves. */
const HOLD = 400;
/** The panels and the video start once the card is on its way out. */
const PANELS_AFTER_CARD = 300;
/** Longest fade under reduced motion. */
const CALM_FADE = 300;

const OUT = { opacity: 1 };
const GONE = { opacity: 0 };

export function handoverPlan(reduced: boolean, t: MotionTokens = DEFAULT_TOKENS): HandoverPlan {
  const moves: Move[] = [];
  if (reduced) {
    const fade = Math.min(CALM_FADE, Math.max(t.fast, CALM_FADE));
    const jumpAt = HOLD + fade;
    moves.push(
      { part: 'card-fade', delay: HOLD, duration: fade, easing: 'ease', from: OUT, to: GONE },
      { part: 'footer', delay: HOLD, duration: fade, easing: 'ease', from: OUT, to: GONE },
      { part: 'stage-out', delay: HOLD, duration: fade, easing: 'ease', from: OUT, to: GONE },
    );
    for (const part of ['stage', 'topbar', 'rail', 'inspector', 'timeline', 'tools'] as const) {
      moves.push({ part, delay: jumpAt, duration: fade, easing: 'ease', from: GONE, to: OUT });
    }
    return { moves, jumpAt, total: jumpAt + fade };
  }
  const start = HOLD + PANELS_AFTER_CARD;
  const panel = (part: HandoverPart, delay: number, duration: number, transform: string): Move =>
    ({ part, delay: start + delay, duration, easing: t.easeOut, from: { opacity: 0, transform }, to: { opacity: 1, transform: 'none' } });
  moves.push(
    { part: 'card-fade', delay: HOLD, duration: 400, easing: 'ease', from: OUT, to: GONE },
    { part: 'card-slide', delay: HOLD, duration: 500, easing: t.easeOut, from: { transform: 'none' }, to: { transform: 'translateX(24px)' } },
    { part: 'footer', delay: HOLD, duration: 400, easing: 'ease', from: OUT, to: GONE },
    { part: 'stage', delay: start, duration: t.video, easing: t.easeOut, from: {}, to: { transform: 'none' }, flip: true },
    panel('topbar', 0, t.panel, 'translateY(-24px)'),
    panel('rail', 80, t.panel, 'translateX(-32px)'),
    panel('inspector', 80, t.panel, 'translateX(32px)'),
    panel('timeline', 160, 500, 'translateY(40px)'),
    { part: 'tools', delay: start + 160, duration: 500, easing: 'ease', from: GONE, to: OUT },
  );
  return { moves, jumpAt: 0, total: Math.max(...moves.map((m) => m.delay + m.duration)) };
}

export interface Rect { x: number; y: number; width: number; height: number }

/** Her video is this much larger while Claude works than in the editor (330 px against 300 px at 1440 x 900). */
export const WORKING_SCALE = 1.1;

/** The scale of her video on the working screen: WORKING_SCALE, unless the window is too small for it next to the card. */
export function workingScale(frame: { width: number; height: number }, area: { width: number; height: number }, o: { card: number; gap: number; pad: number }): number {
  const byHeight = (area.height - 2 * o.pad) / frame.height;
  const byWidth = (area.width - 2 * o.pad - o.card - o.gap) / frame.width;
  return Math.max(0.1, Math.min(WORKING_SCALE, byHeight, byWidth));
}

/**
 * FLIP: the translate and scale that put the frame (where the editor lays it out) onto the working slot,
 * for a transform on the stage element with `transform-origin: 0 0`.
 */
export function flipTransform(frame: Rect, slot: Rect, stage: Rect): { x: number; y: number; scale: number } {
  const scale = slot.width / frame.width;
  return {
    x: slot.x - stage.x - scale * (frame.x - stage.x),
    y: slot.y - stage.y - scale * (frame.y - stage.y),
    scale,
  };
}
