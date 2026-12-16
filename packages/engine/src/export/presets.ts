import type { Project } from '@lynkmotion/core';
import type { H264Encoder } from '../ffmpeg.ts';

export interface PlatformPreset {
  label: string;
  /** Recommended aspect ratios ("9:16"); empty = any. */
  aspects: string[];
  maxLongSide: number;
  maxFps: number;
  maxDuration?: number;
  targetSizeMB?: number;
  maxSizeMB?: number;
  audioKbps: number;
  notes: string;
}

export const PLATFORM_PRESETS: Record<string, PlatformPreset> = {
  tiktok: { label: 'TikTok', aspects: ['9:16'], maxLongSide: 1920, maxFps: 60, maxDuration: 600, audioKbps: 160, notes: '1080×1920, up to 60 fps. Keep text inside the safe zone (bottom 20% and right edge are covered by UI).' },
  'instagram-reels': { label: 'Instagram Reels', aspects: ['9:16'], maxLongSide: 1920, maxFps: 30, maxDuration: 180, audioKbps: 160, notes: '1080×1920 at 30 fps (Instagram re-encodes higher frame rates).' },
  'instagram-feed': { label: 'Instagram Feed', aspects: ['4:5', '1:1'], maxLongSide: 1350, maxFps: 30, maxDuration: 3600, audioKbps: 160, notes: '1080×1350 (4:5) gives the most screen space in the feed.' },
  'youtube-shorts': { label: 'YouTube Shorts', aspects: ['9:16'], maxLongSide: 1920, maxFps: 60, maxDuration: 180, audioKbps: 192, notes: 'Vertical, up to 3 minutes.' },
  youtube: { label: 'YouTube', aspects: ['16:9'], maxLongSide: 3840, maxFps: 60, audioKbps: 192, notes: '16:9; uploads at 1440p+ get the better VP9/AV1 re-encode.' },
  linkedin: { label: 'LinkedIn', aspects: ['1:1', '4:5', '9:16', '16:9'], maxLongSide: 1920, maxFps: 30, maxDuration: 600, maxSizeMB: 5000, audioKbps: 160, notes: 'Square or 4:5 performs best in the feed.' },
  x: { label: 'X (Twitter)', aspects: ['16:9', '1:1', '9:16'], maxLongSide: 1920, maxFps: 60, maxDuration: 140, maxSizeMB: 512, audioKbps: 160, notes: 'Max 2:20 for most accounts.' },
  whatsapp: { label: 'WhatsApp', aspects: [], maxLongSide: 1280, maxFps: 30, targetSizeMB: 15, maxSizeMB: 16, audioKbps: 128, notes: 'Sized under 16 MB so it sends without extra compression.' },
  custom: { label: 'Custom', aspects: [], maxLongSide: 7680, maxFps: 120, audioKbps: 192, notes: 'Project size and frame rate.' },
};

export const QUALITY_LEVELS = {
  small: { crf: 23, maxrateKbps: 5000, label: 'Small file' },
  balanced: { crf: 20, maxrateKbps: 8000, label: 'Balanced' },
  high: { crf: 18, maxrateKbps: 12000, label: 'High quality' },
} as const;
export type QualityLevel = keyof typeof QUALITY_LEVELS;

export interface ExportOptions {
  preset?: string;
  quality?: QualityLevel;
  targetSizeMB?: number;
  out?: string;
  /** Normalise loudness to −14 LUFS (default true). */
  normalize?: boolean;
  range?: { start: number; end: number };
  /** libx264 speed preset (default medium). */
  x264Preset?: 'ultrafast' | 'veryfast' | 'faster' | 'fast' | 'medium' | 'slow' | 'slower' | 'veryslow';
  /**
   * H.264 encoder (default: `encoderFor(process.platform)`, VideoToolbox on a Mac). Target-size
   * exports always use libx264 two-pass; a failing VideoToolbox falls back to libx264.
   */
  encoder?: H264Encoder;
  /** Parallel render pages (default: CPU cores − 1, max 4; 1 for short clips). */
  workers?: number;
  /** Cancels the export: its encoders are stopped and it rejects with the signal's reason. */
  signal?: AbortSignal;
}

export interface EncodeSettings {
  preset: string;
  width: number;
  height: number;
  fps: number;
  crf: number;
  maxrateKbps: number;
  bufsizeKbps: number;
  targetVideoKbps?: number;
  audioKbps: number;
  x264Preset: string;
  loudnessTarget: number;
  warnings: string[];
}

function aspectName(w: number, h: number) {
  const r = w / h;
  const known: [string, number][] = [['9:16', 9 / 16], ['4:5', 0.8], ['1:1', 1], ['16:9', 16 / 9], ['4:3', 4 / 3], ['3:4', 0.75]];
  return known.find(([, v]) => Math.abs(v - r) < 0.02)?.[0] ?? `${w}:${h}`;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function resolveExportSettings(project: Pick<Project, 'settings'>, opts: ExportOptions, duration: number): EncodeSettings {
  const name = opts.preset ?? 'custom';
  const p = PLATFORM_PRESETS[name];
  if (!p) throw new Error(`Unknown export preset "${name}". Options: ${Object.keys(PLATFORM_PRESETS).join(', ')}.`);
  const q = QUALITY_LEVELS[opts.quality ?? 'balanced'];
  if (!q) throw new Error(`Unknown quality "${opts.quality}". Options: ${Object.keys(QUALITY_LEVELS).join(', ')}.`);
  const { width: W, height: H, fps: F } = project.settings;
  const warnings: string[] = [];
  const k = Math.min(1, p.maxLongSide / Math.max(W, H));
  const width = even(W * k);
  const height = even(H * k);
  const fps = Math.min(F, p.maxFps);
  if (fps < F) warnings.push(`${p.label} plays at most ${p.maxFps} fps; exporting at ${fps} fps.`);
  const aspect = aspectName(W, H);
  if (p.aspects.length && !p.aspects.includes(aspect)) warnings.push(`${p.label} expects ${p.aspects.join(' or ')}; this project is ${aspect}.`);
  if (p.maxDuration && duration > p.maxDuration) warnings.push(`${p.label} allows up to ${p.maxDuration}s; this video is ${duration.toFixed(1)}s.`);
  const factor = (width * height * fps) / (1920 * 1080 * 30);
  const maxrateKbps = Math.max(800, Math.round(q.maxrateKbps * factor));
  const target = opts.targetSizeMB ?? p.targetSizeMB;
  let audioKbps = p.audioKbps;
  let targetVideoKbps: number | undefined;
  if (target) {
    const totalKbps = (target * 8 * 1024 * 1024) / 1000 / Math.max(0.5, duration);
    audioKbps = Math.min(p.audioKbps, Math.max(64, Math.round(totalKbps * 0.15 / 16) * 16));
    targetVideoKbps = Math.max(150, Math.floor((totalKbps - audioKbps) * 0.95));
    if (targetVideoKbps > maxrateKbps) targetVideoKbps = undefined; // the size limit is not the bottleneck
  }
  return {
    preset: name, width, height, fps, crf: q.crf, maxrateKbps, bufsizeKbps: maxrateKbps * 2, targetVideoKbps, audioKbps,
    x264Preset: opts.x264Preset ?? 'medium', loudnessTarget: -14, warnings,
  };
}
