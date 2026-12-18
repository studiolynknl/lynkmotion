import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { setSafeZones, useSafeZones } from '../lib/prefs.ts';
import {
  applyOps, boundsOf, clipEnd, clipViewport, coverage, evaluateClip, findClip, nodeBox, projectDuration, sizeFor, sourceDisplaySize,
  transformValueAt, type ImageClip, type Point, type Project, type Rect, type VideoClip, type VisualClip,
} from '@lynkmotion/core';
import { playhead, type Motion } from '../lib/playhead.ts';
import { PreviewEngine } from '../preview/engine.ts';
import { modKey } from '../lib/platform.ts';
import { previewEnvelopes, setPreviewGainHook, snapToFrame, useStudio } from '../lib/store.ts';
import { cropDrag, dragTransform, gestureOps, handlePoints, panClamp, snap, type CropStart, type DragStart, type Handle, type TransformValues } from '../lib/handles.ts';
import { useStrings } from '../strings/index.ts';
import { NoteBubble } from './Notes.tsx';
import { FRAME_EVENT } from './shell/Backdrop.tsx';

/** Platform UI covers these parts of a 9:16 frame (caption bar, buttons, profile row). */
const SAFE_ZONE = { left: 0.06, right: 0.14, top: 0.08, bottom: 0.22 };

const HANDLES: Exclude<Handle, 'move'>[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w', 'rotate'];
/** Snapping works within this many screen pixels. */
const SNAP_PX = 6;

/** Viewer zoom: fit the frame into the stage, or project pixels per screen pixel. */
export type ViewZoom = 'fit' | 0.5 | 1 | 2;
const ZOOMS: ViewZoom[] = ['fit', 0.5, 1, 2];
/** Ctrl+wheel needs this much scrolling for one zoom step (trackpad pinches send many small deltas). */
const WHEEL_STEP = 40;

type CropHandle = Exclude<Handle, 'move' | 'rotate'>;
type Croppable = VideoClip | ImageClip;
const croppable = (c: VisualClip | undefined): c is Croppable => !!c && (c.type === 'video' || c.type === 'image') && c.fit !== 'fill';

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
  /**
   * Set for a move of a clip that covers its viewport at rest: the move stops where it would
   * uncover it. `bounds` is the box without animation presets, so an intro's extra zoom does not count.
   */
  clamp?: { viewport: Rect; bounds: Rect };
  /** Set in crop mode for edge and corner handles. */
  crop?: CropStart;
  ops?: Record<string, unknown>[];
}

/** Crop, scale and position ops for a crop gesture (transform values go to keyframes where the clip has them). */
function cropOps(clip: Croppable, r: ReturnType<typeof cropDrag>, localTime: number): Record<string, unknown>[] {
  return [{ op: 'clip.update', id: clip.id, set: { crop: r.crop } }, ...gestureOps(clip, { x: r.x, y: r.y, scale: r.scale }, localTime)];
}

/**
 * Box of a rectangle of the source (display pixels) where it is drawn at timeline time `t`,
 * plus the source time shown then. Null when the media has no known size.
 */
function sourceMapper(project: Project, clip: Croppable, t: number) {
  const media = project.media.find((m) => m.id === clip.mediaId);
  if (!media?.probe.width || !media.probe.height) return null;
  const src = sourceDisplaySize(media);
  const s = sizeFor(src.width, src.height, clip, clipViewport(project, clip));
  const kx = s.w / s.crop.sw;
  const ky = s.h / s.crop.sh;
  const node = evaluateClip(project, clip, t);
  const rect = (r: Rect): Point[] => {
    const w = r.width * kx;
    const h = r.height * ky;
    const ox = (r.x - s.crop.sx) * kx;
    const oy = (r.y - s.crop.sy) * ky;
    return nodeBox({ ...node, anchorX: (node.anchorX * s.w - ox) / w, anchorY: (node.anchorY * s.h - oy) / h }, w, h).corners;
  };
  return { rect, source: src, sourceTime: node.sourceTime ?? 0 };
}

