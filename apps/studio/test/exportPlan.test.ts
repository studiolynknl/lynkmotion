import { describe, expect, it } from 'vitest';
import { claudeConnected, EXPORT_PLATFORMS, exportPlan, formatClock, formatMB, overallProgress, renderedFrames } from '../src/lib/exportPlan.ts';

const reels = { maxLongSide: 1920, maxFps: 30, audioKbps: 160 };
const whatsapp = { maxLongSide: 1280, maxFps: 30, audioKbps: 128, targetSizeMB: 15 };
const balanced = { maxrateKbps: 8000 };

describe('export plan', () => {
  it('lists the six platforms of the dialog in their order', () => {
    expect(EXPORT_PLATFORMS).toEqual(['tiktok', 'instagram-reels', 'youtube-shorts', 'instagram-feed', 'whatsapp', 'custom']);
  });

  it('works out size, frame rate, frames and an estimate from the bitrate cap', () => {
    const p = exportPlan({ width: 1080, height: 1920, fps: 30 }, reels, balanced, 38);
    expect(p).toMatchObject({ width: 1080, height: 1920, fps: 30, frames: 1140 });
    // half the cap is typical for CRF at this level, plus the audio
    expect(p.mb).toBeCloseTo((38 * (4000 + 160) * 1000) / 8 / 1048576, 5);
    expect(Math.round(p.mb)).toBe(19);
  });

  it('scales the frame down to the platform and caps the frame rate', () => {
    const p = exportPlan({ width: 2160, height: 3840, fps: 60 }, reels, balanced, 10);
    expect([p.width, p.height, p.fps, p.frames]).toEqual([1080, 1920, 30, 300]);
  });

  it('never estimates more than the target size', () => {
    expect(exportPlan({ width: 1080, height: 1920, fps: 30 }, whatsapp, balanced, 120).mb).toBe(15);
    expect(exportPlan({ width: 1080, height: 1920, fps: 30 }, reels, balanced, 120, 8).mb).toBe(8);
  });

  it('formats clock times and sizes for the language', () => {
    expect(formatClock(38)).toBe('0:38');
    expect(formatClock(61.6)).toBe('1:02');
    expect(formatMB(21.43, 'nl')).toBe('21,4');
    expect(formatMB(21.43, 'en')).toBe('21.4');
    expect(formatMB(19.3, 'nl', 0)).toBe('19');
    expect(formatMB(0.2, 'nl', 0)).toBe('1');
  });
});

describe('export progress', () => {
  const job = (stage: string, progress: number, status: 'running' | 'done' | 'error' = 'running') => ({ id: 'j', status, stage, progress });

  it('runs once from 0 to 1 over all stages instead of restarting per stage', () => {
    const seq = [job('prepare', 0), job('audio', 0.5), job('render', 0), job('render', 0.5), job('render', 1), job('encode', 0), job('encode', 0.5), job('done', 1)].map(overallProgress);
    for (let i = 1; i < seq.length; i++) expect(seq[i]).toBeGreaterThanOrEqual(seq[i - 1]);
    expect(seq[0]).toBe(0);
    expect(seq[seq.length - 1]).toBe(1);
    expect(overallProgress(job('encode', 0.2, 'done'))).toBe(1);
  });

  it('counts rendered frames only while rendering', () => {
    expect(renderedFrames(job('render', 0.64), 1140)).toBe(730);
    expect(renderedFrames(job('encode', 0.5), 1140)).toBeNull();
  });
});

describe('Claude connected', () => {
  it('is connected once an edit or progress came in over MCP', () => {
    expect(claudeConnected([], null)).toBe(false);
    expect(claudeConnected([{ source: 'cli' }], null)).toBe(false);
    expect(claudeConnected([{ source: 'mcp' }], null)).toBe(true);
    expect(claudeConnected([], { source: 'mcp' })).toBe(true);
  });
});
