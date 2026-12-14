import { clipViewport, ease, sizeFor, type CaptionsClip, type ImageClip, type Project, type ShapeClip, type TextClip, type VideoClip } from '@lynkmotion/core';
import { applyChromaKey } from './chroma.ts';
import { resolveTextStyle, type ResolvedTextStyle } from './style.ts';
import { layoutText, type Measurer, type TextLayout } from './text-layout.ts';
import type { ThreeHost } from './three-host.ts';
import type { RenderNode } from '@lynkmotion/core';

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Drawable = CanvasImageSource & { width?: number; height?: number };

export interface FrameSources {
  /** Decoded frame for a video node at node.sourceTime (or null if not ready). */
  video(node: RenderNode): CanvasImageSource | null;
  image(mediaId: string): CanvasImageSource | null;
  three?: ThreeHost | null;
}

const BLEND: Record<string, GlobalCompositeOperation> = {
  normal: 'source-over', multiply: 'multiply', screen: 'screen', overlay: 'overlay', lighten: 'lighten', darken: 'darken', add: 'lighter',
};

function sourceSize(src: CanvasImageSource): [number, number] {
  const s = src as { videoWidth?: number; videoHeight?: number; naturalWidth?: number; naturalHeight?: number; displayWidth?: number; displayHeight?: number; width?: number | SVGAnimatedLength; height?: number | SVGAnimatedLength };
  if (s.videoWidth) return [s.videoWidth, s.videoHeight!];
  if (s.naturalWidth) return [s.naturalWidth, s.naturalHeight!];
  if (s.displayWidth) return [s.displayWidth, s.displayHeight!];
  return [Number(s.width) || 1, Number(s.height) || 1];
}

export interface Point { x: number; y: number }
/** Where a clip was drawn in the last frame, in project pixels (for selection and dragging in the viewer). */
/** Where a clip was drawn; `viewport` is the rectangle it was clipped to, when it has one. */
export interface DrawnBox { clipId: string; trackId: string; corners: [Point, Point, Point, Point]; viewport?: { x: number; y: number; width: number; height: number } }

