import type { Project, SilenceReport } from '@lynkmotion/core';
import type { Lang, Strings } from '../strings/index.ts';

/**
 * The Stiltes weghalen toast text, in her language: which clips kept silences from being cut, by their media
 * names (the op's own warnings are English and name clip ids, for agents). Clips cut as music are left to the
 * agents: real background music would toast on every cut, and she can do nothing about it. When nothing was cut
 * and nothing was in the way, it says so: the button would otherwise seem to do nothing. Null when silences were
 * cut and none were kept.
 */
export function silenceNotice(report: SilenceReport | undefined, project: Project, s: Strings, lang: Lang): string | null {
  if (!report) return null;
  const names = (mediaIds: string[]) => new Intl.ListFormat(lang, { type: 'conjunction' })
    .format([...new Set(mediaIds.map((id) => project.media.find((m) => m.id === id)?.name ?? id))]);
  const T = s.timeline.silencesNotice;
  const sound = report.blocked.filter((b) => b.reason === 'has sound there').map((b) => b.mediaId);
  const unknown = report.blocked.filter((b) => b.reason === 'not analysed yet').map((b) => b.mediaId);
  const parts = [
    sound.length ? T.sound(names(sound)) : '',
    unknown.length ? T.notAnalysed(names(unknown)) : '',
  ].filter(Boolean);
  if (parts.length) return parts.join(' ');
  return report.cut === 0 ? T.none : null;
}
