/**
 * Pure helpers for the export dialog: which platforms it offers, what an export will look like and
 * roughly weigh, one progress value over all export stages, and whether Claude has connected.
 */

/** The platform cards of the export dialog, in their order (engine preset ids). */
export const EXPORT_PLATFORMS = ['tiktok', 'instagram-reels', 'youtube-shorts', 'instagram-feed', 'whatsapp', 'custom'] as const;

export interface PlatformLimits { maxLongSide: number; maxFps: number; audioKbps?: number; targetSizeMB?: number }
export interface QualityCap { maxrateKbps: number }

/**
 * With CRF the video seldom reaches its bitrate cap: about half the cap is typical for short social
 * footage. The estimate is a guide, shown with "±".
 */
const TYPICAL_SHARE_OF_CAP = 0.5;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** Size, frame rate and frame count of the export, and an estimate of the file size in MB. Mirrors the engine's resolveExportSettings. */
export function exportPlan(
  settings: { width: number; height: number; fps: number }, platform: PlatformLimits, quality: QualityCap, duration: number, targetSizeMB?: number,
) {
  const k = Math.min(1, platform.maxLongSide / Math.max(settings.width, settings.height));
  const width = even(settings.width * k);
  const height = even(settings.height * k);
  const fps = Math.min(settings.fps, platform.maxFps);
  const frames = Math.max(1, Math.round(Math.max(0, duration) * fps));
  const factor = (width * height * fps) / (1920 * 1080 * 30);
  const videoKbps = Math.max(800, quality.maxrateKbps * factor) * TYPICAL_SHARE_OF_CAP;
  let mb = (Math.max(0, duration) * (videoKbps + (platform.audioKbps ?? 160)) * 1000) / 8 / 1048576;
  const target = targetSizeMB ?? platform.targetSizeMB;
  if (target && target > 0) mb = Math.min(mb, target);
  return { width, height, fps, frames, mb };
}

/** 38 → "0:38", 61.6 → "1:02". */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A size in MB in the language's number format; at least 1 when rounded to whole numbers. */
export function formatMB(mb: number, lang: string, digits = 1): string {
  const v = digits === 0 ? Math.max(1, Math.round(mb)) : mb;
  return new Intl.NumberFormat(lang, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v);
}

interface JobLike { status: 'running' | 'done' | 'error'; stage: string; progress: number }

/** Where each engine stage starts and ends on one 0 to 1 bar. */
const STAGE_SPAN: Record<string, [number, number]> = {
  prepare: [0, 0], audio: [0, 0.05], render: [0.05, 0.85], encode: [0.85, 1], done: [1, 1],
};

/** The engine reports 0 to 1 per stage; the bar runs once from 0 to 1 over all of them. */
export function overallProgress(job: JobLike): number {
  if (job.status === 'done') return 1;
  const [a, b] = STAGE_SPAN[job.stage] ?? [0, 1];
  return a + (b - a) * Math.min(1, Math.max(0, job.progress));
}

/** Frames rendered so far, only while the engine renders frames (null otherwise). */
export function renderedFrames(job: JobLike, total: number): number | null {
  return job.stage === 'render' && job.status === 'running' ? Math.round(Math.min(1, Math.max(0, job.progress)) * total) : null;
}

/** Claude counts as connected once an edit or a progress report has come in over MCP. */
export function claudeConnected(activity: readonly { source: string }[], progress: { source: string } | null): boolean {
  return activity.some((a) => a.source === 'mcp') || progress?.source === 'mcp';
}
