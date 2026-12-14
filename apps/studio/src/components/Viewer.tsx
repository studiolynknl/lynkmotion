import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { projectDuration, toTimecode, type Project } from '@lynkmotion/core';
import { PreviewEngine } from '../preview/engine.ts';
import { selectedClip, snapToFrame, useStudio } from '../lib/store.ts';
import { Icon } from './Icon.tsx';
import { strings } from '../strings.ts';

/** Platform UI covers these parts of a 9:16 frame (caption bar, buttons, profile row). */
const SAFE_ZONE = { left: 0.06, right: 0.14, top: 0.08, bottom: 0.22 };

interface Drag { clipId: string; startX: number; startY: number; baseX: number; baseY: number; moved: boolean }

export function Viewer() {
  const project = useStudio((s) => s.project)!;
  const analysis = useStudio((s) => s.analysis);
  const fonts = useStudio((s) => s.fonts);
  const time = useStudio((s) => s.time);
  const playing = useStudio((s) => s.playing);
  const selection = useStudio((s) => s.selection);
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [safe, setSafe] = useState(true);
  const [drag, setDrag] = useState<Drag | null>(null);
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

  const toProject = (e: React.PointerEvent) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const engine = engineRef.current;
    if (!engine) return;
    const p = toProject(e);
    const hit = engine.compositor.hitTest(p.x, p.y);
    if (!hit) {
      useStudio.getState().select([]);
      return;
    }
    useStudio.getState().select([hit.clipId]);
    const track = project.tracks.find((t) => t.id === hit.trackId);
    if (track?.locked) return;
    const sel = selectedClip({ project, selection: [hit.clipId] });
    if (!sel || !('transform' in sel.clip)) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    setDrag({ clipId: hit.clipId, startX: p.x, startY: p.y, baseX: sel.clip.transform.x ?? W / 2, baseY: sel.clip.transform.y ?? (sel.clip.type === 'captions' ? H * (W < H ? 0.7 : 0.82) : H / 2), moved: false });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag) return;
    const p = toProject(e);
    const dx = p.x - drag.startX;
    const dy = p.y - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    let x = drag.baseX + dx;
    let y = drag.baseY + dy;
    // Snap to the frame centre lines.
    if (Math.abs(x - W / 2) < W * 0.015) x = W / 2;
    if (Math.abs(y - H / 2) < H * 0.01) y = H / 2;
    const next = structuredClone(project);
    for (const t of next.tracks) for (const c of t.clips) if (c.id === drag.clipId && 'transform' in c) c.transform = { ...c.transform, x, y };
    setDrag({ ...drag, moved: true });
    setDragProject(next);
  };

  const onPointerUp = async () => {
    if (!drag) return;
    const d = drag;
    const moved = dragProject;
    setDrag(null);
    if (d.moved && moved) {
      const clip = moved.tracks.flatMap((t) => t.clips).find((c) => c.id === d.clipId);
      if (clip && 'transform' in clip) {
        await useStudio.getState().apply([{ op: 'clip.update', id: d.clipId, set: { transform: { x: Math.round(clip.transform.x!), y: Math.round(clip.transform.y!) } } }]);
      }
    }
    setDragProject(null);
  };

  const engine = engineRef.current;
  const selBoxes = engine ? engine.compositor.boxes.filter((b) => selection.includes(b.clipId)) : [];
  const vertical = H > W;

  return (
    <section className="viewer">
      <div className="viewer-stage" ref={wrapRef}>
        <div className="frame" style={{ width: box.w, height: box.h }}>
          <canvas ref={canvasRef} data-testid="viewer-canvas" style={{ width: box.w, height: box.h }}
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} />
          <svg className="overlay" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
            {safe && vertical && (
              <rect className="safe" x={W * SAFE_ZONE.left} y={H * SAFE_ZONE.top} width={W * (1 - SAFE_ZONE.left - SAFE_ZONE.right)} height={H * (1 - SAFE_ZONE.top - SAFE_ZONE.bottom)} />
            )}
            {selBoxes.map((b) => (
              <polygon key={b.clipId} className="sel" points={b.corners.map((c) => `${c.x},${c.y}`).join(' ')} />
            ))}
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
