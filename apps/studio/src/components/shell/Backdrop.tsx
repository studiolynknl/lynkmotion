import { useEffect, useRef, useState } from 'react';

/** Width of the copy of her frame: the blur hides everything finer, so a tiny copy is enough. */
const COPY_WIDTH = 64;
/** At most one copy in this many milliseconds. */
const INTERVAL_MS = 250;
/** The viewer dispatches this on its canvas each time it has drawn a new frame. */
export const FRAME_EVENT = 'lynk:frame';

/**
 * Her current frame, blurred and darkened, filling the window behind the editor. Copies the viewer canvas
 * into a 64 px wide canvas only when the viewer drew a new frame, at most four times a second, and not
 * while the window is hidden (it catches up when the window shows again). Until there is a frame to
 * copy it shows plain `bg-000`.
 */
export function Backdrop({ source }: { source: HTMLCanvasElement | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [hasFrame, setHasFrame] = useState(false);

  useEffect(() => {
    const out = ref.current;
    const ctx = out?.getContext('2d');
    if (!source || !out || !ctx) { setHasFrame(false); return; }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dirty = true;
    let last = -Infinity;
    const copy = () => {
      if (!source.width || !source.height) return;
      const h = Math.max(1, Math.round((COPY_WIDTH * source.height) / source.width));
      if (out.width !== COPY_WIDTH) out.width = COPY_WIDTH;
      if (out.height !== h) out.height = h;
      try {
        ctx.drawImage(source, 0, 0, COPY_WIDTH, h);
        dirty = false;
        last = performance.now();
        setHasFrame(true);
      } catch { /* the frame is not drawable yet */ }
    };
    const schedule = () => {
      if (!dirty || timer !== null || document.hidden) return;
      timer = setTimeout(() => { timer = null; if (!document.hidden) copy(); }, Math.max(0, last + INTERVAL_MS - performance.now()));
    };
    const onFrame = () => { dirty = true; schedule(); };
    source.addEventListener(FRAME_EVENT, onFrame);
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      if (timer !== null) clearTimeout(timer);
      source.removeEventListener(FRAME_EVENT, onFrame);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [source]);

  return (
    <div className="backdrop" aria-hidden data-testid="backdrop">
      <canvas ref={ref} className="backdrop-frame" hidden={!hasFrame} />
      {hasFrame && <div className="backdrop-dim" />}
    </div>
  );
}
