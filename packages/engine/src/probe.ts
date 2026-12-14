import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { MediaAsset, MediaProbe } from '@lynkmotion/core';
import { FFPROBE, run } from './ffmpeg.ts';

export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.avif', '.tif', '.tiff']);
export const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac', '.aif', '.aiff', '.wma']);

interface FfStream {
  codec_type: string; codec_name?: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string;
  sample_rate?: string; pix_fmt?: string; disposition?: { attached_pic?: number }; tags?: Record<string, string>;
  side_data_list?: { rotation?: number }[]; duration?: string;
}

function rate(r?: string): number | undefined {
  if (!r) return undefined;
  const [a, b] = r.split('/').map(Number);
  if (!a || !b) return undefined;
  return a / b;
}

async function probeSvg(path: string): Promise<MediaProbe> {
  const svg = await readFile(path, 'utf8');
  const num = (re: RegExp) => { const m = re.exec(svg); return m ? parseFloat(m[1]) : undefined; };
  let width = num(/<svg[^>]*\swidth="([\d.]+)/);
  let height = num(/<svg[^>]*\sheight="([\d.]+)/);
  const vb = /viewBox="[\d.\-]+[ ,]+[\d.\-]+[ ,]+([\d.]+)[ ,]+([\d.]+)"/.exec(svg);
  if ((!width || !height) && vb) { width = parseFloat(vb[1]); height = parseFloat(vb[2]); }
  return { duration: 0, width: Math.round(width ?? 512), height: Math.round(height ?? 512), hasVideo: true, hasAudio: false, rotation: 0, alpha: true, size: (await stat(path)).size };
}

/** Probe a media file. Width/height are display dimensions (rotation applied). */
export async function probe(path: string): Promise<MediaProbe & { kind: MediaAsset['kind'] }> {
  const ext = extname(path).toLowerCase();
  if (ext === '.svg') return { ...(await probeSvg(path)), kind: 'image' };
  const r = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path]);
  if (r.code !== 0) throw new Error(`Cannot read ${path}: ${r.stderr.trim().split('\n').pop()}`);
  const info = JSON.parse(r.stdout.toString()) as { streams: FfStream[]; format: { duration?: string; size?: string } };
  const video = info.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = info.streams.find((s) => s.codec_type === 'audio');
  const isImage = IMAGE_EXT.has(ext) || (video && ['png', 'mjpeg', 'webp', 'bmp', 'gif', 'tiff'].includes(video.codec_name ?? '') && !audio && Number(info.format.duration ?? 0) < 0.2 && ext !== '.gif');
  let rotation = 0;
  if (video) {
    const sd = video.side_data_list?.find((d) => typeof d.rotation === 'number');
    rotation = sd?.rotation ?? Number(video.tags?.rotate ?? 0);
    rotation = ((Math.round(rotation) % 360) + 360) % 360;
    if (rotation > 180) rotation -= 360;
  }
  const swap = Math.abs(rotation) === 90;
  const width = video?.width ? (swap ? video.height : video.width) : undefined;
  const height = video?.height ? (swap ? video.width : video.height) : undefined;
  const kind: MediaAsset['kind'] = isImage ? 'image' : video ? 'video' : 'audio';
  if (kind === 'audio' && !audio) throw new Error(`${path} has no video or audio stream.`);
  return {
    kind,
    duration: kind === 'image' ? 0 : Number(info.format.duration ?? video?.duration ?? audio?.duration ?? 0),
    width, height,
    fps: kind === 'video' ? rate(video?.avg_frame_rate) ?? rate(video?.r_frame_rate) : undefined,
    hasVideo: !!video,
    hasAudio: kind !== 'image' && !!audio,
    rotation,
    videoCodec: video?.codec_name,
    audioCodec: audio?.codec_name,
    sampleRate: audio?.sample_rate ? Number(audio.sample_rate) : undefined,
    alpha: video?.pix_fmt ? /a|rgba|bgra|argb|yuva/.test(video.pix_fmt) && !/^yuv4[0-9]{2}p$/.test(video.pix_fmt) : undefined,
    size: info.format.size ? Number(info.format.size) : undefined,
  };
}
