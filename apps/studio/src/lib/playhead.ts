/**
 * The live playhead time, outside zustand. While playing, the viewer's clock writes it every animation
 * frame; the store's `time` changes only on pause, seek and scrub (the store copies every change of its
 * `time` here, so when paused both agree). Read `playhead.get()` wherever an action needs "now": while
 * playing, the store's `time` is where playback started.
 *
 * The clock also publishes its motion: the position and moment it last started from and the rate it runs
 * at, so a part can move with it without a write every frame (the timeline's playhead line is a
 * compositor animation anchored to it). Null when the clock is not running.
 */
type Listener = (t: number) => void;

/** The clock's position at `performance.now()` time T is `from + rate * (T - at) / 1000`. */
export interface Motion {
  /** Timeline seconds at `at`. */
  readonly from: number;
  /** `performance.now()` milliseconds (the time base of animation frames and document.timeline). */
  readonly at: number;
  /** Timeline seconds per second: 1 is normal playback, 0 holds, negative plays backwards. */
  readonly rate: number;
}

interface Sub {
  fn: Listener;
  /** Minimum milliseconds between calls (0: every change). */
  gap: number;
  last: number;
  timer: ReturnType<typeof setTimeout> | null;
}

let current = 0;
const subs = new Set<Sub>();
let motion: Motion | null = null;
const motionSubs = new Set<() => void>();

function call(sub: Sub) {
  sub.last = performance.now();
  sub.fn(current);
}

export const playhead = {
  get(): number {
    return current;
  },
  set(t: number) {
    if (t === current) return;
    current = t;
    for (const sub of subs) {
      if (!sub.gap) { sub.fn(t); continue; }
      if (sub.timer !== null) continue;
      const wait = sub.last + sub.gap - performance.now();
      if (wait <= 0) call(sub);
      // The last change always arrives, at most `gap` ms late.
      else sub.timer = setTimeout(() => { sub.timer = null; if (subs.has(sub)) call(sub); }, wait);
    }
  },
  /** The clock's motion, or null when it is not running. */
  motion(): Motion | null {
    return motion;
  },
  /** Called by the clock on every start, stop, stall and rate change. */
  setMotion(m: Motion | null) {
    if (m === motion) return;
    motion = m;
    for (const fn of motionSubs) fn();
  },
  subscribeMotion(fn: () => void): () => void {
    motionSubs.add(fn);
    return () => { motionSubs.delete(fn); };
  },
  /** Call `fn` with the time on every change, or at most `hz` times per second (the last change always arrives). */
  subscribe(fn: Listener, opts: { hz?: number } = {}): () => void {
    const sub: Sub = { fn, gap: opts.hz && opts.hz > 0 ? 1000 / opts.hz : 0, last: -Infinity, timer: null };
    subs.add(sub);
    return () => {
      subs.delete(sub);
      if (sub.timer !== null) clearTimeout(sub.timer);
    };
  },
};
