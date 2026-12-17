import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { flipTransform, workingScale } from '../../lib/handover.ts';
import { useStudio } from '../../lib/store.ts';
import { actorName } from '../../lib/aiApps.ts';
import { useStrings } from '../../strings/index.ts';
import { ChatPanel } from '../chat/ChatPanel.tsx';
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
 * the progress card or the chat. The handover later animates that transform back to none. Measured before
 * paint and again whenever the frame, the stage or the window changes size, or the card becomes the chat.
 */
function useWorkingPlacement(layoutRef: RefObject<HTMLDivElement | null>, slotRef: RefObject<HTMLDivElement | null>, active: boolean, side: string) {
  useLayoutEffect(() => {
    if (!active) return;
    // From our own element: on the commit that mounts this screen the app's ref is not attached yet.
    const layout = layoutRef.current;
    const { stage, frame } = stageParts(layout?.closest<HTMLElement>('.app') ?? null);
    const slot = slotRef.current;
    const card = layout?.querySelector<HTMLElement>('[data-handover=card]');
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
  }, [active, layoutRef, slotRef, side]);

  // Leaving the working screen (she skipped, or the handover finished): the stage is the editor's again.
  useEffect(() => {
    const app = layoutRef.current?.closest<HTMLElement>('.app') ?? null;
    return () => clearStagePlacement(stageParts(app).stage);
  }, [layoutRef]);
}

/**
 * The working stage, drawn over the editor, whose panels are hidden meanwhile. During the handover it
 * stays until the card (or the chat) has gone.
 * - The in-app assistant at work (R3-03, "Claude bewerkt"): her video beside the chat, where its plan
 *   shows inside its reply; the line "De editor verschijnt als Claude klaar is." and "Toch zelf bewerken",
 *   which opens the editor with the chat open while the reply goes on. Closing the chat here leaves the
 *   progress card beside her video.
 * - Another agent at work (screen 03 of round 2): her video and the progress card, and a line that she
 *   can leave the window open. The chat is for the in-app assistant only.
 */
export function WorkingScreen({ handover = false }: { handover?: boolean }) {
  const s = useStrings();
  const progress = useStudio((x) => x.progress);
  const stoppedAt = useStudio((x) => x.stoppedAt);
  const skipToEditor = useStudio((x) => x.skipToEditor);
  const byAssistant = useStudio((x) => x.workingBy === 'assistant');
  const chatOpen = useStudio((x) => x.chatOpen);
  const setChatOpen = useStudio((x) => x.setChatOpen);
  const provider = useStudio((x) => x.chatProvider);
  const aiApps = useStudio((x) => x.aiApps);
  const name = actorName(byAssistant ? 'assistant' : 'mcp', aiApps, provider, s);
  const withChat = byAssistant && chatOpen;
  const layoutRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  useWorkingPlacement(layoutRef, slotRef, !handover, withChat ? 'chat' : 'card');
  return (
    <div className={`working ${handover ? 'is-leaving' : ''}`} data-testid="working-screen">
      <div className="working-layout" ref={layoutRef}>
        <div className="working-slot" ref={slotRef} aria-hidden />
        {withChat
          ? <ChatPanel mode="working" onClose={() => setChatOpen(false)} leaving={handover} />
          : <ProgressCard progress={progress} finished={handover && !stoppedAt} stoppedAt={handover ? stoppedAt : null} name={name} />}
      </div>
      <div className="working-foot" data-handover="footer">
        <p className="t-label">{byAssistant ? s.chat.footer(name) : s.stage.working.footer(name)}</p>
        <button type="button" className="link-btn t-label" onClick={skipToEditor} disabled={handover} data-testid="skip-to-editor">
          {s.stage.working.skip}
        </button>
      </div>
    </div>
  );
}
