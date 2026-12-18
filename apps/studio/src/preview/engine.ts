/**
 * Live preview: the export compositor drawing from <video>/<audio> elements
 * that follow the playhead. Paused frames wait for exact seeks; playback lets
 * the media play and corrects drift.
 *
 * Media elements are pooled per media file, not made per clip: one element plays each clip on screen,
 * and while playing one spare element is cued at the next clip's first frame, so a cut switches to an
 * element that is already there. A cut between two clips that continue each other in the source (a
 * plain split) keeps playing the same element. 200 cuts of one source use two elements.
 */
import { findMedia, type AudioClip, type Analysis, type Envelope, type MediaAsset, type Project, type VideoClip } from '@lynkmotion/core';
import { denoisedUrl, denoiseRoute } from './denoiseRoute.ts';
import { slotGains } from './slotGains.ts';
import { Compositor, ensureFonts, evaluateFrame, ThreeHost, type FrameSources, type RenderNode } from '@lynkmotion/renderer';

function mediaUrl(asset: MediaAsset, analysis: Record<string, Analysis>, preferProxy: boolean): string {
  if (preferProxy && asset.kind === 'video' && analysis[asset.id]) return `/cache/proxies/${asset.id}.mp4`;
  return `/api/media/${encodeURIComponent(asset.id)}`;
}

/** Key suffix of the audio use that plays the cleaned file of a video clip. */
const DENOISED_SUFFIX = '#denoised';

/** Seconds the next clip is cued ahead of its start. */
const PREROLL_S = 3;

type MediaKind = 'video' | 'audio';

/** A pooled media element: free, playing a clip, or cued for the next one. */
interface Slot {
  el: HTMLMediaElement;
  url: string;
  mediaId: string;
  kind: MediaKind;
  /** The clip it plays or is cued for; null when free. */
  clipId: string | null;
  /** The source time it was cued at for `clipId` (null when it plays). */
  cued: number | null;
}

/** A clip at the playhead that needs a media element this frame. */
interface Use {
  clip: VideoClip | AudioClip;
  asset: MediaAsset;
  kind: MediaKind;
  time: number;
  speed: number;
  /** Volume, when the clip is heard now (undefined for a video node outside its clip's own range). */
  gain?: number;
}

/** How long a paused frame waits for a video to seek or an image to load before it is drawn without it. */
const PAUSED_WAIT_MS = 1500;

function waitSeek(el: HTMLMediaElement, t: number, timeout = PAUSED_WAIT_MS): Promise<void> {
  return new Promise((resolve) => {
    if (Math.abs(el.currentTime - t) < 1e-3 && el.readyState >= 2) return resolve();
    const done = () => { clearTimeout(timer); el.removeEventListener('seeked', done); resolve(); };
    const timer = setTimeout(done, timeout);
    el.addEventListener('seeked', done);
    el.currentTime = t;
  });
}

/** Resolves when `p` settles or after `timeout` ms, whichever comes first. */
function settledWithin(p: Promise<unknown>, timeout = PAUSED_WAIT_MS): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeout);
    p.then(() => undefined, () => undefined).then(() => { clearTimeout(timer); resolve(); });
  });
}

export class PreviewEngine {
  readonly compositor: Compositor;
  private ctx: CanvasRenderingContext2D;
  /** Versions of the scene files, from the server: a new one reloads the scene, as in the export. */
  private sceneVersions: Record<string, number> = {};
  private three = new ThreeHost({
    version: (path) => this.sceneVersions[path],
    loadModule: async (path, version) => (await import(/* @vite-ignore */ `/project-files/${path}?v=${version}`)).default,
  });
  private images = new Map<string, HTMLImageElement>();
  /** Each image's decode, started once when it enters the project. */
  private decoded = new Map<string, Promise<void>>();
  /** Images the last paused frame was drawn without, because they had not loaded in time. */
  private missing = new Set<string>();
  /** Called when an image the last paused frame was drawn without has loaded: draw that frame again. */
  onLateImage: (() => void) | null = null;
  private slots: Slot[] = [];
  private envelopes: ReadonlyMap<string, Envelope> = new Map();
  /** Media whose cleaned audio file ("Ruis weg") exists: clips asking for it play it, the others and the rest play the original. */
  private denoised: ReadonlySet<string> = new Set();
  /**
   * One shared AudioContext. A media element can be wrapped by createMediaElementSource only once, so the
   * GainNode of each pooled element is kept here, created lazily on the element's first play.
   */
  private audioCtx: AudioContext | null = null;
  private gains = new WeakMap<HTMLMediaElement, GainNode>();
  /** Elements Web Audio could not take: they keep the plain `el.volume` (capped at 1) so they never go silent. */
  private plain = new WeakSet<HTMLMediaElement>();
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

