import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  applyOps, boundsOf, clipEnd, evaluateClip, findClip, projectDuration, toTimecode, transformValueAt,
  type Point, type Project, type VisualClip,
} from '@lynkmotion/core';
import { PreviewEngine } from '../preview/engine.ts';
import { snapToFrame, useStudio } from '../lib/store.ts';
import { dragTransform, gestureOps, handlePoints, snap, type DragStart, type Handle, type TransformValues } from '../lib/handles.ts';
import { Icon } from './Icon.tsx';
import { strings } from '../strings.ts';

/** Platform UI covers these parts of a 9:16 frame (caption bar, buttons, profile row). */
const SAFE_ZONE = { left: 0.06, right: 0.14, top: 0.08, bottom: 0.22 };

const HANDLES: Exclude<Handle, 'move'>[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w', 'rotate'];
/** Snapping works within this many screen pixels. */
const SNAP_PX = 6;

interface Gesture {
  clipId: string;
  handle: Handle;
  from: Point;
  start: DragStart;
  /** Clip-local time the gesture writes keyframes at. */
  localTime: number;
  /** Bounds of the clip's box when the gesture started (for snapping moves). */
  bounds: { x: number; y: number; width: number; height: number };
  moved: boolean;
  values: TransformValues;
  guides: { x?: number; y?: number };
}

/** The selected clip's transform at timeline time `t`, plus its unscaled size from the drawn box. */
function dragStartFor(project: Project, clip: VisualClip, t: number, corners: readonly Point[]): DragStart {
  const lt = t - clip.start;
  const node = evaluateClip(project, clip, t);
  const v = (k: 'x' | 'y' | 'scale' | 'scaleX' | 'scaleY' | 'rotation') => transformValueAt(project, clip, k, lt);
  const w = Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y) / (Math.abs(node.scaleX) || 1);
  const h = Math.hypot(corners[3].x - corners[0].x, corners[3].y - corners[0].y) / (Math.abs(node.scaleY) || 1);
  return { x: v('x'), y: v('y'), scale: v('scale'), scaleX: v('scaleX'), scaleY: v('scaleY'), rotation: v('rotation'), anchorX: clip.transform.anchorX, anchorY: clip.transform.anchorY, w, h };
}

