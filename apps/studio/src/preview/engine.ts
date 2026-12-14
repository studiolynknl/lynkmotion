/**
 * Live preview: the export compositor drawing from <video>/<audio> elements
 * that follow the playhead. Paused frames wait for exact seeks; playback lets
 * the media play and corrects drift.
 */
import { findMedia, type AudioClip, type Analysis, type MediaAsset, type Project, type VideoClip } from '@lynkmotion/core';
import { Compositor, ensureFonts, evaluateFrame, ThreeHost, type FrameSources, type RenderNode } from '@lynkmotion/renderer';

function mediaUrl(asset: MediaAsset, analysis: Record<string, Analysis>, preferProxy: boolean): string {
  if (preferProxy && asset.kind === 'video' && analysis[asset.id]) return `/cache/proxies/${asset.id}.mp4`;
  return `/project-files/${asset.path.split('/').map(encodeURIComponent).join('/')}`;
}

function fadeGain(clip: VideoClip | AudioClip, local: number): number {
  let g = clip.volume;
  if (clip.fadeIn > 0 && local < clip.fadeIn) g *= Math.max(0, local / clip.fadeIn);
  const left = clip.duration - local;
  if (clip.fadeOut > 0 && left < clip.fadeOut) g *= Math.max(0, left / clip.fadeOut);
  return Math.min(1, Math.max(0, g));
}

function waitSeek(el: HTMLMediaElement, t: number, timeout = 1500): Promise<void> {
  return new Promise((resolve) => {
    if (Math.abs(el.currentTime - t) < 1e-3 && el.readyState >= 2) return resolve();
    const done = () => { clearTimeout(timer); el.removeEventListener('seeked', done); resolve(); };
    const timer = setTimeout(done, timeout);
    el.addEventListener('seeked', done);
    el.currentTime = t;
  });
}

export class PreviewEngine {
  readonly compositor: Compositor;
  private ctx: CanvasRenderingContext2D;
  private three = new ThreeHost({ loadModule: async (path) => (await import(/* @vite-ignore */ `/project-files/${path}?v=${Date.now()}`)).default });
  private images = new Map<string, HTMLImageElement>();
  private media = new Map<string, { el: HTMLMediaElement; url: string }>();
  private project: Project | null = null;
  private analysis: Record<string, Analysis> = {};
  private fontsKey = '';
  private token = 0;
  nodes: RenderNode[] = [];

  constructor(readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    this.compositor = new Compositor(this.ctx, 1);
  }

  /** Canvas pixel size for a display box (keeps the project aspect, capped for speed). */
  resize(displayW: number, displayH: number, dpr: number) {
    if (!this.project) return;
    const { width: W, height: H } = this.project.settings;
    const scale = Math.min(displayW / W, displayH / H) * dpr;
    const s = Math.min(scale, 1, 1280 / Math.max(W, H) * dpr);
    const w = Math.max(2, Math.round(W * s));
    const h = Math.max(2, Math.round(H * s));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.compositor.setScale(w / W);
  }

  async setProject(project: Project, analysis: Record<string, Analysis>, fonts: { family: string; url: string }[]) {
    this.project = project;
    this.analysis = analysis;
    const key = JSON.stringify(fonts) + project.tracks.map((t) => t.clips.map((c) => ('style' in c ? JSON.stringify(c.style) : '')).join()).join();
    if (key !== this.fontsKey) {
      this.fontsKey = key;
      await ensureFonts(project, fonts);
      this.compositor.clearMeasureCache();
    }
    for (const m of project.media) {
      if (m.kind !== 'image' || this.images.has(m.id)) continue;
      const img = new Image();
      img.src = mediaUrl(m, analysis, false);
      this.images.set(m.id, img);
      img.decode().catch(() => undefined);
    }
    // Drop media elements of clips that no longer exist.
    const ids = new Set(project.tracks.flatMap((t) => t.clips.map((c) => c.id)));
    for (const [id, m] of this.media) {
      if (!ids.has(id)) {
        m.el.pause();
        m.el.removeAttribute('src');
        m.el.load();
        this.media.delete(id);
      }
    }
  }

