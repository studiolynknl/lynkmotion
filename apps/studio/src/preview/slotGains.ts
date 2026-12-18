import { clipActiveAt, clipGain, findMedia, type Envelope, type Project } from '@lynkmotion/core';

/**
 * Linear gain of every video/audio clip heard at timeline time t, keyed by clip id. The same model the
 * export applies (`clipGain`), without a cap: volumes above 100% and the envelopes of "Zachter bij spraak"
 * and "Gelijk niveau" reach the preview. Muted clips, muted tracks and media without audio give 0.
 */
export function slotGains(project: Project, envelopes: ReadonlyMap<string, Envelope>, t: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const track of project.tracks) {
    for (const c of track.clips) {
      if (c.type !== 'video' && c.type !== 'audio') continue;
      // the window evaluateFrame shows the clip in: heard exactly when shown, never one clip early or late at a cut
      if (!clipActiveAt(c, t)) continue;
      const asset = findMedia(project, c.mediaId);
      if (!asset) continue;
      const silent = track.muted || c.muted || !asset.probe.hasAudio;
      out.set(c.id, silent ? 0 : clipGain(c, envelopes.get(c.id), t));
    }
  }
  return out;
}
