import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { clipEnd, findMedia, projectDuration, snapTime, toShortTime, toTimecode, type Clip, type Project, type Track } from '@lynkmotion/core';
import { api } from '../lib/api.ts';
import { snapToFrame, useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';

const TRACK_H = 56;
const HEADER_W = 168;
const SNAP_PX = 8;

export const CLIP_COLORS: Record<Clip['type'], string> = {
  video: '#3d5a80', audio: '#2a6f6a', image: '#3f6c8f', text: '#8a6a2b', captions: '#6b7a2a', shape: '#7a3f63', three: '#5b4a8a',
};

export function clipLabel(project: Project, c: Clip): string {
  if (c.name) return c.name;
  switch (c.type) {
    case 'video': case 'audio': case 'image': return findMedia(project, c.mediaId)?.name ?? c.mediaId;
    case 'text': return c.text;
    case 'captions': return c.words.slice(0, 8).map((w) => w.text).join(' ');
    case 'shape': return c.shape;
    case 'three': return c.scene.replace('builtin:', '');
  }
}

// ---- cached analysis assets ----
const waveCache = new Map<string, Promise<{ perSecond: number; peaks: number[] } | null>>();
const stripCache = new Map<string, Promise<{ interval: number; count: number; tileWidth: number; tileHeight: number } | null>>();
function useAsync<T>(key: string | null, load: () => Promise<T>, cache: Map<string, Promise<T>>, ready: boolean): T | null {
  const [v, setV] = useState<T | null>(null);
  useEffect(() => {
    if (!key || !ready) return;
    let p = cache.get(key);
    if (!p) { p = load(); cache.set(key, p); }
    let live = true;
    void p.then((x) => { if (live) setV(x); });
    return () => { live = false; };
  }, [key, ready]); // eslint-disable-line react-hooks/exhaustive-deps
  return v;
}

const Waveform = memo(function Waveform({ mediaId, inPoint, speed, duration, width, ready }: { mediaId: string; inPoint: number; speed: number; duration: number; width: number; ready: boolean }) {
  const data = useAsync(mediaId, () => api.waveform(mediaId), waveCache, ready);
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !data) return;
    const w = Math.max(1, Math.min(8000, Math.round(width)));
    const h = 22;
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    for (let x = 0; x < w; x++) {
      const t0 = inPoint + (x / w) * duration * speed;
      const t1 = inPoint + ((x + 1) / w) * duration * speed;
      let peak = 0;
      for (let i = Math.floor(t0 * data.perSecond); i <= Math.floor(t1 * data.perSecond); i++) peak = Math.max(peak, data.peaks[i] ?? 0);
      const bar = Math.max(1, peak * h);
      ctx.fillRect(x, (h - bar) / 2, 1, bar);
    }
  }, [data, inPoint, speed, duration, width]);
  return <canvas ref={ref} className="wave" style={{ width }} />;
});

const Filmstrip = memo(function Filmstrip({ mediaId, inPoint, speed, width, zoom, ready }: { mediaId: string; inPoint: number; speed: number; width: number; zoom: number; ready: boolean }) {
  const meta = useAsync(mediaId, () => api.filmstrip(mediaId), stripCache, ready);
  if (!meta) return null;
  const h = 30;
  const tw = (meta.tileWidth / meta.tileHeight) * h;
  const n = Math.min(200, Math.ceil(width / tw));
  const tiles = [];
  for (let k = 0; k < n; k++) {
    const src = inPoint + ((k * tw) / zoom) * speed;
    const idx = Math.min(meta.count - 1, Math.max(0, Math.floor(src / meta.interval)));
    tiles.push(<div key={k} className="tile" style={{ left: k * tw, width: tw, height: h, backgroundImage: `url(/cache/filmstrips/${mediaId}.jpg)`, backgroundSize: `${meta.count * tw}px ${h}px`, backgroundPosition: `${-idx * tw}px 0` }} />);
  }
  return <div className="filmstrip">{tiles}</div>;
});