  /** The clips' audio envelopes (ducking, levelling), from the store: applied to the gains at the next render. */
  setAudioData(envelopes: ReadonlyMap<string, Envelope>) {
    this.envelopes = envelopes;
  }

  /** The media with a ready noise-free audio file, from the server: used from the next render. */
  setDenoised(ready: ReadonlySet<string>) {
    this.denoised = ready;
  }

  /** Test hook: the gain a clip's element plays at now (the GainNode value, else el.volume). */
  gainOf(clipId: string): number | undefined {
    // a video clip with a cleaned file is heard from its extra slot; its own element is silent
    const slot = this.slots.find((s) => s.clipId === `${clipId}${DENOISED_SUFFIX}`) ?? this.slots.find((s) => s.clipId === clipId);
    if (!slot) return undefined;
    return this.gains.get(slot.el)?.gain.value ?? slot.el.volume;
  }

  /** The shared context, resumed: it runs from the play gesture, and routed elements are silent while it is suspended. */
  private audioContext(): AudioContext | null {
    if (!this.audioCtx) {
      const Ctor = typeof AudioContext === 'undefined' ? undefined : AudioContext;
      if (!Ctor) return null;
      try { this.audioCtx = new Ctor(); } catch { return null; }
    }
    if (this.audioCtx.state === 'suspended') void this.audioCtx.resume().catch(() => undefined);
    return this.audioCtx;
  }

  /** Route the element through a GainNode (once per element), or null when Web Audio is unavailable. */
  private gainNode(el: HTMLMediaElement, ensure: boolean): GainNode | null {
    const have = this.gains.get(el);
    if (!ensure) return have ?? null;
    const ctx = this.audioContext();
    if (have || this.plain.has(el)) return have ?? null;
    if (!ctx) { this.plain.add(el); return null; }
    try {
      const node = ctx.createGain();
      ctx.createMediaElementSource(el).connect(node);
      node.connect(ctx.destination);
      this.gains.set(el, node);
      return node;
    } catch {
      this.plain.add(el);
      return null;
    }
  }

  /** Play a clip's gain: through the GainNode (above 100% allowed, el.volume stays 1), else capped on the element. */
  private applyGain(el: HTMLMediaElement, gain: number, playing: boolean) {
    // Routed on first play only: a paused frame never wakes the audio context.
    const node = this.gainNode(el, playing);
    if (node) {
      el.volume = 1;
      node.gain.value = gain;
    } else {
      el.volume = Math.min(1, gain);
    }
    el.muted = gain === 0;
  }

