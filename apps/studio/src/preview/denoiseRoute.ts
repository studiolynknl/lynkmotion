import type { AudioClip, VideoClip } from '@lynkmotion/core';

/** The cleaned audio file of a media ("Ruis weg"), served from the project's cache. */
export const denoisedUrl = (mediaId: string) => `/cache/denoised/${encodeURIComponent(mediaId)}.m4a`;

/**
 * Where the sound of a clip comes from in the preview. 'source': as it is (no "Ruis weg", or its file is
 * not ready, failed or deleted: the original audio plays, never an error). 'swap': an audio clip plays
 * the cleaned file in place of its source. 'extra': a video clip stays silent in its own element and a
 * separate audio element plays the cleaned file at the same source time.
 */
export function denoiseRoute(clip: VideoClip | AudioClip, ready: ReadonlySet<string>): 'source' | 'swap' | 'extra' {
  if (!clip.denoise || !ready.has(clip.mediaId)) return 'source';
  return clip.type === 'video' ? 'extra' : 'swap';
}
