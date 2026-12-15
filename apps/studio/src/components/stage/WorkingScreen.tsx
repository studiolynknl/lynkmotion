import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { flipTransform, workingScale } from '../../lib/handover.ts';
import { useStudio } from '../../lib/store.ts';
import { useStrings } from '../../strings/index.ts';
import { ProgressCard } from './ProgressCard.tsx';
import './stage.css';

/** The editor's stage element and the frame in it, inside the app root. */
export function stageParts(root: HTMLElement | null) {
  const stage = root?.querySelector<HTMLElement>('[data-testid=viewer-stage]') ?? null;
  const frame = stage?.querySelector<HTMLElement>('.frame') ?? null;
  return { stage, frame };
}

/** Take the working placement off the stage. */
export function clearStagePlacement(stage: HTMLElement | null) {
  if (!stage) return;
  stage.style.transform = '';
  stage.style.transformOrigin = '';
}

/**
 * Keep her video in its working place: the editor lays the stage out as always (the same Viewer, so the
 * preview never reloads), and a FLIP transform on the stage element moves the frame onto the slot next to
 * the progress card. The handover later animates that transform back to none. Measured before paint and
 * again whenever the frame, the stage or the window changes size.
 */
function useWorkingPlacement(layoutRef: RefObject<HTMLDivElement | null>, slotRef: RefObject<HTMLDivElement | null>, active: boolean) {
  useLayoutEffect(() => {
    if (!active) return;
    // From our own element: on the commit that mounts this screen the app's ref is not attached yet.
    const layout = layoutRef.current;
    const { stage, frame } = stageParts(layout?.closest<HTMLElement>('.app') ?? null);
    const slot = slotRef.current;
    const card = layout?.querySelector<HTMLElement>('[data-testid=progress-card]');
    if (!stage || !frame || !layout || !slot || !card) return;
    const place = () => {
      stage.style.transform = 'none';
      const f = frame.getBoundingClientRect();
      const st = stage.getBoundingClientRect();
      if (f.width <= 1 || f.height <= 1) return;
      const cs = getComputedStyle(layout);
      const area = {
        width: layout.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
        height: layout.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
      };
      const k = workingScale(f, area, { card: card.offsetWidth, gap: parseFloat(cs.columnGap) || 0, pad: 0 });
      slot.style.width = `${f.width * k}px`;
      slot.style.height = `${f.height * k}px`;
      const t = flipTransform(f, slot.getBoundingClientRect(), st);
      stage.style.transformOrigin = '0 0';
      stage.style.transform = `translate(${t.x}px, ${t.y}px) scale(${t.scale})`;
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(frame);
    ro.observe(stage);
    ro.observe(layout);
    return () => ro.disconnect();
  }, [active, layoutRef, slotRef]);

  // Leaving the working screen (she skipped, or the handover finished): the stage is the editor's again.
  useEffect(() => {
    const app = layoutRef.current?.closest<HTMLElement>('.app') ?? null;
    return () => clearStagePlacement(stageParts(app).stage);
  }, [layoutRef]);
}

/**
 * Screen 03, "Claude bewerkt je video": only her video and the progress card, a line that she can leave the
 * window open, and the quiet "Toch zelf bewerken" that opens the editor without stopping Claude. Drawn over
 * the editor, whose panels are hidden meanwhile. During the handover it stays until the card has gone.
 */
export function WorkingScreen({ handover = false }: { handover?: boolean }) {
  const s = useStrings();
  const progress = useStudio((x) => x.progress);
  const stoppedAt = useStudio((x) => x.stoppedAt);
  const skipToEditor = useStudio((x) => x.skipToEditor);
  const layoutRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  useWorkingPlacement(layoutRef, slotRef, !handover);
  return (
    <div className={`working ${handover ? 'is-leaving' : ''}`} data-testid="working-screen">
      <div className="working-layout" ref={layoutRef}>
        <div className="working-slot" ref={slotRef} aria-hidden />
        <ProgressCard progress={progress} finished={handover && !stoppedAt} stoppedAt={handover ? stoppedAt : null} />
      </div>
      <div className="working-foot" data-handover="footer">
        <p className="t-label">{s.stage.working.footer}</p>
        <button type="button" className="link-btn t-label" onClick={skipToEditor} disabled={handover} data-testid="skip-to-editor">
          {s.stage.working.skip}
        </button>
      </div>
    </div>
  );
}
