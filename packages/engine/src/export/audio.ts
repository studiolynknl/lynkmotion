import type { Project } from '@lynkmotion/core';
import { ffmpeg } from '../ffmpeg.ts';
import type { ProjectStore } from '../store.ts';

interface AudibleClip { file: string; inPoint: number; srcDur: number; start: number; duration: number; speed: number; volume: number; fadeIn: number; fadeOut: number }

export function audibleClips(project: Project, store: Pick<ProjectStore, 'mediaPath'>, range: { start: number; end: number }): AudibleClip[] {
  const out: AudibleClip[] = [];
  for (const track of project.tracks) {
    if (track.muted) continue;
    for (const c of track.clips) {
      if (c.type !== 'video' && c.type !== 'audio') continue;
      if (c.muted || c.volume <= 0) continue;
      const m = project.media.find((x) => x.id === c.mediaId);
      if (!m || !m.probe.hasAudio) continue;
      const s = Math.max(c.start, range.start);
      const e = Math.min(c.start + c.duration, range.end);
      if (e - s <= 1e-3) continue;
      out.push({
        file: store.mediaPath(m), inPoint: c.in + (s - c.start) * c.speed, srcDur: (e - s) * c.speed, start: s - range.start, duration: e - s,
        speed: c.speed, volume: c.volume, fadeIn: s === c.start ? c.fadeIn : 0, fadeOut: e === c.start + c.duration ? c.fadeOut : 0,
      });
    }
  }
  return out;
}

function atempoChain(speed: number): string[] {
  const out: string[] = [];
  let s = speed;
  while (s > 2) { out.push('atempo=2'); s /= 2; }
  while (s < 0.5) { out.push('atempo=0.5'); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-3) out.push(`atempo=${s.toFixed(5)}`);
  return out;
}

/** Mix every audible clip to a 48 kHz stereo WAV of exactly `duration` seconds. Returns false when silent. */
export async function mixAudio(project: Project, store: Pick<ProjectStore, 'mediaPath'>, range: { start: number; end: number }, out: string): Promise<boolean> {
  const clips = audibleClips(project, store, range);
  if (!clips.length) return false;
  const duration = range.end - range.start;
  const args: string[] = ['-y'];
  const chains: string[] = [];
  clips.forEach((c, i) => {
    args.push('-ss', c.inPoint.toFixed(6), '-t', (c.srcDur + 0.05).toFixed(6), '-i', c.file);
    const f: string[] = [`aformat=sample_rates=48000:channel_layouts=stereo`, ...atempoChain(c.speed), `atrim=0:${c.duration.toFixed(6)}`, 'asetpts=PTS-STARTPTS'];
    if (c.volume !== 1) f.push(`volume=${c.volume}`);
    const fi = Math.max(0.01, c.fadeIn);
    const fo = Math.max(0.01, c.fadeOut);
    f.push(`afade=t=in:st=0:d=${fi.toFixed(4)}`, `afade=t=out:st=${Math.max(0, c.duration - fo).toFixed(4)}:d=${fo.toFixed(4)}`);
    const delay = Math.round(c.start * 1000);
    if (delay > 0) f.push(`adelay=${delay}:all=1`);
    chains.push(`[${i}:a]${f.join(',')}[a${i}]`);
  });
  const mix = `${clips.map((_, i) => `[a${i}]`).join('')}amix=inputs=${clips.length}:normalize=0:dropout_transition=0,apad=whole_dur=${duration.toFixed(6)},atrim=0:${duration.toFixed(6)}[out]`;
  args.push('-filter_complex', [...chains, mix].join(';'), '-map', '[out]', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', out);
  await ffmpeg(args);
  return true;
}

export interface LoudnessMeasurement { input_i: string; input_tp: string; input_lra: string; input_thresh: string; target_offset: string }

export async function measureForLoudnorm(file: string, target: number): Promise<LoudnessMeasurement | null> {
  const r = await ffmpeg(['-i', file, '-af', `loudnorm=I=${target}:TP=-1:LRA=11:print_format=json`, '-f', 'null', '-']);
  const json = r.stderr.slice(r.stderr.lastIndexOf('{'), r.stderr.lastIndexOf('}') + 1);
  try {
    const m = JSON.parse(json) as LoudnessMeasurement;
    if (!Number.isFinite(Number(m.input_i)) || Number(m.input_i) < -70) return null;
    return m;
  } catch {
    return null;
  }
}

export function loudnormFilter(m: LoudnessMeasurement, target: number): string {
  return `loudnorm=I=${target}:TP=-1:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true:print_format=none,aresample=48000`;
}