  async setProject(project: Project, analysis: Record<string, Analysis>, fonts: { family: string; url: string }[], sceneVersions: Record<string, number> = {}) {
    this.project = project;
    this.analysis = analysis;
    this.sceneVersions = sceneVersions;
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
      const id = m.id;
      this.decoded.set(id, img.decode().then(() => {
        if (this.missing.delete(id)) this.onLateImage?.();
      }, () => undefined));
    }
    // Drop the elements of media that is no longer in the project.
    const media = new Set(project.media.map((m) => m.id));
    for (const slot of [...this.slots]) if (!media.has(slot.mediaId)) this.drop(slot);
  }

  private drop(slot: Slot) {
    slot.el.pause();
    slot.el.removeAttribute('src');
    slot.el.load();
    this.slots.splice(this.slots.indexOf(slot), 1);
  }

  /** The file a clip's element plays: the cleaned audio for an audio clip with "Ruis weg" (when ready), else the media. */
  private urlFor(asset: MediaAsset, kind: MediaKind, clip?: VideoClip | AudioClip): string {
    // an audio element of a clip with "Ruis weg" is either the audio clip itself ('swap') or a video clip's extra slot
    if (clip && kind === 'audio' && denoiseRoute(clip, this.denoised) !== 'source') return denoisedUrl(asset.id);
    return mediaUrl(asset, this.analysis, true);
  }

  private create(asset: MediaAsset, kind: MediaKind, clip?: VideoClip | AudioClip): Slot {
    const url = this.urlFor(asset, kind, clip);
    const el = document.createElement(kind);
    el.preload = 'auto';
    el.crossOrigin = 'anonymous';
    if (el instanceof HTMLVideoElement) el.playsInline = true;
    el.src = url;
    const slot: Slot = { el, url, mediaId: asset.id, kind, clipId: null, cued: null };
    this.slots.push(slot);
    return slot;
  }

  /** Point a slot at the current URL of its media (the proxy replaces the original once it exists). */
  private refreshUrl(slot: Slot, asset: MediaAsset, clip?: VideoClip | AudioClip) {
    const url = this.urlFor(asset, slot.kind, clip);
    if (slot.url === url) return;
    const t = slot.el.currentTime;
    slot.el.src = url;
    slot.el.currentTime = t;
    slot.url = url;
  }

  /** Active media-bearing clips at t: video nodes (drawn) and every clip that can be heard. */
  private uses(project: Project, t: number, videoNodes: RenderNode[]): Map<string, Use> {
    const out = new Map<string, Use>();
    for (const n of videoNodes) {
      const clip = n.clip as VideoClip;
      const asset = findMedia(project, clip.mediaId);
      if (asset) out.set(clip.id, { clip, asset, kind: 'video', time: n.sourceTime ?? 0, speed: clip.speed });
    }
    for (const a of this.audible(project, t)) {
      // a video clip with a cleaned file: its own element is silent, an audio element plays the file at the clip's gain
      const extra = denoiseRoute(a.clip, this.denoised) === 'extra';
      const gain = extra ? 0 : a.gain;
      const u = out.get(a.clip.id);
      if (u) u.gain = gain;
      else out.set(a.clip.id, { clip: a.clip, asset: a.asset, kind: a.clip.type === 'video' ? 'video' : 'audio', time: a.sourceTime, speed: a.clip.speed, gain });
      if (extra) out.set(`${a.clip.id}${DENOISED_SUFFIX}`, { clip: a.clip, asset: a.asset, kind: 'audio', time: a.sourceTime, speed: a.clip.speed, gain: a.gain });
    }
    return out;
  }

  /** Give every use an element: its own from the last frame, else the free one of its media closest to its source time, else a new one. */
  private assign(uses: Map<string, Use>): Map<string, Slot> {
    const assigned = new Map<string, Slot>();
    const taken = new Set<Slot>();
    for (const [id, u] of uses) {
      const own = this.slots.find((s) => s.clipId === id && s.mediaId === u.asset.id && s.kind === u.kind);
      if (own) { assigned.set(id, own); taken.add(own); }
    }
    for (const [id, u] of uses) {
      if (assigned.has(id)) continue;
      let best: Slot | null = null;
      for (const s of this.slots) {
        if (taken.has(s) || s.mediaId !== u.asset.id || s.kind !== u.kind) continue;
        if (!best || Math.abs(s.el.currentTime - u.time) < Math.abs(best.el.currentTime - u.time)) best = s;
      }
      const slot = best ?? this.create(u.asset, u.kind, u.clip);
      // Heard only when the clip is: a slot that played another clip keeps no volume of its own.
      if (u.gain === undefined) slot.el.muted = true;
      assigned.set(id, slot);
      taken.add(slot);
    }
    for (const [id, slot] of assigned) {
      slot.clipId = id;
      slot.cued = null;
      const u = uses.get(id)!;
      this.refreshUrl(slot, u.asset, u.clip);
    }
    return assigned;
  }

  /**
   * While playing: cue a spare element at the first frame of each clip that starts next (within a few
   * seconds), unless that clip continues one that is playing now in the same element.
   */
  private preroll(project: Project, t: number, uses: Map<string, Use>, assigned: Map<string, Slot>): Set<Slot> {
    const cued = new Set<Slot>();
    let next = Infinity;
    for (const track of project.tracks) {
      for (const c of track.clips) {
        if ((c.type === 'video' || c.type === 'audio') && c.start > t + 1e-6 && c.start < next) next = c.start;
      }
    }
    if (next - t > PREROLL_S) return cued;
    const fps = project.settings.fps;
    const busy = new Set(assigned.values());
    for (const track of project.tracks) {
      for (const c of track.clips) {
        if ((c.type !== 'video' && c.type !== 'audio') || Math.abs(c.start - next) > 1e-6 || uses.has(c.id)) continue;
        const asset = findMedia(project, c.mediaId);
        if (!asset) continue;
        const kind: MediaKind = c.type;
        const continues = [...uses.values()].some((u) => u.asset.id === asset.id && u.kind === kind && Math.abs(u.speed - c.speed) < 1e-6
          && Math.abs(u.clip.in + u.clip.duration * u.clip.speed - c.in) < 0.5 / fps && Math.abs(u.clip.start + u.clip.duration - c.start) < 0.5 / fps);
        if (continues) continue;
        const slot = this.slots.find((s) => s.clipId === c.id && !busy.has(s) && s.mediaId === asset.id && s.kind === kind)
          ?? this.slots.find((s) => !busy.has(s) && !cued.has(s) && s.mediaId === asset.id && s.kind === kind)
          ?? this.create(asset, kind, c);
        this.refreshUrl(slot, asset, c);
        if (slot.clipId !== c.id || slot.cued === null) {
          slot.clipId = c.id;
          slot.cued = c.in;
          if (!slot.el.paused) slot.el.pause();
          slot.el.muted = true;
          if (Math.abs(slot.el.currentTime - c.in) > 1e-3) slot.el.currentTime = c.in;
        }
        cued.add(slot);
        busy.add(slot);
      }
    }
    return cued;
  }

  /** Active audio-bearing clips at t (video clips' own sound and audio-track clips). */
  private audible(project: Project, t: number) {
    const gains = slotGains(project, this.envelopes, t);
    const out: { clip: VideoClip | AudioClip; asset: MediaAsset; sourceTime: number; gain: number }[] = [];
    for (const track of project.tracks) {
      for (const c of track.clips) {
        if (c.type !== 'video' && c.type !== 'audio') continue;
        const gain = gains.get(c.id);
        const asset = findMedia(project, c.mediaId);
        if (gain === undefined || !asset) continue;
        out.push({ clip: c, asset, sourceTime: c.in + (t - c.start) * c.speed, gain });
      }
    }
    return out;
  }

  /**
   * Draw the frame at t. While paused, waits until every video is exactly at its source time. While
   * playing, the media plays at `rate` times its clip's speed; at a rate of 0 or below (held, or
   * backwards) the media cannot play, so it is paused and set to each frame's time without waiting.
   */
  async render(t: number, playing: boolean, rate = 1): Promise<void> {
    const project = this.project;
    if (!project) return;
    const token = ++this.token;
    const nodes = evaluateFrame(project, t);
    const fps = project.settings.fps;
    const videoNodes = nodes.filter((n) => n.clip.type === 'video');
    const uses = this.uses(project, t, videoNodes);
    const assigned = this.assign(uses);
    const cued = playing && rate > 0 ? this.preroll(project, t, uses, assigned) : new Set<Slot>();
    for (const [id, u] of uses) {
      if (u.gain === undefined) continue;
      const el = assigned.get(id)!.el;
      this.applyGain(el, u.gain, playing && rate > 0);
    }
    const sources = new Map<RenderNode, HTMLVideoElement>();
    for (const n of videoNodes) {
      const slot = assigned.get(n.clip.id);
      if (slot) sources.set(n, slot.el as HTMLVideoElement);
    }

    // Free the rest (paused in the same pass the next element starts in, so a cut never sounds twice),
    // and keep one spare element per media file, none when one is cued.
    const inUse = new Set(assigned.values());
    const spare = new Set([...cued].map((c) => `${c.kind}:${c.mediaId}`));
    for (const slot of [...this.slots]) {
      if (cued.has(slot) || inUse.has(slot)) continue;
      slot.clipId = null;
      slot.cued = null;
      if (!slot.el.paused) slot.el.pause();
      const key = `${slot.kind}:${slot.mediaId}`;
      if (spare.has(key)) this.drop(slot);
      else spare.add(key);
    }

    if (playing && rate > 0) {
      for (const [id, u] of uses) {
        const el = assigned.get(id)!.el;
        const speed = u.speed * rate;
        if (Math.abs(el.playbackRate - speed) > 1e-3) el.playbackRate = speed;
        if (el.paused) {
          // A cued element is already at (or a frame before) this time: seeking again would stall it.
          if (Math.abs(el.currentTime - u.time) > 2 / fps) el.currentTime = u.time;
          el.play().catch(() => undefined);
        } else if (Math.abs(el.currentTime - u.time) > 0.25 * Math.max(1, rate)) {
          el.currentTime = u.time;
        }
      }
    } else if (playing) {
      for (const [id, u] of uses) {
        const el = assigned.get(id)!.el;
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - u.time) > 0.5 / fps) el.currentTime = u.time;
      }
    } else {
      await Promise.all([...uses].map(([id, u]) => {
        const el = assigned.get(id)!.el;
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - u.time) <= 0.5 / fps && el.readyState >= 2) return Promise.resolve();
        return waitSeek(el, u.time);
      }));
      // A paused frame waits for its images as it waits for its videos, and as long: an image that
      // takes longer is drawn once it has loaded (onLateImage), not waited for by every frame.
      await Promise.all(nodes.map((n) => (n.clip.type === 'image' ? settledWithin(this.decoded.get(n.clip.mediaId) ?? Promise.resolve()) : undefined)));
      if (token !== this.token) return;
    }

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
    if (!playing) {
      this.missing.clear();
      for (const n of nodes) if (n.clip.type === 'image' && !frameSources.image(n.clip.mediaId)) this.missing.add(n.clip.mediaId);
    }
  }

  pauseAll() {
    for (const s of this.slots) s.el.pause();
  }

  /** Release every element (its decoder goes now, not at some later collection) and close the audio. */
  dispose() {
    for (const slot of [...this.slots]) this.drop(slot);
    void this.audioCtx?.close().catch(() => undefined);
    this.audioCtx = null;
  }
}
