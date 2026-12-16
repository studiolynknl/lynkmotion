import { useEffect, useRef, useState } from 'react';
import { cssVar } from '../../lib/cssVar.ts';
import { copyBlur, edgePad, footageFilter, footageLook } from '../../lib/backdrop.ts';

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
 *
 * The copy is blurred (`--blur-footage`) and desaturated (`--saturate-footage`) once, in the canvas, with its
 * edges extended so they stay opaque; the compositor only scales it. Where a canvas cannot filter what it
 * draws, or a token is not a value it can read, the plain copy gets the same look as a CSS filter instead.
 */
export function Backdrop({ source }: { source: HTMLCanvasElement | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [cssBlur, setCssBlur] = useState(false);

  useEffect(() => {
    const out = ref.current;
    const ctx = out?.getContext('2d');
    if (!source || !out || !ctx) { setHasFrame(false); return; }
    // The plain copy, and the copy with its edges extended, that the blur reads.
    const small = document.createElement('canvas');
    const smallCtx = small.getContext('2d');
    const pad = document.createElement('canvas');
    const padCtx = pad.getContext('2d');
    const canvasFilters = 'filter' in ctx && !!smallCtx && !!padCtx;
    let inCanvas = canvasFilters;
    setCssBlur(!inCanvas);
    let hasCopy = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dirty = true;
    let last = -Infinity;

    /** Blur the copy into the frame at the frame's size. While the frame has no size yet, the resize observer calls again. */
    const blur = () => {
      if (!inCanvas || !hasCopy || !smallCtx || !padCtx) return;
      const look = footageLook(canvasFilters, cssVar('--blur-footage'), cssVar('--saturate-footage'));
      if (!look) {
        // a token the canvas cannot read: the CSS filter class reads it, on the plain copy from now on
        inCanvas = false;
        resize?.disconnect();
        setCssBlur(true);
        out.width = small.width;
        out.height = small.height;
        ctx.drawImage(small, 0, 0);
        return;
      }
      if (!out.clientWidth || !out.clientHeight) return;
      const { width: w, height: h } = small;
      const r = copyBlur(look.blurPx, { width: out.clientWidth, height: out.clientHeight }, small);
      const e = edgePad(r);
      pad.width = w + 2 * e;
      pad.height = h + 2 * e;
      padCtx.imageSmoothingEnabled = false;
      padCtx.drawImage(small, e, e);
      // The outer rows and columns stretched outwards, the corner pixels into the corners.
      padCtx.drawImage(small, 0, 0, w, 1, e, 0, w, e);
      padCtx.drawImage(small, 0, h - 1, w, 1, e, e + h, w, e);
      padCtx.drawImage(small, 0, 0, 1, h, 0, e, e, h);
      padCtx.drawImage(small, w - 1, 0, 1, h, e + w, e, e, h);
      padCtx.drawImage(small, 0, 0, 1, 1, 0, 0, e, e);
      padCtx.drawImage(small, w - 1, 0, 1, 1, e + w, 0, e, e);
      padCtx.drawImage(small, 0, h - 1, 1, 1, 0, e + h, e, e);
      padCtx.drawImage(small, w - 1, h - 1, 1, 1, e + w, e + h, e, e);
      if (out.width !== w) out.width = w;
      if (out.height !== h) out.height = h;
      ctx.clearRect(0, 0, w, h);
      ctx.filter = footageFilter(r, look.saturate);
      ctx.drawImage(pad, -e, -e);
      ctx.filter = 'none';
    };
    const copy = () => {
      if (!source.width || !source.height) return;
      const h = Math.max(1, Math.round((COPY_WIDTH * source.height) / source.width));
      const target = inCanvas ? small : out;
      const resized = target.width !== COPY_WIDTH || target.height !== h;
      if (target.width !== COPY_WIDTH) target.width = COPY_WIDTH;
      if (target.height !== h) target.height = h;
      try {
        (inCanvas ? smallCtx! : ctx).drawImage(source, 0, 0, COPY_WIDTH, h);
        dirty = false;
        last = performance.now();
        if (inCanvas) { hasCopy = true; blur(); }
        setHasFrame(true);
      } catch {
        // the frame is not drawable yet
        if (resized) hasCopy = false;
      }
    };
    const schedule = () => {
      if (!dirty || timer !== null || document.hidden) return;
      timer = setTimeout(() => { timer = null; if (!document.hidden) copy(); }, Math.max(0, last + INTERVAL_MS - performance.now()));
    };
    const onFrame = () => { dirty = true; schedule(); };
    // The blur radius follows the frame's size: blur again when it changes, and when it first shows.
    const resize = inCanvas ? new ResizeObserver(blur) : null;
    resize?.observe(out);
    source.addEventListener(FRAME_EVENT, onFrame);
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      if (timer !== null) clearTimeout(timer);
      resize?.disconnect();
      source.removeEventListener(FRAME_EVENT, onFrame);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [source]);

  return (
    <div className="backdrop" aria-hidden data-testid="backdrop">
      <canvas ref={ref} className={cssBlur ? 'backdrop-frame backdrop-frame-css' : 'backdrop-frame'} hidden={!hasFrame} />
      {hasFrame && <div className="backdrop-dim" />}
    </div>
  );
}