export function Viewer() {
  const project = useStudio((s) => s.project)!;
  const analysis = useStudio((s) => s.analysis);
  const fonts = useStudio((s) => s.fonts);
  const time = useStudio((s) => s.time);
  const playing = useStudio((s) => s.playing);
  const selection = useStudio((s) => s.selection);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [safe, setSafe] = useState(true);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const [dragProject, setDragProject] = useState<Project | null>(null);
  const [, force] = useState(0);
  const shown = dragProject ?? project;
  const { width: W, height: H, fps } = project.settings;
  const duration = projectDuration(project);

  useEffect(() => {
    engineRef.current = new PreviewEngine(canvasRef.current!);
    return () => engineRef.current?.dispose();
  }, []);

  // Fit the frame into the available space.
  useLayoutEffect(() => {
    const el = wrapRef.current!;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      const k = Math.min((r.width - 32) / W, (r.height - 32) / H);
      setBox({ w: Math.max(1, Math.floor(W * k)), h: Math.max(1, Math.floor(H * k)) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [W, H]);

  // Render paused frames whenever something changes.
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || playing) return;
    let cancelled = false;
    (async () => {
      await engine.setProject(shown, analysis, fonts);
      if (cancelled) return;
      engine.resize(box.w, box.h, window.devicePixelRatio || 1);
      await engine.render(time, false);
      if (!cancelled) force((n) => n + 1);
    })();
    return () => { cancelled = true; };
  }, [shown, analysis, fonts, time, playing, box]);

  // Playback clock.
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !playing) return;
    let raf = 0;
    let last = performance.now();
    let t = useStudio.getState().time;
    let stopped = false;
    void engine.setProject(project, analysis, fonts).then(() => engine.resize(box.w, box.h, window.devicePixelRatio || 1));
    const tick = (now: number) => {
      if (stopped) return;
      t += (now - last) / 1000;
      last = now;
      if (t >= duration) {
        useStudio.getState().setPlaying(false);
        useStudio.getState().setTime(snapToFrame(duration));
        return;
      }
      useStudio.setState({ time: t });
      void engine.render(t, true);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      engine.pauseAll();
      useStudio.setState({ time: snapToFrame(useStudio.getState().time) });
    };
  }, [playing]); // eslint-disable-line react-hooks/exhaustive-deps

  const toProject = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
  };
  /** Project pixels per screen pixel. */
  const perPx = () => W / Math.max(1, canvasRef.current?.getBoundingClientRect().width ?? box.w);

  /** The clip under the playhead that a gesture may change, or a reason it may not. */
  const editable = (clipId: string): { clip: VisualClip } | { reason: string } | null => {
    const f = findClip(project, clipId);
    if (!f || f.clip.type === 'audio') return null;
    if (f.track.locked) return { reason: strings.viewer.locked };
    if (time < f.clip.start - 1e-6 || time >= clipEnd(f.clip) - 1e-6) return { reason: strings.viewer.outsideClip };
    return { clip: f.clip };
  };
  const notice = (message: string) => useStudio.setState({ error: { message, at: Date.now() } });

  const begin = (e: React.PointerEvent, clipId: string, handle: Handle) => {
    const engine = engineRef.current;
    const drawn = engine?.compositor.boxes.find((b) => b.clipId === clipId);
    const ok = editable(clipId);
    if (!drawn || !ok) return;
    if ('reason' in ok) { notice(ok.reason); return; }
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    stageRef.current?.focus({ preventScroll: true });
    setGesture({
      clipId, handle, from: toProject(e), start: dragStartFor(project, ok.clip, time, drawn.corners), localTime: snapToFrame(time - ok.clip.start),
      bounds: boundsOf(drawn.corners), moved: false, values: {}, guides: {},
    });
  };

  const onCanvasPointerDown = (e: React.PointerEvent) => {
    const engine = engineRef.current;
    if (!engine) return;
    stageRef.current?.focus({ preventScroll: true });
    const p = toProject(e);
    const hit = engine.compositor.hitTest(p.x, p.y);
    if (!hit) {
      useStudio.getState().select([]);
      return;
    }
    useStudio.getState().select([hit.clipId]);
    begin(e, hit.clipId, 'move');
  };

  /** Lines a moved box snaps to: frame, safe zone, viewports and other visible clips. */
  const snapTargets = (clipId: string) => {
    const xs = [0, W / 2, W];
    const ys = [0, H / 2, H];
    if (safe && H > W) {
      xs.push(W * SAFE_ZONE.left, W * (1 - SAFE_ZONE.right));
      ys.push(H * SAFE_ZONE.top, H * (1 - SAFE_ZONE.bottom));
    }
    const vp = findClip(project, clipId)?.clip;
    if (vp && 'viewport' in vp && vp.viewport) {
      const v = vp.viewport;
      xs.push(v.x, v.x + v.width / 2, v.x + v.width);
      ys.push(v.y, v.y + v.height / 2, v.y + v.height);
    }
    for (const b of engineRef.current?.compositor.boxes ?? []) {
      if (b.clipId === clipId) continue;
      const r = boundsOf(b.corners);
      xs.push(r.x, r.x + r.width / 2, r.x + r.width);
      ys.push(r.y, r.y + r.height / 2, r.y + r.height);
    }
    return { x: xs, y: ys };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture;
    if (!g) return;
    const p = toProject(e);
    if (!g.moved && Math.hypot(p.x - g.from.x, p.y - g.from.y) < 3 * perPx()) return;
    let values = dragTransform(g.start, g.handle, g.from, p, { shift: e.shiftKey, alt: e.altKey });
    let guides: Gesture['guides'] = {};
    if (g.handle === 'move' && !(e.ctrlKey || e.metaKey)) {
      const dx = values.x! - g.start.x;
      const dy = values.y! - g.start.y;
      const moved = { ...g.bounds, x: g.bounds.x + dx, y: g.bounds.y + dy };
      const sn = snap(moved, snapTargets(g.clipId), SNAP_PX * perPx());
      values = { x: values.x! + sn.dx, y: values.y! + sn.dy };
      guides = sn.guides;
    }
    const clip = findClip(project, g.clipId)?.clip;
    if (!clip || !('transform' in clip)) return;
    const preview = applyOps(project, gestureOps(clip, values, g.localTime) as never);
    setGesture({ ...g, moved: true, values, guides });
    if (preview.ok) setDragProject(preview.project);
  };

  const onPointerUp = async () => {
    const g = gesture;
    if (!g) return;
    setGesture(null);
    const clip = findClip(project, g.clipId)?.clip;
    if (g.moved && clip && 'transform' in clip) {
      const values: TransformValues = { ...g.values };
      if (values.x !== undefined) values.x = Math.round(values.x * 10) / 10;
      if (values.y !== undefined) values.y = Math.round(values.y * 10) / 10;
      const ops = gestureOps(clip, values, g.localTime);
      if (ops.length) await useStudio.getState().apply(ops);
    }
    setDragProject(null);
  };

  /** Arrow keys nudge the selected clip by 1 project pixel (Shift: 10) while the viewer has focus. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!dir || selection.length !== 1 || e.metaKey || e.ctrlKey || e.altKey) return;
    const ok = editable(selection[0]);
    if (!ok) return;
    e.preventDefault();
    e.stopPropagation();
    if ('reason' in ok) { notice(ok.reason); return; }
    const lt = snapToFrame(time - ok.clip.start);
    const step = e.shiftKey ? 10 : 1;
    const values: TransformValues = dir[0] ? { x: transformValueAt(project, ok.clip, 'x', lt) + dir[0] * step } : { y: transformValueAt(project, ok.clip, 'y', lt) + dir[1] * step };
    void useStudio.getState().apply(gestureOps(ok.clip, values, lt));
  };

  const engine = engineRef.current;
  const selBoxes = engine ? engine.compositor.boxes.filter((b) => selection.includes(b.clipId)) : [];
  const vertical = H > W;
  const k = perPx();
  const single = selBoxes.length === 1 && selection.length === 1 ? selBoxes[0] : null;
  const handles = single && !playing ? handlePoints(single.corners, 28 * k) : null;

  return (
    <section className="viewer">
      <div className="viewer-stage" ref={(el) => { wrapRef.current = el; stageRef.current = el; }} tabIndex={0} data-testid="viewer-stage" onKeyDown={onKeyDown}>
        <div className="frame" style={{ width: box.w, height: box.h }} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
          <canvas ref={canvasRef} data-testid="viewer-canvas" style={{ width: box.w, height: box.h }} onPointerDown={onCanvasPointerDown} />
          <svg className="overlay" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
            {safe && vertical && (
              <rect className="safe" x={W * SAFE_ZONE.left} y={H * SAFE_ZONE.top} width={W * (1 - SAFE_ZONE.left - SAFE_ZONE.right)} height={H * (1 - SAFE_ZONE.top - SAFE_ZONE.bottom)} />
            )}
            {selBoxes.map((b) => (
              <polygon key={b.clipId} className="sel" points={b.corners.map((c) => `${c.x},${c.y}`).join(' ')} />
            ))}
            {gesture?.guides.x !== undefined && <line className="guide" x1={gesture.guides.x} x2={gesture.guides.x} y1={-H} y2={2 * H} />}
            {gesture?.guides.y !== undefined && <line className="guide" y1={gesture.guides.y} y2={gesture.guides.y} x1={-W} x2={2 * W} />}
            {single && handles && (
              <g data-testid="handles">
                <line className="rotate-stem" x1={(single.corners[0].x + single.corners[1].x) / 2} y1={(single.corners[0].y + single.corners[1].y) / 2} x2={handles.rotate.x} y2={handles.rotate.y} />
                {HANDLES.map((h) => (
                  h === 'rotate'
                    ? <circle key={h} className="handle rotate" data-testid="handle-rotate" cx={handles.rotate.x} cy={handles.rotate.y} r={5 * k} onPointerDown={(e) => begin(e, single.clipId, 'rotate')} />
                    : <rect key={h} className={`handle h-${h}`} data-testid={`handle-${h}`} x={handles[h].x - 4.5 * k} y={handles[h].y - 4.5 * k} width={9 * k} height={9 * k} onPointerDown={(e) => begin(e, single.clipId, h)} />
                ))}
              </g>
            )}
          </svg>
        </div>
      </div>
      <div className="transport">
        <div className="transport-left">
          <button className={`chip ${safe ? 'on' : ''}`} onClick={() => setSafe(!safe)} title={strings.viewer.safeZoneHint}>{strings.viewer.safeZone}</button>
        </div>
        <div className="transport-buttons">
          <button className="icon-btn" title={strings.viewer.toStart} onClick={() => useStudio.getState().setTime(0)}><Icon name="start" /></button>
          <button className="icon-btn" title={strings.viewer.prevFrame} onClick={() => useStudio.getState().setTime(snapToFrame(time - 1 / fps))}><Icon name="stepBack" /></button>
          <button className="icon-btn play" title={strings.viewer.play} data-testid="play" onClick={() => useStudio.getState().togglePlay()}><Icon name={playing ? 'pause' : 'play'} /></button>
          <button className="icon-btn" title={strings.viewer.nextFrame} onClick={() => useStudio.getState().setTime(snapToFrame(time + 1 / fps))}><Icon name="stepFwd" /></button>
          <button className="icon-btn" title={strings.viewer.toEnd} onClick={() => useStudio.getState().setTime(duration)}><Icon name="end" /></button>
        </div>
        <div className="timecode mono" data-testid="timecode">
          <span className="now">{toTimecode(time, fps)}</span>
          <span className="dim"> / {toTimecode(duration, fps)}</span>
        </div>
      </div>
    </section>
  );
}
