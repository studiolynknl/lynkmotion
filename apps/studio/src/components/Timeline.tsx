import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { clipEnd, clipMarks, findMedia, projectDuration, snapTime, toClock, toShortTime, toTimecode, type Analysis, type Clip, type Project, type Track } from '@lynkmotion/core';
import { api } from '../lib/api.ts';
import { cssVar } from '../lib/cssVar.ts';
import { playhead } from '../lib/playhead.ts';
import { silenceNotice } from '../lib/silenceNotice.ts';
import { tickLefts, visibleTicks } from '../lib/ticks.ts';
import { snapToFrame, useStudio } from '../lib/store.ts';
import { getLang, useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';
import { NoteEditor } from './Notes.tsx';

const SNAP_PX = 8;
/** Height of the waveform drawn in an audio clip (video clips draw a thin one under their frames). */
const WAVE_H = 20;

/** Track header icon and name: what the track holds, in her words (the track's own name stays in the tooltip). */
function trackRole(t: Track): 'text' | 'captions' | 'video' | 'music' {
  if (t.kind === 'audio') return 'music';
  if (t.clips.length && t.clips.every((c) => c.type === 'captions')) return 'captions';
  if (t.clips.length && t.clips.every((c) => c.type === 'text' || c.type === 'shape' || c.type === 'three')) return 'text';
  return 'video';
}
const ROLE_ICON = { text: 'text', captions: 'captions', video: 'media', music: 'music' } as const;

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
    const h = WAVE_H;
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);
    // Neutral white at about a third: the waveform is texture, not a signal.
    ctx.fillStyle = cssVar('--white', 'white');
    ctx.globalAlpha = 0.32;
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
  const h = 36;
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

/**
 * One clip on a lane. Memoized: it renders again only when its own props change (an edit, the zoom, its
 * selection or its own drag), never for the playhead.
 */