  private element(clipId: string, asset: MediaAsset, kind: 'video' | 'audio'): HTMLMediaElement {
    const url = mediaUrl(asset, this.analysis, true);
    let m = this.media.get(clipId);
    if (m && m.url !== url) {
      const t = m.el.currentTime;
      m.el.src = url;
      m.el.currentTime = t;
      m.url = url;
    }
    if (!m) {
      const el = document.createElement(kind);
      el.preload = 'auto';
      el.crossOrigin = 'anonymous';
      if (el instanceof HTMLVideoElement) el.playsInline = true;
      el.src = url;
      m = { el, url };
      this.media.set(clipId, m);
    }
    return m.el;
  }

  /** Active audio-bearing clips at t (video clips' own sound and audio-track clips). */
  private audible(project: Project, t: number) {
    const out: { clip: VideoClip | AudioClip; asset: MediaAsset; sourceTime: number; gain: number }[] = [];
    for (const track of project.tracks) {
      for (const c of track.clips) {
        if (c.type !== 'video' && c.type !== 'audio') continue;
        if (t < c.start || t >= c.start + c.duration) continue;
        const asset = findMedia(project, c.mediaId);
        if (!asset) continue;
        const local = t - c.start;
        const silent = track.muted || c.muted || !asset.probe.hasAudio;
        out.push({ clip: c, asset, sourceTime: c.in + local * c.speed, gain: silent ? 0 : fadeGain(c, local) });
      }
    }
    return out;
  }

  /** Draw the frame at t. While paused, waits until every video is exactly at its source time. */
  async render(t: number, playing: boolean): Promise<void> {
    const project = this.project;
    if (!project) return;
    const token = ++this.token;
    const nodes = evaluateFrame(project, t);
    const fps = project.settings.fps;
    const videoNodes = nodes.filter((n) => n.clip.type === 'video');
    const active = new Set<string>();
    const sources = new Map<RenderNode, HTMLVideoElement>();
    for (const n of videoNodes) {
      const asset = findMedia(project, (n.clip as VideoClip).mediaId);
      if (!asset) continue;
      const el = this.element(n.clip.id, asset, 'video') as HTMLVideoElement;
      active.add(n.clip.id);
      sources.set(n, el);
    }
    const sound = this.audible(project, t);
    for (const a of sound) {
      const el = this.element(a.clip.id, a.asset, a.clip.type === 'video' ? 'video' : 'audio');
      el.volume = a.gain;
      el.muted = a.gain === 0;
      active.add(a.clip.id);
    }
    const sourceTimes = new Map<string, { time: number; speed: number }>();
    for (const n of videoNodes) sourceTimes.set(n.clip.id, { time: n.sourceTime ?? 0, speed: (n.clip as VideoClip).speed });
    for (const a of sound) if (!sourceTimes.has(a.clip.id)) sourceTimes.set(a.clip.id, { time: a.sourceTime, speed: a.clip.speed });

    if (playing) {
      for (const [id, st] of sourceTimes) {
        const el = this.media.get(id)!.el;
        if (Math.abs(el.playbackRate - st.speed) > 1e-3) el.playbackRate = st.speed;
        if (el.paused) {
          el.currentTime = st.time;
          el.play().catch(() => undefined);
        } else if (Math.abs(el.currentTime - st.time) > 0.25) {
          el.currentTime = st.time;
        }
      }
    } else {
      await Promise.all([...sourceTimes].map(([id, st]) => {
        const el = this.media.get(id)!.el;
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - st.time) <= 0.5 / fps && el.readyState >= 2) return Promise.resolve();
        return waitSeek(el, st.time);
      }));
      if (token !== this.token) return;
    }
    for (const [id, m] of this.media) if (!active.has(id) && !m.el.paused) m.el.pause();

    await this.three.prepare(project, nodes);
    if (token !== this.token) return;
    const frameSources: FrameSources = {
      video: (n) => {
        const el = sources.get(n);
        return el && el.readyState >= 2 ? el : null;
      },
      image: (id) => {
        const img = this.images.get(id);
        return img && img.complete && img.naturalWidth > 0 ? img : null;
      },
      three: this.three,
    };
    this.compositor.render(project, nodes, frameSources);
    this.nodes = nodes;
  }

  pauseAll() {
    for (const m of this.media.values()) m.el.pause();
  }

  dispose() {
    this.pauseAll();
    this.media.clear();
  }
}
