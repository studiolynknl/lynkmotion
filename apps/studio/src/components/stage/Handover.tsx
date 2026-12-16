import { useLayoutEffect, useRef } from 'react';
import { cssVar } from '../../lib/cssVar.ts';
import { DEFAULT_TOKENS, handoverPlan, parseTime, type HandoverPart, type Move, type MotionTokens } from '../../lib/handover.ts';
import { useReducedMotion } from '../../lib/motion.ts';
import { useStudio } from '../../lib/store.ts';
import { clearStagePlacement, stageParts } from './WorkingScreen.tsx';

/** A duration token in ms (the browser may give "0.45s" for "450ms"). */
const ms = (name: string, fallback: number) => {
  const v = parseTime(cssVar(name));
  return Number.isFinite(v) ? v : fallback;
};

function motionTokens(): MotionTokens {
  return {
    panel: ms('--duration-panel', DEFAULT_TOKENS.panel),
    video: ms('--duration-video', DEFAULT_TOKENS.video),
    fast: ms('--duration-fast', DEFAULT_TOKENS.fast),
    easeOut: cssVar('--ease-out', DEFAULT_TOKENS.easeOut),
  };
}

/** How long after the plan's end the editor opens even if an animation has not reported that it finished. */
const SAFETY_MS = 500;

/** Where each part of the plan is in the DOM. */
const SELECTOR: Record<HandoverPart, string> = {
  // the progress card, or the chat beside her video while the in-app assistant worked
  'card-fade': '[data-handover=card]',
  'card-slide': '[data-handover=card]',
  footer: '[data-handover=footer]',
  'stage-out': '[data-testid=viewer-stage]',
  stage: '[data-testid=viewer-stage]',
  topbar: '[data-panel=topbar]',
  // the editor's chat panel comes in with the rail it sits next to
  rail: '[data-panel=rail], [data-panel=chat]',
  inspector: '[data-panel=inspector]',
  timeline: '[data-panel=timeline]',
  tools: '[data-panel=tools]',
};

/**
 * Screen 04: one animated transition from the working screen into the editor, then finishHandover().
 * Plays lib/handover.ts with the Web Animations API on the real panels: the progress card leaves, her
 * video moves from its working place into the stage (FLIP: from the stage's working transform to none),
 * and the editor's panels come in around it. Under reduced motion everything only fades. Renders only a
 * hidden marker, to find the app from.
 */
export function Handover() {
  const finishHandover = useStudio((x) => x.finishHandover);
  const reduced = useReducedMotion();
  const marker = useRef<HTMLSpanElement>(null);

  // Before paint: the panels must not flash in before their animations hold them back.
  useLayoutEffect(() => {
    // From our own element: on a commit that switches trees (waiting -> handover) the app's ref is not attached yet.
    const app = marker.current?.closest<HTMLElement>('.app') ?? null;
    const plan = handoverPlan(reduced, motionTokens());
    const { stage } = stageParts(app);
    const working = stage?.style.transform && stage.style.transform !== 'none' ? stage.style.transform : null;
    const anims: Animation[] = [];
    // Taken when each animation starts: after cancel() an animation hands out a new promise that never settles.
    const finished: Promise<unknown>[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    let stageOut: Animation | null = null;

    const play = (m: Move, keyframes: Keyframe[] = [m.from as Keyframe, m.to as Keyframe], delay = m.delay) => {
      const leaving = m.to.opacity === 0 || m.part === 'card-slide';
      for (const el of app?.querySelectorAll<HTMLElement>(SELECTOR[m.part]) ?? []) {
        const a = el.animate(keyframes, { delay, duration: m.duration, easing: m.easing, fill: leaving ? 'forwards' : 'backwards' });
        anims.push(a);
        finished.push(a.finished);
        if (m.part === 'stage-out') stageOut = a;
      }
    };

    for (const m of plan.moves) {
      if (m.part !== 'stage') { play(m); continue; }
      if (m.flip) {
        // The video moves: from where it stood while Claude worked into the editor stage.
        if (stage && working) {
          stage.style.transform = '';
          play(m, [{ transform: working }, { transform: 'none' }]);
        }
        continue;
      }
      // Calm: it fades out where it is, takes its editor place while invisible, and fades in there.
      timers.push(setTimeout(() => {
        stageOut?.cancel();
        clearStagePlacement(stage);
        play(m, undefined, 0);
      }, m.delay));
    }

    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      clearStagePlacement(stage);
      finishHandover();
    };
    timers.push(setTimeout(() => {
      void Promise.allSettled(finished).then(end);
    }, plan.total));
    // Never strand her in the handover: if an animation is held up (paused, or the window stopped drawing), open the editor anyway.
    timers.push(setTimeout(end, plan.total + SAFETY_MS));

    return () => {
      for (const t of timers) clearTimeout(t);
      if (!done) for (const a of anims) a.cancel();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- runs once per handover

  return <span ref={marker} hidden />;
}