/** Where the whole source of a cropped clip would be drawn, with the kept part where it is now. */
function sourceExtent(project: Project, clip: Croppable, t: number): Point[] | null {
  const m = sourceMapper(project, clip, t);
  return m ? m.rect({ x: 0, y: 0, width: m.source.width, height: m.source.height }) : null;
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

/** Where the fitted video sits in the viewer, from the viewer's top: the inspector takes the same top and height (round 3 section 3.6). */
export interface VideoFit { top: number; height: number }

export function Viewer({ onCanvas, onFit }: { onCanvas?: (canvas: HTMLCanvasElement | null) => void; onFit?: (fit: VideoFit | null) => void } = {}) {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const analysis = useStudio((s) => s.analysis);
  const denoised = useStudio((s) => s.denoised);
  const fonts = useStudio((s) => s.fonts);
  const sceneVersions = useStudio((s) => s.sceneVersions);
  /** The paused playhead (the store's time); while playing, `now` below is the frame on screen. */
  const time = useStudio((s) => s.time);
  const playing = useStudio((s) => s.playing);
  const selection = useStudio((s) => s.selection);
  /** While Claude works and during the handover her video is watch only: no clicks, drags or keys. */
  const watchOnly = useStudio((s) => s.stage !== 'editing');
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [zoom, setZoom] = useState<ViewZoom>('fit');
  /** Offset of the frame's centre from the stage's centre, in screen pixels (zoomed views only). */
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [cropMode, setCropMode] = useState(false);
  const safe = useSafeZones();
  const [faces, setFaces] = useState(false);
  const spaceRef = useRef<{ held: boolean; used: boolean }>({ held: false, used: false });
  const panRef = useRef<{ x: number; y: number; pan: { x: number; y: number } } | null>(null);
  const wheelRef = useRef(0);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const [dragProject, setDragProject] = useState<Project | null>(null);
  const [, force] = useState(0);
  /** Counts the images that loaded after a paused frame was drawn without them: each draws it again. */
  const [lateImages, setLateImages] = useState(0);
  /** While playing, the viewer renders again for each drawn frame only when it outlines something. */
  const overlayRef = useRef(false);
  overlayRef.current = selection.length > 0 || faces;
  /** The time of the frame on screen: the paused playhead, or while playing the live one. */
  const now = playing ? playhead.get() : time;
  const shown = dragProject ?? project;
  const { width: W, height: H } = project.settings;
  const duration = projectDuration(project);
  /** Read by the playback clock, which starts once per play: an edit while playing moves the end it stops at. */
  const durationRef = useRef(duration);
  durationRef.current = duration;
  // The video fits the stage with a small margin: height-driven for portrait, never overflowing.
  /** The stage has a size: until then the frame is not shown (a 0×0 stage would give a 1×1 box). */
  const measured = stage.w > 0 && stage.h > 0;
  const fitK = Math.max(1e-3, Math.min((stage.w - 16) / W, (stage.h - 16) / H));
  const box = zoom === 'fit'
    ? { w: Math.max(1, Math.floor(W * fitK)), h: Math.max(1, Math.floor(H * fitK)) }
    : { w: W * zoom, h: H * zoom };
  const view = zoom === 'fit' ? { x: 0, y: 0 } : pan;
  const frameLeft = (stage.w - box.w) / 2 + view.x;
  const frameTop = (stage.h - box.h) / 2 + view.y;
  /** The fitted frame's top and height in the stage, also while zoomed in: the inspector follows the fit, not the zoom. */
  const fitH = Math.max(1, Math.floor(H * fitK));
  const fitTop = (stage.h - fitH) / 2;
  const onFitRef = useRef(onFit);
  onFitRef.current = onFit;
  useLayoutEffect(() => {
    const el = wrapRef.current;
    onFitRef.current?.(measured && el ? { top: el.offsetTop + fitTop, height: fitH } : null);
  }, [measured, fitTop, fitH]);
  useLayoutEffect(() => () => onFitRef.current?.(null), []);
  // Read by the wheel listener, which is registered once.
  // The scale the frame is drawn at, per axis (the fitted frame is rounded to whole pixels).
  const zx = box.w / W;
  const zy = box.h / H;
  const viewRef = useRef({ zoom, zx, zy, fitK, frameLeft, frameTop, stage });
  viewRef.current = { zoom, zx, zy, fitK, frameLeft, frameTop, stage };

  useEffect(() => {
    engineRef.current = new PreviewEngine(canvasRef.current!);
    engineRef.current.onLateImage = () => setLateImages((n) => n + 1);
    setPreviewGainHook((id) => engineRef.current?.gainOf(id));
    onCanvas?.(canvasRef.current);
    return () => { onCanvas?.(null); setPreviewGainHook(null); engineRef.current?.dispose(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Track the space the frame is shown in: measured before the first paint, then on every resize.
  useLayoutEffect(() => {
    const el = wrapRef.current!;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setStage((prev) => (prev.w === r.width && prev.h === r.height ? prev : { w: r.width, h: r.height }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Crop mode belongs to one selected clip.
  const selectionKey = selection.join(',');
  useEffect(() => { setCropMode(false); }, [selectionKey]);

  /** Change the zoom so the project point under (clientX, clientY) stays there. */
  const zoomAt = (next: ViewZoom, clientX: number, clientY: number) => {
    const v = viewRef.current;
    const r = wrapRef.current!.getBoundingClientRect();
    const px = (clientX - r.left - v.frameLeft) / v.zx;
    const py = (clientY - r.top - v.frameTop) / v.zy;
    setZoom(next);
    if (next === 'fit') { setPan({ x: 0, y: 0 }); return; }
    const left = clientX - r.left - px * next;
    const top = clientY - r.top - py * next;
    setPan({ x: left - (v.stage.w - W * next) / 2, y: top - (v.stage.h - H * next) / 2 });
  };
  const zoomAtRef = useRef(zoomAt);
  zoomAtRef.current = zoomAt;

  // Ctrl/Cmd+wheel zooms at the pointer. Registered natively: React's wheel listener is passive.
  useEffect(() => {
    const el = wrapRef.current!;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      wheelRef.current += e.deltaY;
      if (Math.abs(wheelRef.current) < WHEEL_STEP) return;
      const dir = wheelRef.current < 0 ? 1 : -1;
      wheelRef.current = 0;
      const v = viewRef.current;
      const levels = [...ZOOMS].sort((a, b) => (a === 'fit' ? v.fitK : a) - (b === 'fit' ? v.fitK : b));
      const next = levels[Math.min(levels.length - 1, Math.max(0, levels.indexOf(v.zoom) + dir))];
      if (next !== v.zoom) zoomAtRef.current(next, e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Render paused frames whenever something changes (not before the stage has a size).
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || playing || !measured) return;
    let cancelled = false;
    (async () => {
      engine.setAudioData(previewEnvelopes(shown));
      engine.setDenoised(new Set(denoised));
      await engine.setProject(shown, analysis, fonts, sceneVersions);
      if (cancelled) return;
      engine.resize(box.w, box.h, window.devicePixelRatio || 1);
      await engine.render(time, false);
      // the time of the paused frame on the canvas, for whoever follows its frame event (the tests)
      if (!cancelled && canvasRef.current) canvasRef.current.dataset.frame = String(time);
      canvasRef.current?.dispatchEvent(new Event(FRAME_EVENT));
      if (!cancelled) force((n) => n + 1);
    })();
    return () => { cancelled = true; };
  }, [shown, analysis, denoised, fonts, sceneVersions, time, playing, box.w, box.h, measured, lateImages]);

  // While playing, every edit reaches the engine at once (no paused render): the next frame draws and
  // sounds the new project, with its envelopes and cleaned audio.
  /** The envelopes' speech regions come from the transcripts: a new transcript changes what "Zachter bij spraak" does. */
  const transcripts = useStudio((s) => s.transcripts);
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !playing) return;
    engine.setAudioData(previewEnvelopes(shown));
    engine.setDenoised(new Set(denoised));
    void engine.setProject(shown, analysis, fonts, sceneVersions).then(() => engine.resize(box.w, box.h, window.devicePixelRatio || 1));
  }, [playing, shown, analysis, transcripts, denoised, fonts, sceneVersions, box.w, box.h]);

  // Playback clock. It runs from an anchor (position, moment, rate) and publishes every new anchor, so the
  // timeline's playhead line can move with it on the compositor.
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !playing) return;
    let raf = 0;
    let stopped = false;
    let anchor: Motion = { from: useStudio.getState().time, at: performance.now(), rate: useStudio.getState().rate };
    playhead.setMotion(anchor);
    const at = (now: number) => Math.min(durationRef.current, Math.max(0, anchor.from + (anchor.rate * (now - anchor.at)) / 1000));
    // A new rate takes effect when it is set: anchor again from where the clock is at that moment.
    const offRate = useStudio.subscribe((s, prev) => {
      if (stopped || s.rate === prev.rate || s.rate === anchor.rate) return;
      const now = performance.now();
      anchor = { from: at(now), at: now, rate: s.rate };
      playhead.setMotion(anchor);
      playhead.set(anchor.from);
    });
    // The clock writes the playhead, not the store: only what shows the playhead follows it.
    const tick = (now: number) => {
      if (stopped || !useStudio.getState().playing) return;
      const rate = useStudio.getState().rate;
      if (rate !== anchor.rate) {
        anchor = { from: at(now), at: now, rate };
        playhead.setMotion(anchor);
      }
      const t = at(now);
      const end = durationRef.current;
      if ((anchor.rate > 0 && t >= end) || (anchor.rate < 0 && t <= 0)) {
        useStudio.getState().setPlaying(false);
        useStudio.getState().setTime(snapToFrame(anchor.rate > 0 ? end : 0));
        return;
      }
      playhead.set(t);
      void engine.render(t, true, anchor.rate).then(() => {
        canvasRef.current?.dispatchEvent(new Event(FRAME_EVENT));
        // The selection outline and face boxes follow the drawn frame.
        if (!stopped && overlayRef.current) force((n) => n + 1);
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      stopped = true;
      offRate();
      cancelAnimationFrame(raf);
      engine.pauseAll();
      playhead.setMotion(null);
      const t = snapToFrame(playhead.get());
      playhead.set(t);
      useStudio.setState({ time: t });
    };
  }, [playing]); // eslint-disable-line react-hooks/exhaustive-deps

  const toProject = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
  };
  /** Project pixels per screen pixel. */
  const perPx = () => W / Math.max(1, box.w);

  /** The clip under the playhead that a gesture may change, or a reason it may not. */
  const editable = (clipId: string): { clip: VisualClip } | { reason: string } | null => {
    const f = findClip(project, clipId);
    if (!f || f.clip.type === 'audio') return null;
    if (f.track.locked) return { reason: s.viewer.locked };
    const t = playhead.get();
    if (t < f.clip.start - 1e-6 || t >= clipEnd(f.clip) - 1e-6) return { reason: s.viewer.outsideClip };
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
    const t = playhead.get();
    const start = dragStartFor(project, ok.clip, t, drawn.corners);
    const g: Gesture = {
      clipId, handle, from: toProject(e), start, localTime: snapToFrame(t - ok.clip.start),
      bounds: boundsOf(drawn.corners), moved: false, values: {}, guides: {},
    };
    const clip = ok.clip;
    const upright = Math.abs(drawn.corners[0].y - drawn.corners[1].y) < 0.01;
    if (handle === 'move' && upright && (clip.type === 'video' || clip.type === 'image')) {
      const vp = clipViewport(project, clip);
      const rest = nodeBox({ ...start, scaleX: start.scale * start.scaleX, scaleY: start.scale * start.scaleY }, start.w, start.h);
      if (coverage(rest, vp).covers) g.clamp = { viewport: vp, bounds: rest.bounds };
    }
    if (cropMode && handle !== 'move' && handle !== 'rotate' && croppable(clip)) {
      const media = project.media.find((m) => m.id === clip.mediaId);
      if (!media) return;
      g.crop = {
        ...start, crop: { top: 0, right: 0, bottom: 0, left: 0, ...clip.crop }, fit: clip.fit,
        source: sourceDisplaySize(media), viewport: clipViewport(project, clip),
      };
    }
    setGesture(g);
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
    const clip = findClip(project, g.clipId)?.clip;
    if (!clip || !('transform' in clip)) return;
    if (g.crop) {
      if (!croppable(clip)) return;
      const ops = cropOps(clip, cropDrag(g.crop, g.handle as CropHandle, g.from, p), g.localTime);
      const preview = applyOps(project, ops as never);
      setGesture({ ...g, moved: true, ops });
      if (preview.ok) setDragProject(preview.project);
      return;
    }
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
    if (g.handle === 'move' && g.clamp && !e.altKey) {
      // Alt lets a filled clip go past the edge of its viewport.
      const c = panClamp(g.clamp.bounds, g.clamp.viewport, values.x! - g.start.x, values.y! - g.start.y);
      const x = g.start.x + c.dx;
      const y = g.start.y + c.dy;
      if (Math.abs(x - values.x!) > 1e-6) delete guides.x;
      if (Math.abs(y - values.y!) > 1e-6) delete guides.y;
      values = { x, y };
    }
    const preview = applyOps(project, gestureOps(clip, values, g.localTime) as never);
    setGesture({ ...g, moved: true, values, guides });
    if (preview.ok) setDragProject(preview.project);
  };

  const onPointerUp = async () => {
    const g = gesture;
    if (!g) return;
    setGesture(null);
    const clip = findClip(project, g.clipId)?.clip;
    if (g.moved && g.crop && g.ops) {
      const r = await useStudio.getState().apply(g.ops);
      const keyed = clip && 'keyframes' in clip && (['x', 'y', 'scale'] as const).some((k) => clip.keyframes[k]?.length);
      if (r && keyed) notice(s.viewer.cropKeyframes);
    } else if (g.moved && clip && 'transform' in clip) {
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
    if (e.key === ' ' && zoom !== 'fit') {
      // Hold Space and drag to pan a zoomed view; a tap still plays and pauses.
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) spaceRef.current = { held: true, used: false };
      return;
    }
    if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (canCrop) { e.stopPropagation(); setCropMode(!cropMode); }
      return;
    }
    if (e.key === 'Escape' && cropMode) { e.stopPropagation(); setCropMode(false); return; }
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!dir || selection.length !== 1 || e.metaKey || e.ctrlKey || e.altKey) return;
    const ok = editable(selection[0]);
    if (!ok) return;
    e.preventDefault();
    e.stopPropagation();
    if ('reason' in ok) { notice(ok.reason); return; }
    const lt = snapToFrame(playhead.get() - ok.clip.start);
    const step = e.shiftKey ? 10 : 1;
    const values: TransformValues = dir[0] ? { x: transformValueAt(project, ok.clip, 'x', lt) + dir[0] * step } : { y: transformValueAt(project, ok.clip, 'y', lt) + dir[1] * step };
    void useStudio.getState().apply(gestureOps(ok.clip, values, lt));
  };

  const onKeyUp = (e: React.KeyboardEvent) => {
    if (e.key !== ' ' || !spaceRef.current.held) return;
    e.preventDefault();
    const tap = !spaceRef.current.used;
    spaceRef.current = { held: false, used: false };
    if (tap) useStudio.getState().togglePlay();
  };

  const onStagePointerDown = (e: React.PointerEvent) => {
    if (!spaceRef.current.held || zoom === 'fit') return;
    e.stopPropagation();
    e.preventDefault();
    spaceRef.current.used = true;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    panRef.current = { x: e.clientX, y: e.clientY, pan };
  };
  const onStagePointerMove = (e: React.PointerEvent) => {
    const p = panRef.current;
    if (!p) return;
    setPan({ x: p.pan.x + e.clientX - p.x, y: p.pan.y + e.clientY - p.y });
  };
  const onStagePointerUp = () => { panRef.current = null; };

  const selectedClip = selection.length === 1 ? findClip(project, selection[0])?.clip : undefined;
  const canCrop = croppable(selectedClip as VisualClip | undefined);
  const cropping = cropMode && canCrop;

  const engine = engineRef.current;
  const selBoxes = engine ? engine.compositor.boxes.filter((b) => selection.includes(b.clipId)) : [];
  const vertical = H > W;
  const k = perPx();
  const single = selBoxes.length === 1 && selection.length === 1 ? selBoxes[0] : null;
  const handles = single && !playing ? handlePoints(single.corners, 28 * k) : null;
  const shownHandles = cropping ? HANDLES.filter((h) => h !== 'rotate') : HANDLES;
  const extent = cropping && single ? (() => {
    const c = findClip(shown, single.clipId)?.clip;
    return croppable(c as VisualClip | undefined) ? sourceExtent(shown, c as Croppable, now) : null;
  })() : null;
  const quad = (pts: readonly Point[]) => `M${pts.map((c) => `${c.x},${c.y}`).join('L')}Z`;

  // Detected faces at the playhead, on every visible video clip with face data.
  const faceQuads: { key: string; pts: Point[] }[] = [];
  if (faces && engine) {
    for (const b of engine.compositor.boxes) {
      const c = findClip(shown, b.clipId)?.clip;
      if (c?.type !== 'video') continue;
      const fa = analysis[c.mediaId]?.faces;
      const m = fa?.frames.length ? sourceMapper(shown, c, now) : null;
      if (!fa || !m) continue;
      let best = fa.frames[0];
      for (const f of fa.frames) if (Math.abs(f.t - m.sourceTime) < Math.abs(best.t - m.sourceTime)) best = f;
      if (Math.abs(best.t - m.sourceTime) > 1 / fa.sampleRate + 1e-6) continue;
      best.faces.forEach((f, i) => faceQuads.push({ key: `${c.id}-${i}`, pts: m.rect({ x: f.x, y: f.y, width: f.w, height: f.h }) }));
    }
  }
  const faceClip = selectedClip?.type === 'video' && analysis[selectedClip.mediaId]?.faces?.frames.length ? selectedClip : null;
  const reframe = (follow: boolean) => {
    if (!faceClip) return;
    const ok = editable(faceClip.id);
    if (!ok) return;
    if ('reason' in ok) { notice(ok.reason); return; }
    // Keep the zoom the clip has now (clip.reframe sets scale = cover × zoom).
    const t = playhead.get();
    const zoomNow = Math.max(1, transformValueAt(project, faceClip, 'scale', snapToFrame(t - faceClip.start)));
    void useStudio.getState().apply([follow
      ? { op: 'clip.reframe', id: faceClip.id, follow: 'face', zoom: zoomNow }
      : { op: 'clip.reframe', id: faceClip.id, focus: 'face', zoom: zoomNow, at: snapToFrame(t - faceClip.start) }]);
  };

  return (
    <section className="viewer" data-testid="viewer">
      <div
        className={`viewer-stage ${zoom !== 'fit' ? 'zoomed' : ''}`} ref={(el) => { wrapRef.current = el; stageRef.current = el; }} tabIndex={watchOnly ? -1 : 0} inert={watchOnly} data-testid="viewer-stage"
        onKeyDown={onKeyDown} onKeyUp={onKeyUp} onPointerDownCapture={onStagePointerDown} onPointerMove={onStagePointerMove} onPointerUp={onStagePointerUp} onPointerCancel={onStagePointerUp}
      >
        <div className="frame" style={{ width: box.w, height: box.h, left: frameLeft, top: frameTop, visibility: measured ? undefined : 'hidden' }} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
          <canvas ref={canvasRef} data-testid="viewer-canvas" style={{ width: box.w, height: box.h }} onPointerDown={onCanvasPointerDown} />
          <svg className="overlay" data-panel="tools" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
            {safe && vertical && (
              <rect className="safe" x={W * SAFE_ZONE.left} y={H * SAFE_ZONE.top} width={W * (1 - SAFE_ZONE.left - SAFE_ZONE.right)} height={H * (1 - SAFE_ZONE.top - SAFE_ZONE.bottom)} />
            )}
            {faceQuads.map((f) => <path key={f.key} className="face" data-testid="face-box" d={quad(f.pts)} />)}
            {extent && single && <path className="crop-dim" data-testid="crop-extent" d={quad(extent) + quad(single.corners)} fillRule="evenodd" />}
            {selBoxes.map((b) => (
              <polygon key={b.clipId} className="sel" points={b.corners.map((c) => `${c.x},${c.y}`).join(' ')} />
            ))}
            {gesture?.guides.x !== undefined && <line className="guide" x1={gesture.guides.x} x2={gesture.guides.x} y1={-H} y2={2 * H} />}
            {gesture?.guides.y !== undefined && <line className="guide" y1={gesture.guides.y} y2={gesture.guides.y} x1={-W} x2={2 * W} />}
            {single && handles && (
              <g data-testid="handles" className={cropping ? 'cropping' : undefined}>
                {!cropping && <line className="rotate-stem" x1={(single.corners[0].x + single.corners[1].x) / 2} y1={(single.corners[0].y + single.corners[1].y) / 2} x2={handles.rotate.x} y2={handles.rotate.y} />}
                {shownHandles.map((h) => (
                  h === 'rotate'
                    ? <circle key={h} className="handle rotate" data-testid="handle-rotate" cx={handles.rotate.x} cy={handles.rotate.y} r={5 * k} onPointerDown={(e) => begin(e, single.clipId, 'rotate')} />
                    : <rect key={h} className={`handle h-${h}`} data-testid={`handle-${h}`} x={handles[h].x - 4 * k} y={handles[h].y - 4 * k} width={8 * k} height={8 * k} onPointerDown={(e) => begin(e, single.clipId, h)} />
                ))}
              </g>
            )}
          </svg>
        </div>
      </div>
      {measured && <NoteBubble right={Math.max(8, stage.w - (frameLeft + box.w) + 12)} top={Math.max(8, frameTop + 12)} />}
      <div className="stage-tools glass" role="group" aria-label={s.viewer.tools} data-testid="stage-tools" data-panel="tools">
        <button type="button" className="chip" aria-pressed={safe} onClick={() => setSafeZones(!safe)} title={s.viewer.safeZoneHint} data-testid="safe-zone-toggle">{s.viewer.safeZone}</button>
        <button
          type="button" className="chip" aria-pressed={cropping} data-testid="crop-mode" disabled={!canCrop}
          title={canCrop ? s.viewer.cropHint : s.viewer.cropUnavailable} onClick={() => setCropMode(!cropMode)}
        >{s.viewer.crop}</button>
        <button type="button" className="chip" aria-pressed={faces} data-testid="faces-toggle" title={s.viewer.facesHint} onClick={() => {
          if (!faces && selectedClip?.type === 'video' && !analysis[selectedClip.mediaId]?.faces) notice(s.viewer.noFaces);
          setFaces(!faces);
        }}>{s.viewer.faces}</button>
        {faces && faceClip && (
          <>
            <button type="button" className="chip" data-testid="centre-face" title={s.viewer.centreFaceHint} onClick={() => reframe(false)}>{s.viewer.centreFace}</button>
            <button type="button" className="chip" data-testid="follow-face" title={s.viewer.followFaceHint} onClick={() => reframe(true)}>{s.viewer.followFace}</button>
          </>
        )}
        <select
          className="zoom-select tabular" data-testid="zoom" title={s.viewer.zoomHint(modKey())} aria-label={s.viewer.zoomHint(modKey())} value={String(zoom)}
          onChange={(e) => {
            const v = e.target.value === 'fit' ? 'fit' : (Number(e.target.value) as ViewZoom);
            const r = wrapRef.current!.getBoundingClientRect();
            zoomAt(v, r.left + r.width / 2, r.top + r.height / 2);
            e.target.blur();
          }}
        >
          {ZOOMS.map((z) => <option key={String(z)} value={String(z)}>{z === 'fit' ? s.viewer.zoomFit : `${z * 100}%`}</option>)}
        </select>
      </div>
    </section>
  );
}