const ClipView = memo(function ClipView({ project, track, clip, zoom, selected, drag, onPointerDown, ready, analysis }: {
  project: Project; track: Track; clip: Clip; zoom: number; selected: boolean;
  /** The drag, only when it is this clip's. */
  drag: DragState | null;
  onPointerDown: (e: React.PointerEvent, kind: DragState['kind'], clip: Clip, track: Track) => void;
  /** Its media is analysed: the filmstrip and waveform can load. */
  ready: boolean;
  /** The clip's media analysis: where its scene cuts (video) or beats (music) are. */
  analysis?: Analysis;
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
  // Faint ticks at the top edge: scene cuts on video, beats on music; none when they would crowd each other.
  const ticks = clip.type === 'video' || clip.type === 'audio'
    ? visibleTicks(clipMarks(clip, analysis, clip.type === 'video' ? 'scenes' : 'beats'), zoom)
    : [];
  return (
    <div
      className={`clip type-${clip.type} ${selected ? 'selected' : ''} ${hiddenHere ? 'ghost' : ''}`}
      style={{ left, width }}
      data-clip-id={clip.id}
      data-testid={`clip-${clip.id}`}
      onPointerDown={(e) => onPointerDown(e, 'move', clip, track)}
      title={`${clipLabel(project, clip)} · ${toShortTime(clip.start)} → ${toShortTime(clipEnd(clip))}`}
    >
      {clip.type === 'video' && media && <Filmstrip mediaId={media} inPoint={inPoint} speed={speed} width={width} zoom={zoom} ready={ready} />}
      {'transitionIn' in clip && clip.transitionIn && <div className="transition" style={{ width: clip.transitionIn.duration * zoom }} title={`${clip.transitionIn.type} transition`} />}
      <div className="clip-label">{clip.type === 'text' && <Icon name="text" size={14} />}<span>{clipLabel(project, clip)}</span></div>
      {(clip.type === 'audio' || clip.type === 'video') && media && findMedia(project, media)?.probe.hasAudio && (
        <Waveform mediaId={media} inPoint={inPoint} speed={speed} duration={dur} width={width} ready={ready} />
      )}
      {tickLefts(ticks, { clipStart: clip.start, start, width, zoom, moving: drag?.clipId === clip.id && drag.kind === 'move' }).map((x, i) => <span key={i} className="mark-tick" style={{ left: x }} />)}
      {kfTimes.map((t) => <span key={t} className="kf" style={{ left: t * zoom - 4 }} title={s.timeline.keyframeAt(t.toFixed(2))}><Icon name="diamond" size={9} /></span>)}
      {!track.locked && <>
        <div className="handle l" onPointerDown={(e) => { e.stopPropagation(); onPointerDown(e, 'trim-l', clip, track); }} />
        <div className="handle r" onPointerDown={(e) => { e.stopPropagation(); onPointerDown(e, 'trim-r', clip, track); }} />
      </>}
    </div>
  );
});

/**
 * The playhead line. Nothing else on the timeline renders for it. While the clock holds or is stopped, a
 * direct style write moves it on every playhead change (seek, scrub). While the clock runs, a compositor
 * animation moves it, anchored to the clock's published motion (position, moment, rate) and anchored
 * again at every change of it, so it shows what `playhead.get()` says without a write every frame:
 * changing a transform from script every frame makes the browser layerize the whole page again, which
 * with hundreds of clips took most of a frame. While running, the timeline scrolls to keep it in view.
 */
function Playhead({ zoom, duration, scrollRef }: { zoom: number; duration: number; scrollRef: React.RefObject<HTMLDivElement | null> }) {
  const ref = useRef<HTMLDivElement>(null);
  const motion = useSyncExternalStore(playhead.subscribeMotion, playhead.motion);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = (t: number) => { el.style.transform = `translateX(${t * zoom}px)`; };
    if (!motion || motion.rate === 0 || duration <= 0) {
      place(playhead.get());
      return playhead.subscribe(place);
    }
    place(playhead.get());
    // Position over the whole project: the animation's time is timeline milliseconds.
    const run = el.animate([{ transform: 'translateX(0px)' }, { transform: `translateX(${duration * zoom}px)` }], {
      duration: duration * 1000, easing: 'linear', fill: 'both',
    });
    run.playbackRate = motion.rate;
    // currentTime = (now - startTime) * rate, which is motion.from at motion.at.
    run.startTime = motion.at - (motion.from * 1000) / motion.rate;
    const follow = (t: number) => {
      const sc = scrollRef.current;
      if (!sc) return;
      const x = t * zoom;
      if (x > sc.scrollLeft + sc.clientWidth - 60 || x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 60);
    };
    const off = playhead.subscribe(follow);
    return () => {
      off();
      run.cancel();
      place(playhead.get());
    };
  }, [zoom, duration, motion, scrollRef]);
  return <div className="playhead" ref={ref} data-testid="playhead"><div className="playhead-cap" /></div>;
}

/** Playhead time and total, the playhead's text written directly on every change. */
function Timecode({ fps, duration }: { fps: number; duration: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    let shown = '';
    const show = (t: number) => {
      const text = toTimecode(t, fps);
      if (text === shown || !ref.current) return;
      shown = text;
      ref.current.textContent = text;
    };
    show(playhead.get());
    return playhead.subscribe(show);
  }, [fps]);
  return (
    <span className="timecode t-timecode" data-testid="timecode">
      <span className="now" ref={ref} />
      <span className="total"> / {toTimecode(duration, fps)}</span>
    </span>
  );
}

