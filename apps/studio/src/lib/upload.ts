import { useStrings } from '../strings/index.ts';
import { api } from './api.ts';
import { desktop } from './desktop.ts';
import { useStudio } from './store.ts';

/** File types the media import takes (the Muziek tool takes audio only). */
export const MEDIA_ACCEPT = 'video/*,audio/*,image/*';
export const AUDIO_ACCEPT = 'audio/*';

/**
 * Import files into the project's media, with the busy line in the top bar. The desktop app takes them
 * by their paths on the computer; a browser uploads them, one after another.
 */
export function useMediaUpload(): (files: FileList | File[]) => Promise<void> {
  const s = useStrings();
  const run = useStudio((x) => x.run);
  return (files) => run(s.media.importing, async () => {
    const list = Array.from(files);
    if (await desktop.importFiles(list)) return;
    for (const f of list) await api.upload(f);
  });
}

/** True while a drag carries files (not text or a clip from the timeline). */
export function draggingFiles(e: { dataTransfer: DataTransfer }): boolean {
  return e.dataTransfer.types.includes('Files');
}
