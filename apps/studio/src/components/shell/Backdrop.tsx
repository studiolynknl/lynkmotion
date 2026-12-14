import { useEffect, useRef, useState } from 'react';

/** Width of the copy of her frame: the blur hides everything finer, so a tiny copy is enough. */
const COPY_WIDTH = 64;
/** At most this many copies a second. */
const INTERVAL_MS = 250;

/**
 * Her current frame, blurred and darkened, filling the window behind the editor. Copies the viewer canvas
 * into a 64 px wide canvas at most four times a second and does no work while the window is hidden.
 * Until there is a frame to copy it shows plain `bg-000`.
 */
export function Backdrop({ source }: { source: HTMLCanvasElement | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [hasFrame, setHasFrame] = useState(false);

  useEffect(() => {
    const out = ref.current;
    const ctx = out?.getContext('2d');
    if (!source || !out || !ctx) { setHasFrame(false); return; }
    let timer: ReturnType<typeof setInterval> | null = null;
    const copy = () => {
      if (document.hidden || !source.width || !source.height) return;
      const h = Math.max(1, Math.round((COPY_WIDTH * source.height) / source.width));
      if (out.width !== COPY_WIDTH) out.width = COPY_WIDTH;
      if (out.height !== h) out.height = h;
      try {
        ctx.drawImage(source, 0, 0, COPY_WIDTH, h);
        setHasFrame(true);
      } catch { /* the frame is not drawable yet */ }
    };
    const start = () => {
      if (timer !== null || document.hidden) return;
      copy();
      timer = setInterval(copy, INTERVAL_MS);
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => (document.hidden ? stop() : start());
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [source]);

  return (
    <div className="backdrop" aria-hidden data-testid="backdrop">
      <canvas ref={ref} className="backdrop-frame" hidden={!hasFrame} />
      {hasFrame && <div className="backdrop-dim" />}
    </div>
  );
}