interface DragState {
  kind: 'move' | 'trim-l' | 'trim-r';
  clipId: string;
  trackId: string;
  startClientX: number;
  orig: { start: number; duration: number };
  dt: number;
  targetTrack: string;
  snapAt: number | null;
}

function snapPoints(project: Project, exclude: string, time: number): number[] {
  const pts = [0, time];
  for (const t of project.tracks) for (const c of t.clips) if (c.id !== exclude) pts.push(c.start, clipEnd(c));
  for (const m of project.markers) pts.push(m.t);
  return pts;
}

function ClipView({ project, track, clip, zoom, selected, drag, onPointerDown, analysisReady }: {
  project: Project; track: Track; clip: Clip; zoom: number; selected: boolean; drag: DragState | null;
  onPointerDown: (e: React.PointerEvent, kind: DragState['kind'], clip: Clip, track: Track) => void; analysisReady: (id: string) => boolean;
}) {
  const s = useStrings();
  let start = clip.start;
  let dur = clip.duration;
  if (drag && drag.clipId === clip.id) {
    if (drag.kind === 'move') start = clip.start + drag.dt;
    if (drag.kind === 'trim-l') { start = clip.start + drag.dt; dur = clip.duration - drag.dt; }
    if (drag.kind === 'trim-r') dur = clip.duration + drag.dt;
  }
  const hiddenHere = drag && drag.clipId === clip.id && drag.kind === 'move' && drag.targetTrack !== track.id;
  const left = start * zoom;
  const width = Math.max(2, dur * zoom);
  const media = 'mediaId' in clip ? clip.mediaId : null;
  const kfTimes = 'keyframes' in clip ? [...new Set(Object.values(clip.keyframes ?? {}).flatMap((k) => (k ?? []).map((x) => x.t)))] : [];
  const inPoint = 'in' in clip ? clip.in : 0;
  const speed = 'speed' in clip ? clip.speed : 1;
  return (
    <div
      className={`clip type-${clip.type} ${selected ? 'selected' : ''} ${hiddenHere ? 'ghost' : ''}`}
      style={{ left, width, background: CLIP_COLORS[clip.type] }}
      data-clip-id={clip.id}
      data-testid={`clip-${clip.id}`}
      onPointerDown={(e) => onPointerDown(e, 'move', clip, track)}
      title={`${clipLabel(project, clip)} · ${toShortTime(clip.start)} → ${toShortTime(clipEnd(clip))}`}
    >
      {clip.type === 'video' && media && <Filmstrip mediaId={media} inPoint={inPoint} speed={speed} width={width} zoom={zoom} ready={analysisReady(media)} />}
      {'transitionIn' in clip && clip.transitionIn && <div className="transition" style={{ width: clip.transitionIn.duration * zoom }} title={`${clip.transitionIn.type} transition`} />}
      <div className="clip-label">{clipLabel(project, clip)}</div>
      {(clip.type === 'audio' || clip.type === 'video') && media && findMedia(project, media)?.probe.hasAudio && (
        <Waveform mediaId={media} inPoint={inPoint} speed={speed} duration={dur} width={width} ready={analysisReady(media)} />
      )}
      {kfTimes.map((t) => <span key={t} className="kf" style={{ left: t * zoom - 4 }} title={s.timeline.keyframeAt(t.toFixed(2))}><Icon name="diamond" size={9} /></span>)}
      {!track.locked && <>
        <div className="handle l" onPointerDown={(e) => { e.stopPropagation(); onPointerDown(e, 'trim-l', clip, track); }} />
        <div className="handle r" onPointerDown={(e) => { e.stopPropagation(); onPointerDown(e, 'trim-r', clip, track); }} />
      </>}
    </div>
  );
}