function Ruler({ duration, zoom, onScrub }: { duration: number; zoom: number; onScrub: (t: number) => void }) {
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find((s) => s * zoom >= 70) ?? 600;
  const ticks = [];
  for (let t = 0; t <= duration + step; t += step) {
    ticks.push(<div key={t.toFixed(3)} className="tick" style={{ left: t * zoom }}><span className="tabular">{step < 1 ? t.toFixed(2) : toClock(t)}</span></div>);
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
  const selection = useStudio((s) => s.selection);
  const snapping = useStudio((s) => s.snapping);
  const ripple = useStudio((s) => s.ripple);
  const analysis = useStudio((s) => s.analysis);
  const apply = useStudio((s) => s.apply);
  const [drag, setDrag] = useState<DragState | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headersRef = useRef<HTMLDivElement>(null);
  const playing = useStudio((s) => s.playing);
  const duration = projectDuration(project);
  const fps = project.settings.fps;
  const width = Math.max(duration + 10, 30) * zoom;
  const tracks = useMemo(() => [...project.tracks].reverse(), [project.tracks]);

  // Stable, so the memoized clips do not render again when the timeline does.
  const onClipPointerDown = useCallback((e: React.PointerEvent, kind: DragState['kind'], clip: Clip, track: Track) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const sel = useStudio.getState().selection;
    if (e.shiftKey || e.metaKey) useStudio.getState().select(sel.includes(clip.id) ? sel.filter((x) => x !== clip.id) : [...sel, clip.id]);
    else if (!sel.includes(clip.id) || sel.length > 1) useStudio.getState().select([clip.id]);
    if (track.locked) return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setDrag({ kind, clipId: clip.id, trackId: track.id, startClientX: e.clientX, orig: { start: clip.start, duration: clip.duration }, dt: 0, targetTrack: track.id, snapAt: null });
  }, []);

  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag) return;
    let dt = (e.clientX - drag.startClientX) / zoom;
    let snapAt: number | null = null;
    if (snapping) {
      const pts = snapPoints(project, drag.clipId, playhead.get());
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

  // which clips kept silences from being cut, or were cut as music: she reads it in her words, not an unexplained cut
  const removeSilences = async () => {
    const r = await apply([{ op: 'timeline.removeSilences', minDuration: 0.5, padding: 0.12 }]);
    const message = r.ok ? silenceNotice(r.silences, useStudio.getState().project ?? project, s, getLang()) : null;
    if (message) useStudio.setState({ error: { title: s.timeline.removeSilences, message, at: Date.now() } });
  };
  const splitAtPlayhead = () => {
    const t = playhead.get();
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

  const removeSelected = () => {
    if (selection.length) void apply(selection.map((id) => ({ op: 'clip.remove', id, ripple })));
  };
  // How far the zoom slider is filled (it is a plain range input from 4 to 600 px per second).
  const zoomPct = Math.round(Math.min(1, Math.max(0, (zoom - 4) / 596)) * 100);

  return (
    <section className="timeline glass" aria-label={s.timeline.label} data-testid="timeline" onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
      <div className="tl-toolbar">
        <div className="tl-group">
          <button type="button" className="icon-btn" title={s.timeline.split} aria-label={s.timeline.split} onClick={splitAtPlayhead} data-testid="split"><Icon name="split" size={20} /></button>
          <button type="button" className="icon-btn" title={s.timeline.delete} aria-label={s.timeline.delete} onClick={removeSelected} disabled={!selection.length} data-testid="delete"><Icon name="trash" size={20} /></button>
          <button type="button" className="icon-btn" aria-pressed={snapping} onClick={() => useStudio.setState({ snapping: !snapping })} title={s.timeline.snap} aria-label={s.timeline.snap}><Icon name="magnet" size={20} /></button>
          <button type="button" className="icon-btn" aria-pressed={ripple} onClick={() => useStudio.setState({ ripple: !ripple })} title={s.timeline.rippleHint} aria-label={s.timeline.ripple}><Icon name="ripple" size={20} /></button>
          <span className="tl-sep" aria-hidden />
          <button type="button" className="btn ghost small" onClick={() => void removeSilences()} disabled={!Object.values(analysis).some((a) => a.silences.length)} data-testid="remove-silences"
            aria-label={s.timeline.removeSilences} title={s.timeline.removeSilences}>
            <Icon name="wand" size={16} /><span className="btn-label">{s.timeline.removeSilences}</span>
          </button>
          <button type="button" className="btn ghost small note-btn" onClick={() => useStudio.getState().startNote()} data-testid="add-note"
            aria-label={s.timeline.noteForAi} title={s.timeline.noteForAi}>
            <Icon name="note" size={16} /><span className="btn-label">{s.timeline.noteForAi}</span>
          </button>
        </div>
        <div className="tl-group tl-transport">
          <button type="button" className="icon-btn" title={s.viewer.toStart} aria-label={s.viewer.toStart} onClick={() => useStudio.getState().setTime(0)}><Icon name="start" size={20} /></button>
          <button type="button" className="icon-btn frame-step" title={s.viewer.prevFrame} aria-label={s.viewer.prevFrame} onClick={() => useStudio.getState().setTime(snapToFrame(playhead.get() - 1 / fps))}><Icon name="stepBack" size={18} /></button>
          <button type="button" className="play-btn" title={s.viewer.play} aria-label={s.viewer.play} data-testid="play" onClick={() => useStudio.getState().togglePlay()}><Icon name={playing ? 'pause' : 'play'} size={20} /></button>
          <button type="button" className="icon-btn frame-step" title={s.viewer.nextFrame} aria-label={s.viewer.nextFrame} onClick={() => useStudio.getState().setTime(snapToFrame(playhead.get() + 1 / fps))}><Icon name="stepFwd" size={18} /></button>
          <button type="button" className="icon-btn" title={s.viewer.toEnd} aria-label={s.viewer.toEnd} onClick={() => useStudio.getState().setTime(duration)}><Icon name="end" size={20} /></button>
          <Timecode fps={fps} duration={duration} />
        </div>
        <div className="tl-group tl-right">
          <button type="button" className="btn ghost small" title={`${s.timeline.addTrack}: ${s.timeline.addVideoTrack}`} aria-label={`${s.timeline.addTrack}: ${s.timeline.addVideoTrack}`} onClick={() => void apply([{ op: 'track.add', kind: 'visual' }])}><span className="ico-wide"><Icon name="plus" size={16} /></span><span className="ico-compact"><Icon name="media" size={20} /></span><span className="btn-label">{s.timeline.addVideoTrack}</span></button>
          <button type="button" className="btn ghost small" title={`${s.timeline.addTrack}: ${s.timeline.addAudioTrack}`} aria-label={`${s.timeline.addTrack}: ${s.timeline.addAudioTrack}`} onClick={() => void apply([{ op: 'track.add', kind: 'audio', index: 0 }])}><span className="ico-wide"><Icon name="plus" size={16} /></span><span className="ico-compact"><Icon name="music" size={20} /></span><span className="btn-label">{s.timeline.addAudioTrack}</span></button>
          <button type="button" className="icon-btn" title={s.timeline.zoomOut} aria-label={s.timeline.zoomOut} onClick={() => useStudio.getState().setZoom(zoom / 1.4)}><Icon name="zoomOut" size={20} /></button>
          <input className="zoom" type="range" min={4} max={600} value={zoom} style={{ '--fill': `${zoomPct}%` } as React.CSSProperties}
            onChange={(e) => useStudio.getState().setZoom(Number(e.target.value))} aria-label={s.timeline.zoom} />
          <button type="button" className="icon-btn" title={s.timeline.zoomIn} aria-label={s.timeline.zoomIn} onClick={() => useStudio.getState().setZoom(zoom * 1.4)}><Icon name="zoomIn" size={20} /></button>
        </div>
      </div>
      <div className="tl-body">
        <div className="tl-headers" ref={headersRef}>
          <div className="ruler-spacer" />
          {tracks.map((t) => {
            const role = trackRole(t);
            return (
              <div className={`track-header ${t.kind}`} key={t.id} title={`${trackLabel(t)} · ${t.name}`}>
                <Icon name={ROLE_ICON[role]} size={16} />
                <span className="track-name">{s.timeline.tracks[role]}</span>
                <span className="track-btns">
                  {t.kind === 'visual'
                    ? <button type="button" className={`mini ${t.hidden ? 'active' : ''}`} aria-pressed={t.hidden} title={s.timeline.hide} aria-label={s.timeline.hide} onClick={() => void apply([{ op: 'track.update', id: t.id, hidden: !t.hidden }])}><Icon name={t.hidden ? 'eyeOff' : 'eye'} size={14} /></button>
                    : null}
                  <button type="button" className={`mini ${t.muted ? 'active' : ''}`} aria-pressed={t.muted} title={s.timeline.mute} aria-label={s.timeline.mute} onClick={() => void apply([{ op: 'track.update', id: t.id, muted: !t.muted }])}><Icon name={t.muted ? 'mute' : 'volume'} size={14} /></button>
                  <button type="button" className={`mini ${t.locked ? 'active' : ''}`} aria-pressed={t.locked} title={s.timeline.lock} aria-label={s.timeline.lock} onClick={() => void apply([{ op: 'track.update', id: t.id, locked: !t.locked }])}><Icon name={t.locked ? 'lock' : 'unlock'} size={14} /></button>
                </span>
              </div>
            );
          })}
        </div>
        <div className="tl-scroll" ref={scrollRef}
          onScroll={(e) => { if (headersRef.current) headersRef.current.scrollTop = e.currentTarget.scrollTop; }}
          onWheel={(e) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            e.preventDefault();
            useStudio.getState().setZoom(zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
          }}>
          <div className="tl-content" style={{ width }}>
            <Ruler duration={Math.max(duration, 30)} zoom={zoom} onScrub={(t) => useStudio.getState().setTime(snapToFrame(t))} />
            {project.markers.map((m) => m.kind === 'note'
              ? <button key={m.id} type="button" className="note-tag" style={{ left: m.t * zoom }} title={`${s.notes.label}: ${m.label}`} aria-label={`${s.notes.label}: ${m.label}`} data-testid="note-tag"
                  onPointerDown={(e) => e.stopPropagation()} onClick={() => useStudio.getState().setTime(m.t)}><Icon name="note" size={9} /></button>
              : <div key={m.id} className="marker" style={{ left: m.t * zoom, borderColor: m.color ?? undefined }} title={m.label} />)}
            {tracks.map((t) => (
              <div key={t.id} className={`lane ${t.kind} ${t.locked ? 'locked' : ''} ${drag?.kind === 'move' && drag.targetTrack === t.id && drag.trackId !== t.id ? 'drop' : ''}`}
                data-track-id={t.id}
                onPointerDown={(e) => { if (e.target === e.currentTarget) useStudio.getState().select([]); }}
                onDragOver={(e) => { if (e.dataTransfer.types.includes('application/x-lynk-media')) e.preventDefault(); }}
                onDrop={(e) => void onDropMedia(e, t)}>
                {t.clips.map((c) => (
                  <ClipView key={c.id} project={project} track={t} clip={c} zoom={zoom} selected={selection.includes(c.id)} drag={drag?.clipId === c.id ? drag : null}
                    onPointerDown={onClipPointerDown} ready={'mediaId' in c && !!analysis[c.mediaId]} analysis={'mediaId' in c ? analysis[c.mediaId] : undefined} />
                ))}
                {drag?.kind === 'move' && drag.targetTrack === t.id && drag.trackId !== t.id && (() => {
                  const c = project.tracks.flatMap((x) => x.clips).find((x) => x.id === drag.clipId)!;
                  return <div className={`clip type-${c.type} ghost-target`} style={{ left: (c.start + drag.dt) * zoom, width: c.duration * zoom }}><div className="clip-label"><span>{clipLabel(project, c)}</span></div></div>;
                })()}
              </div>
            ))}
            {project.tracks.every((t) => t.clips.length === 0) && <div className="tl-empty">{s.timeline.empty}</div>}
            {drag?.snapAt !== null && drag?.snapAt !== undefined && <div className="snapline" style={{ left: drag.snapAt * zoom }} />}
            <Playhead zoom={zoom} duration={duration} scrollRef={scrollRef} />
          </div>
        </div>
      </div>
      <NoteEditor />
    </section>
  );
}