/** Point-in-convex-quad test (corners in drawing order). */
export function pointInQuad(p: Point, q: readonly Point[]): boolean {
  let sign = 0;
  for (let i = 0; i < q.length; i++) {
    const a = q[i];
    const b = q[(i + 1) % q.length];
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (Math.abs(cross) < 1e-9) continue;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Draws evaluated nodes onto a 2D canvas. Same code for preview and export. */
export class Compositor {
  /** Boxes of the last rendered frame, bottom → top. */
  boxes: DrawnBox[] = [];
  /** Throw when a clip cannot be drawn (export, stills) instead of leaving it out (preview). */
  strict = false;
  private measureCache = new Map<string, number>();
  private scratch: OffscreenCanvas | HTMLCanvasElement | null = null;
  readonly measurer: Measurer;

  constructor(private ctx: Ctx, private scale = 1) {
    this.measurer = {
      measure: (text, font, spacing) => {
        const key = `${font}|${spacing}|${text}`;
        let w = this.measureCache.get(key);
        if (w === undefined) {
          this.ctx.save();
          this.ctx.font = font;
          (this.ctx as CanvasRenderingContext2D).letterSpacing = `${spacing}px`;
          w = this.ctx.measureText(text).width;
          this.ctx.restore();
          this.measureCache.set(key, w);
        }
        return w;
      },
    };
  }

  setScale(scale: number) {
    this.scale = scale;
  }

  clearMeasureCache() {
    this.measureCache.clear();
  }

  render(project: Project, nodes: RenderNode[], sources: FrameSources) {
    const ctx = this.ctx;
    const { width: W, height: H } = project.settings;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.fillStyle = project.settings.background;
    ctx.fillRect(0, 0, W * this.scale, H * this.scale);
    this.boxes = [];
    for (const node of nodes) {
      try {
        this.drawNode(project, node, sources);
      } catch (e) {
        if (this.strict) throw new Error(`Could not draw clip ${node.clip.id} (${node.clip.type}): ${(e as Error)?.message ?? e}`);
        console.warn(`[lynk] failed to draw ${node.clip.id}:`, e);
      }
    }
  }

  private drawNode(project: Project, node: RenderNode, sources: FrameSources) {
    const ctx = this.ctx;
    const { width: W, height: H } = project.settings;
    const S = this.scale;
    ctx.save();
    ctx.setTransform(S, 0, 0, S, 0, 0);
    if (node.solid) {
      ctx.globalAlpha = node.solid.alpha;
      ctx.fillStyle = node.solid.color;
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
      return;
    }
    if (node.opacity <= 0.001 || Math.abs(node.scaleX) < 1e-4 || Math.abs(node.scaleY) < 1e-4) {
      ctx.restore();
      return;
    }
    const clip = node.clip;
    let mediaSrc: CanvasImageSource | null = null;
    if (clip.type === 'video' || clip.type === 'image') {
      mediaSrc = clip.type === 'video' ? sources.video(node) : sources.image(clip.mediaId);
      if (!mediaSrc && this.strict) throw new Error(clip.type === 'image' ? `image media ${clip.mediaId} could not be loaded` : `no video frame for media ${clip.mediaId}`);
    }
    if (node.viewport) {
      const v = node.viewport;
      ctx.beginPath();
      ctx.rect(v.x, v.y, v.width, v.height);
      ctx.clip();
    }
    ctx.globalAlpha = node.opacity;
    ctx.globalCompositeOperation = BLEND[node.blendMode] ?? 'source-over';
    if (mediaSrc && (clip.type === 'video' || clip.type === 'image') && clip.background) this.drawBackground(project, node, clip, mediaSrc);
    const f = node.filters;
    const parts: string[] = [];
    if (f.blur > 0.01) parts.push(`blur(${(f.blur * S).toFixed(2)}px)`);
    if (f.brightness !== 1) parts.push(`brightness(${f.brightness})`);
    if (f.contrast !== 1) parts.push(`contrast(${f.contrast})`);
    if (f.saturate !== 1) parts.push(`saturate(${f.saturate})`);
    if (f.grayscale) parts.push(`grayscale(${f.grayscale})`);
    if (f.hueRotate) parts.push(`hue-rotate(${f.hueRotate}deg)`);
    ctx.filter = parts.length ? parts.join(' ') : 'none';
    ctx.translate(node.x, node.y);
    ctx.rotate((node.rotation * Math.PI) / 180);
    ctx.scale(node.scaleX, node.scaleY);

    switch (clip.type) {
      case 'video':
      case 'image':
        if (mediaSrc) this.drawMedia(project, node, clip, mediaSrc);
        break;
      case 'text':
        this.drawText(project, node, clip);
        break;
      case 'captions':
        this.drawCaptions(project, node, clip);
        break;
      case 'shape':
        this.drawShape(node, clip);
        break;
      case 'three': {
        const canvas = sources.three?.render(node, project, S);
        if (!canvas && this.strict) throw new Error(`scene ${clip.scene} is not ready`);
        if (canvas) this.withBox(node, W, H, () => ctx.drawImage(canvas, 0, 0, W, H));
        break;
      }
    }
    ctx.restore();
  }

  /** Topmost clip drawn at a point (project pixels) in the last frame. */
  hitTest(x: number, y: number): DrawnBox | null {
    const inside = (v: DrawnBox['viewport']) => !v || (x >= v.x && x <= v.x + v.width && y >= v.y && y <= v.y + v.height);
    for (let i = this.boxes.length - 1; i >= 0; i--) {
      const b = this.boxes[i];
      if (inside(b.viewport) && pointInQuad({ x, y }, b.corners)) return b;
    }
    return null;
  }

  /** Position a w×h box by its anchor and apply the wipe mask, then draw. */
  private withBox(node: RenderNode, w: number, h: number, draw: () => void) {
    const ctx = this.ctx;
    ctx.translate(-node.anchorX * w, -node.anchorY * h);
    if (typeof ctx.getTransform === 'function') {
      const m = ctx.getTransform();
      const S = this.scale;
      const pt = (x: number, y: number): Point => ({ x: (m.a * x + m.c * y + m.e) / S, y: (m.b * x + m.d * y + m.f) / S });
      this.boxes.push({ clipId: node.clip.id, trackId: node.trackId, corners: [pt(0, 0), pt(w, 0), pt(w, h), pt(0, h)], ...(node.viewport ? { viewport: { ...node.viewport } } : {}) });
    }
    if (node.wipe && node.wipe.progress < 1) {
      const p = Math.max(0, node.wipe.progress);
      const pad = Math.max(w, h);
      ctx.beginPath();
      switch (node.wipe.direction) {
        case 'right': ctx.rect(-pad, -pad, pad + w * p, h + 2 * pad); break;
        case 'left': ctx.rect(w * (1 - p), -pad, w * p + pad, h + 2 * pad); break;
        case 'down': ctx.rect(-pad, -pad, w + 2 * pad, pad + h * p); break;
        case 'up': ctx.rect(-pad, h * (1 - p), w + 2 * pad, h * p + pad); break;
      }
      ctx.clip();
    }
    draw();
  }

  /**
   * The viewport behind a fitted clip: its own frame blurred and darkened, or a colour. Unrotated.
   * It comes and goes with the clip: moved by slides and pushes, cut by wipes.
   */
  private drawBackground(project: Project, node: RenderNode, clip: VideoClip | ImageClip, src: CanvasImageSource) {
    const bg = clip.background!;
    const vp = clipViewport(project, clip);
    const area = { ...vp, x: vp.x + (node.move?.x ?? 0), y: vp.y + (node.move?.y ?? 0) };
    const ctx = this.ctx;
    ctx.save();
    if (node.wipe && node.wipe.progress < 1) {
      const p = Math.max(0, node.wipe.progress);
      const { x, y, width: w, height: h } = area;
      ctx.beginPath();
      switch (node.wipe.direction) {
        case 'right': ctx.rect(x, y, w * p, h); break;
        case 'left': ctx.rect(x + w * (1 - p), y, w * p, h); break;
        case 'down': ctx.rect(x, y, w, h * p); break;
        case 'up': ctx.rect(x, y + h * (1 - p), w, h * p); break;
      }
      ctx.clip();
    }
    if (bg.type === 'color') {
      ctx.fillStyle = bg.color;
      ctx.fillRect(area.x, area.y, area.width, area.height);
    } else {
      const [sw, sh] = sourceSize(src);
      // a little larger than the viewport, so the blur does not fade out at its edges
      const pad = bg.amount * 2;
      const s = Math.max((area.width + 2 * pad) / sw, (area.height + 2 * pad) / sh);
      const w = sw * s;
      const h = sh * s;
      ctx.filter = `blur(${(bg.amount * this.scale).toFixed(2)}px) brightness(${1 - bg.dim})`;
      ctx.drawImage(src, area.x + (area.width - w) / 2, area.y + (area.height - h) / 2, w, h);
    }
    ctx.restore();
  }

  private drawMedia(project: Project, node: RenderNode, clip: VideoClip | ImageClip, src: CanvasImageSource) {
    const [pw, ph] = sourceSize(src);
    const media = project.media.find((m) => m.id === clip.mediaId);
    const display = media?.probe.width && media.probe.height ? { width: media.probe.width, height: media.probe.height } : undefined;
    // core's geometry, computed on the pixels of the frame we have (proxy or decoded frame)
    const { w, h, crop } = sizeFor(pw, ph, clip, clipViewport(project, clip), display);
    const { sx, sy, sw, sh } = crop;
    let drawable: CanvasImageSource = src;
    let dsx = sx, dsy = sy, dsw = sw, dsh = sh;
    if (clip.chromaKey) {
      const maxSide = 1280;
      const k = Math.min(1, maxSide / Math.max(sw, sh));
      const cw = Math.max(1, Math.round(sw * k));
      const chh = Math.max(1, Math.round(sh * k));
      const scratch = this.getScratch(cw, chh);
      const sctx = scratch.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      sctx.clearRect(0, 0, cw, chh);
      sctx.drawImage(src, sx, sy, sw, sh, 0, 0, cw, chh);
      const img = sctx.getImageData(0, 0, cw, chh);
      applyChromaKey(img, clip.chromaKey);
      sctx.putImageData(img, 0, 0);
      drawable = scratch;
      dsx = 0; dsy = 0; dsw = cw; dsh = chh;
    }
    this.withBox(node, w, h, () => this.ctx.drawImage(drawable, dsx, dsy, dsw, dsh, 0, 0, w, h));
  }

  private getScratch(w: number, h: number) {
    if (!this.scratch) {
      this.scratch = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : document.createElement('canvas');
    }
    if (this.scratch.width !== w) this.scratch.width = w;
    if (this.scratch.height !== h) this.scratch.height = h;
    return this.scratch;
  }

  layout(text: string, style: ResolvedTextStyle): TextLayout {
    return layoutText(text, style, this.measurer);
  }

  private applyShadow(style: ResolvedTextStyle, node: RenderNode) {
    const ctx = this.ctx;
    if (!style.shadow) return;
    const k = this.scale * Math.abs(node.scaleX);
    ctx.shadowColor = style.shadow.color;
    ctx.shadowBlur = style.shadow.blur * k;
    ctx.shadowOffsetX = style.shadow.x * k;
    ctx.shadowOffsetY = style.shadow.y * k;
  }

  private clearShadow() {
    const ctx = this.ctx;
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }

  private drawBackgrounds(layout: TextLayout, style: ResolvedTextStyle) {
    const bg = style.background;
    if (!bg) return;
    const ctx = this.ctx;
    ctx.fillStyle = bg.color;
    const p = bg.padding;
    if (bg.mode === 'box') {
      ctx.beginPath();
      ctx.roundRect(-p, -p * 0.75, layout.width + 2 * p, layout.height + 1.5 * p, bg.radius);
      ctx.fill();
    } else {
      for (const line of layout.lines) {
        if (!line.words.length) continue;
        ctx.beginPath();
        ctx.roundRect(line.x - p, line.y - line.height / 2 - p * 0.4, line.width + 2 * p, line.height + p * 0.8, bg.radius);
        ctx.fill();
      }
    }
  }

  /** Draw one word (fill + stroke) at its layout position, optional per-word transform. */
  private drawWord(text: string, x: number, y: number, width: number, style: ResolvedTextStyle, color: string, opts: { scale?: number; dy?: number; alpha?: number; shadowNode?: RenderNode } = {}) {
    const ctx = this.ctx;
    ctx.save();
    if (opts.alpha !== undefined) ctx.globalAlpha *= opts.alpha;
    const s = opts.scale ?? 1;
    if (s !== 1 || opts.dy) {
      ctx.translate(x + width / 2, y + (opts.dy ?? 0));
      ctx.scale(s, s);
      ctx.translate(-(x + width / 2), -y);
    }
    if (opts.shadowNode) this.applyShadow(style, opts.shadowNode);
    if (style.stroke && style.stroke.width > 0) {
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      ctx.lineWidth = style.stroke.width * 2;
      ctx.strokeStyle = style.stroke.color;
      ctx.strokeText(text, x, y);
      this.clearShadow();
    }
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  private setFont(style: ResolvedTextStyle, layout: TextLayout) {
    const ctx = this.ctx;
    ctx.font = layout.font;
    (ctx as CanvasRenderingContext2D).letterSpacing = `${style.letterSpacing}px`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
  }

  private drawText(project: Project, node: RenderNode, clip: TextClip) {
    const style = resolveTextStyle(clip.style as Record<string, unknown>, project, 'text');
    const layout = this.layout(clip.text, style);
    this.withBox(node, layout.width, layout.height, () => {
      this.drawBackgrounds(layout, style);
      this.setFont(style, layout);
      const reveal = node.textReveal;
      const n = layout.words.length;
      const totalChars = layout.words.reduce((s, w) => s + w.text.length, 0);
      let charsLeft = reveal?.preset === 'typewriter' ? Math.floor(reveal.progress * totalChars + 1e-6) : Infinity;
      for (const w of layout.words) {
        if (!reveal) {
          this.drawWord(w.text, w.x, w.y, w.width, style, style.color, { shadowNode: node });
          continue;
        }
        switch (reveal.preset) {
          case 'typewriter': {
            if (charsLeft <= 0) break;
            const visible = w.text.slice(0, charsLeft);
            charsLeft -= w.text.length;
            this.drawWord(visible, w.x, w.y, w.width, style, style.color, { shadowNode: node });
            break;
          }
          case 'wordByWord':
            if (reveal.progress >= w.index / n - 1e-6 && reveal.localTime >= 0) this.drawWord(w.text, w.x, w.y, w.width, style, style.color, { shadowNode: node });
            break;
          case 'wordPop':
          case 'wordRise': {
            const startI = (w.index / n) * reveal.duration * 0.85;
            const d = reveal.localTime - startI;
            if (d < 0) break;
            if (reveal.preset === 'wordPop') {
              const p = Math.min(1, d / 0.25);
              this.drawWord(w.text, w.x, w.y, w.width, style, style.color, { scale: Math.max(0.01, ease('easeOutBack', p)), alpha: Math.min(1, p * 3), shadowNode: node });
            } else {
              const p = ease('easeOut', Math.min(1, d / 0.35));
              this.drawWord(w.text, w.x, w.y, w.width, style, style.color, { dy: 30 * (1 - p), alpha: p, shadowNode: node });
            }
            break;
          }
        }
      }
    });
  }

  private drawCaptions(project: Project, node: RenderNode, clip: CaptionsClip) {
    const cap = node.captions;
    if (!cap || !cap.words.length) return;
    const style = resolveTextStyle(clip.style as Record<string, unknown>, project, 'captions');
    const words = style.mode === 'oneWord' ? [cap.words[Math.max(0, cap.activeIndex)]] : cap.words;
    const active = style.mode === 'oneWord' ? 0 : cap.activeIndex;
    const layout = this.layout(words.map((w) => w.text).join(' '), style);
    const lt = cap.localTime;
    this.withBox(node, layout.width, layout.height, () => {
      if (style.mode === 'subtitle' || style.mode === 'karaoke' || style.mode === 'highlight') this.drawBackgrounds(layout, style);
      this.setFont(style, layout);
      // a caption word may contain spaces ("Lynk Motion"): map every layout token back to its caption word
      const owners: number[] = [];
      words.forEach((w, wi) => { for (let k = 0; k < Math.max(1, w.text.trim().split(/\s+/).length); k++) owners.push(wi); });
      const mapIndex = (i: number) => owners[i] ?? words.length - 1;
      layout.words.forEach((lw, i) => {
        const cw = words[mapIndex(i)];
        const isActive = mapIndex(i) === active;
        const spoken = mapIndex(i) <= active;
        const since = lt - cw.start;
        switch (style.mode) {
          case 'subtitle':
            this.drawWord(lw.text, lw.x, lw.y, lw.width, style, style.color, { shadowNode: node });
            break;
          case 'karaoke':
            this.drawWord(lw.text, lw.x, lw.y, lw.width, style, spoken ? style.activeColor : style.color, { shadowNode: node });
            break;
          case 'highlight': {
            if (isActive && style.activeBackground) {
              const ctx = this.ctx;
              const p = Math.min(1, Math.max(0, since / 0.12));
              ctx.save();
              ctx.fillStyle = style.activeBackground;
              const padX = style.fontSize * 0.18;
              const padY = style.fontSize * 0.08;
              const grow = 0.85 + 0.15 * ease('easeOutBack', p);
              const bw = (lw.width + 2 * padX) * grow;
              const bh = (layout.lineHeightPx * 0.95 + padY) * grow;
              ctx.beginPath();
              ctx.roundRect(lw.x + lw.width / 2 - bw / 2, lw.y - bh / 2, bw, bh, style.fontSize * 0.18);
              ctx.fill();
              ctx.restore();
            }
            this.drawWord(lw.text, lw.x, lw.y, lw.width, style, isActive ? style.activeColor : style.color, { shadowNode: node });
            break;
          }
          case 'wordPop': {
            if (!spoken) break;
            const p = Math.min(1, Math.max(0, since / 0.16));
            const scale = isActive ? 0.6 + 0.4 * ease('easeOutBack', p) + 0.06 : 1;
            this.drawWord(lw.text, lw.x, lw.y, lw.width, style, isActive ? style.activeColor : style.color, { scale, alpha: Math.min(1, p * 2.5 + (isActive ? 0 : 1)), shadowNode: node });
            break;
          }
          case 'oneWord': {
            const p = Math.min(1, Math.max(0, since / 0.14));
            this.drawWord(lw.text, lw.x, lw.y, lw.width, style, style.activeColor, { scale: 0.75 + 0.25 * ease('easeOutBack', p), shadowNode: node });
            break;
          }
        }
      });
    });
  }

  private drawShape(node: RenderNode, clip: ShapeClip) {
    const ctx = this.ctx;
    const w = node.width ?? clip.width;
    const h = node.height ?? clip.height;
    this.withBox(node, w, h, () => {
      let fill: string | CanvasGradient = clip.fill ?? '#ffffff';
      if (clip.gradient) {
        const a = ((clip.gradient.angle - 90) * Math.PI) / 180;
        const cx = w / 2, cy = h / 2;
        const r = Math.abs(w / 2 * Math.cos(a)) + Math.abs(h / 2 * Math.sin(a));
        const g = ctx.createLinearGradient(cx - Math.cos(a) * r, cy - Math.sin(a) * r, cx + Math.cos(a) * r, cy + Math.sin(a) * r);
        g.addColorStop(0, clip.gradient.from);
        g.addColorStop(1, clip.gradient.to);
        fill = g;
      }
      ctx.fillStyle = fill;
      ctx.beginPath();
      switch (clip.shape) {
        case 'rect':
          ctx.roundRect(0, 0, w, h, Math.min(clip.radius, w / 2, h / 2));
          break;
        case 'ellipse':
          ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
          break;
        case 'line':
          ctx.roundRect(0, 0, w, h, Math.min(clip.radius || h / 2, h / 2));
          break;
        case 'progress':
          ctx.roundRect(0, 0, Math.max(0, w * (node.progress ?? 0)), h, Math.min(clip.radius, h / 2));
          break;
      }
      ctx.fill();
      if (clip.stroke && clip.stroke.width > 0) {
        ctx.lineWidth = clip.stroke.width;
        ctx.strokeStyle = clip.stroke.color;
        ctx.stroke();
      }
    });
  }
}

export type { Drawable };