function Ruler({ duration, zoom, onScrub }: { duration: number; zoom: number; onScrub: (t: number) => void }) {
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find((s) => s * zoom >= 70) ?? 600;
  const ticks = [];
  for (let t = 0; t <= duration + step; t += step) {
    ticks.push(<div key={t.toFixed(3)} className="tick" style={{ left: t * zoom }}><span className="mono">{step < 1 ? t.toFixed(2) : toShortTime(t).replace(/\.\d+$/, '')}</span></div>);
  }
  const ref = useRef<HTMLDivElement>(null);
  const scrub = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    onScrub((e.clientX - r.left) / zoom);
  };
  return (
    <div className="ruler" ref={ref} data-testid="ruler"
      onPointerDown={(e) => { (e.target as Element).setPointerCapture(e.pointerId); scrub(e); }}
      onPointerMove={(e) => { if (e.buttons & 1) scrub(e); }}>
      {ticks}
    </div>
  );
}

export function Timeline() {
  const s = useStrings();
  const project = useStudio((s) => s.project)!;
  const zoom = useStudio((s) => s.zoom);
  const time = useStudio((s) => s.time);
  const selection = useStudio((s) => s.selection);
  const snapping = useStudio((s) => s.snapping);
  const ripple = useStudio((s) => s.ripple);
  const analysis = useStudio((s) => s.analysis);
  const apply = useStudio((s) => s.apply);
  const [drag, setDrag] = useState<DragState | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const duration = projectDuration(project);
  const fps = project.settings.fps;
  const width = Math.max(duration + 10, 30) * zoom;
  const tracks = useMemo(() => [...project.tracks].reverse(), [project.tracks]);
  const analysisReady = (id: string) => !!analysis[id];

  // Keep the playhead in view while playing.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !useStudio.getState().playing) return;
    const x = time * zoom;
    if (x > el.scrollLeft + el.clientWidth - 60 || x < el.scrollLeft) el.scrollLeft = Math.max(0, x - 60);
  }, [time, zoom]);

  const onClipPointerDown = (e: React.PointerEvent, kind: DragState['kind'], clip: Clip, track: Track) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const sel = useStudio.getState().selection;
    if (e.shiftKey || e.metaKey) useStudio.getState().select(sel.includes(clip.id) ? sel.filter((x) => x !== clip.id) : [...sel, clip.id]);
    else if (!sel.includes(clip.id) || sel.length > 1) useStudio.getState().select([clip.id]);
    if (track.locked) return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setDrag({ kind, clipId: clip.id, trackId: track.id, startClientX: e.clientX, orig: { start: clip.start, duration: clip.duration }, dt: 0, targetTrack: track.id, snapAt: null });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag) return;
    let dt = (e.clientX - drag.startClientX) / zoom;
    let snapAt: number | null = null;
    if (snapping) {
      const pts = snapPoints(project, drag.clipId, useStudio.getState().time);
      const edges = drag.kind === 'move' ? [drag.orig.start + dt, drag.orig.start + drag.orig.duration + dt]
        : drag.kind === 'trim-l' ? [drag.orig.start + dt] : [drag.orig.start + drag.orig.duration + dt];
      let best = SNAP_PX / zoom;
      for (const edge of edges) for (const p of pts) {
        if (Math.abs(p - edge) < best) { best = Math.abs(p - edge); dt += p - edge; snapAt = p; }
      }
    }
    if (drag.kind === 'move') dt = Math.max(-drag.orig.start, dt);
    if (drag.kind === 'trim-l') dt = Math.min(Math.max(-drag.orig.start, dt), drag.orig.duration - 1 / fps);
    if (drag.kind === 'trim-r') dt = Math.max(dt, -drag.orig.duration + 1 / fps);
    let targetTrack = drag.targetTrack;
    if (drag.kind === 'move') {
      const under = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-track-id]') as HTMLElement | null;
      const kind = project.tracks.find((t) => t.id === drag.trackId)?.kind;
      const cand = under?.dataset.trackId;
      const t = project.tracks.find((x) => x.id === cand);
      if (t && t.kind === kind && !t.locked) targetTrack = t.id;
    }
    setDrag({ ...drag, dt, snapAt, targetTrack });
  };

  const onPointerUp = async () => {
    if (!drag) return;
    const d = drag;
    setDrag(null);
    const moved = Math.abs(d.dt) * zoom >= 2 || d.targetTrack !== d.trackId;
    if (!moved) return;
    if (d.kind === 'move') {
      await apply([{ op: 'clip.move', id: d.clipId, start: snapTime(d.orig.start + d.dt, fps), trackId: d.targetTrack !== d.trackId ? d.targetTrack : undefined, mode: ripple ? 'ripple' : 'error' }]);
    } else if (d.kind === 'trim-l') {
      await apply([{ op: 'clip.trim', id: d.clipId, start: snapTime(d.orig.start + d.dt, fps), ripple }]);
    } else {
      await apply([{ op: 'clip.trim', id: d.clipId, end: snapTime(d.orig.start + d.orig.duration + d.dt, fps), ripple }]);
    }
  };

  const onDropMedia = async (e: React.DragEvent, track: Track) => {
    const mediaId = e.dataTransfer.getData('application/x-lynk-media');
    if (!mediaId) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const t = snapToFrame((e.clientX - r.left) / zoom);
    const asset = findMedia(project, mediaId);
    if (!asset) return;
    const type = asset.kind === 'image' ? 'image' : asset.kind === 'audio' ? 'audio' : 'video';
    const target = (type === 'audio') === (track.kind === 'audio') ? track : project.tracks.find((x) => (x.kind === 'audio') === (type === 'audio'));
    if (!target) return;
    const res = await apply([{ op: 'clip.add', trackId: target.id, clip: { type, mediaId, start: t }, mode: ripple ? 'ripple' : 'error' }]);
    if (res.ok && res.created?.[0]) useStudio.getState().select([res.created[0]]);
  };

  const splitAtPlayhead = () => {
    const t = useStudio.getState().time;
    const ids = selection.length ? selection : project.tracks.flatMap((tr) => tr.clips.filter((c) => c.start < t && clipEnd(c) > t).map((c) => c.id));
    const ops = ids.map((id) => ({ op: 'clip.split', id, at: t })).filter((op) => {
      const c = project.tracks.flatMap((tr) => tr.clips).find((x) => x.id === op.id);
      return c && c.start < t - 1e-6 && clipEnd(c) > t + 1e-6;
    });
    if (ops.length) void apply(ops);
  };

  const trackLabel = (t: Track) => {
    const same = project.tracks.filter((x) => x.kind === t.kind);
    return `${t.kind === 'audio' ? 'A' : 'V'}${same.indexOf(t) + 1}`;
  };

  return (
    <section className="timeline" onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
      <div className="tl-toolbar">
        <button className="icon-btn" title={s.timeline.split} onClick={splitAtPlayhead} data-testid="split"><Icon name="split" /></button>
        <button className={`chip ${snapping ? 'on' : ''}`} onClick={() => useStudio.setState({ snapping: !snapping })} title={s.timeline.snap}><Icon name="magnet" size={14} /> {s.timeline.snap}</button>
        <button className={`chip ${ripple ? 'on' : ''}`} onClick={() => useStudio.setState({ ripple: !ripple })} title={s.timeline.rippleHint}><Icon name="ripple" size={14} /> {s.timeline.ripple}</button>
        <span className="tl-sep" />
        <button className="icon-btn" title={s.timeline.zoomOut} onClick={() => useStudio.getState().setZoom(zoom / 1.4)}><Icon name="zoomOut" /></button>
        <input className="zoom" type="range" min={4} max={600} value={zoom} onChange={(e) => useStudio.getState().setZoom(Number(e.target.value))} aria-label={s.common.zoom} />
        <button className="icon-btn" title={s.timeline.zoomIn} onClick={() => useStudio.getState().setZoom(zoom * 1.4)}><Icon name="zoomIn" /></button>
        <span className="tl-sep" />
        <button className="btn ghost small" onClick={() => void apply([{ op: 'timeline.removeSilences', minDuration: 0.5, padding: 0.12 }])} disabled={!Object.values(analysis).some((a) => a.silences.length)} data-testid="remove-silences">
          <Icon name="wand" size={14} /> {s.timeline.removeSilences}
        </button>
        <span className="grow" />
        <button className="btn ghost small" onClick={() => void apply([{ op: 'track.add', kind: 'visual' }])}><Icon name="plus" size={14} /> {s.timeline.addVideoTrack}</button>
        <button className="btn ghost small" onClick={() => void apply([{ op: 'track.add', kind: 'audio', index: 0 }])}><Icon name="plus" size={14} /> {s.timeline.addAudioTrack}</button>
      </div>
      <div className="tl-body">
        <div className="tl-headers">
          <div className="ruler-spacer mono">{toTimecode(time, project.settings.fps)}</div>
          {tracks.map((t) => (
            <div className={`track-header ${t.kind}`} key={t.id} style={{ height: TRACK_H }}>
              <span className="track-tag mono">{trackLabel(t)}</span>
              <span className="track-name" title={t.id}>{t.name}</span>
              <span className="track-btns">
                {t.kind === 'visual'
                  ? <button className={`mini ${t.hidden ? 'active' : ''}`} title={s.timeline.hide} onClick={() => void apply([{ op: 'track.update', id: t.id, hidden: !t.hidden }])}><Icon name={t.hidden ? 'eyeOff' : 'eye'} size={14} /></button>
                  : null}
                <button className={`mini ${t.muted ? 'active' : ''}`} title={s.timeline.mute} onClick={() => void apply([{ op: 'track.update', id: t.id, muted: !t.muted }])}><Icon name={t.muted ? 'mute' : 'volume'} size={14} /></button>
                <button className={`mini ${t.locked ? 'active' : ''}`} title={s.timeline.lock} onClick={() => void apply([{ op: 'track.update', id: t.id, locked: !t.locked }])}><Icon name={t.locked ? 'lock' : 'unlock'} size={14} /></button>
              </span>
            </div>
          ))}
        </div>
        <div className="tl-scroll" ref={scrollRef}
          onWheel={(e) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            e.preventDefault();
            useStudio.getState().setZoom(zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
          }}>
          <div className="tl-content" style={{ width }}>
            <Ruler duration={Math.max(duration, 30)} zoom={zoom} onScrub={(t) => useStudio.getState().setTime(snapToFrame(t))} />
            {project.markers.map((m) => <div key={m.id} className="marker" style={{ left: m.t * zoom, borderColor: m.color ?? undefined }} title={m.label} />)}
            {tracks.map((t) => (
              <div key={t.id} className={`lane ${t.kind} ${t.locked ? 'locked' : ''} ${drag?.kind === 'move' && drag.targetTrack === t.id && drag.trackId !== t.id ? 'drop' : ''}`}
                style={{ height: TRACK_H }} data-track-id={t.id}
                onPointerDown={(e) => { if (e.target === e.currentTarget) useStudio.getState().select([]); }}
                onDragOver={(e) => { if (e.dataTransfer.types.includes('application/x-lynk-media')) e.preventDefault(); }}
                onDrop={(e) => void onDropMedia(e, t)}>
                {t.clips.map((c) => (
                  <ClipView key={c.id} project={project} track={t} clip={c} zoom={zoom} selected={selection.includes(c.id)} drag={drag} onPointerDown={onClipPointerDown} analysisReady={analysisReady} />
                ))}
                {drag?.kind === 'move' && drag.targetTrack === t.id && drag.trackId !== t.id && (() => {
                  const c = project.tracks.flatMap((x) => x.clips).find((x) => x.id === drag.clipId)!;
                  return <div className="clip ghost-target" style={{ left: (c.start + drag.dt) * zoom, width: c.duration * zoom, background: CLIP_COLORS[c.type] }}><div className="clip-label">{clipLabel(project, c)}</div></div>;
                })()}
              </div>
            ))}
            {project.tracks.every((t) => t.clips.length === 0) && <div className="tl-empty">{s.timeline.empty}</div>}
            {drag?.snapAt !== null && drag?.snapAt !== undefined && <div className="snapline" style={{ left: drag.snapAt * zoom }} />}
            <div className="playhead" style={{ left: time * zoom }} data-testid="playhead"><div className="playhead-cap" /></div>
          </div>
        </div>
      </div>
    </section>
  );
}
