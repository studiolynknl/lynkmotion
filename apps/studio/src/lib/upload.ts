import { useStrings } from '../strings/index.ts';
import { api } from './api.ts';
import { useStudio } from './store.ts';

/** File types the media import takes (the Muziek tool takes audio only). */
export const MEDIA_ACCEPT = 'video/*,audio/*,image/*';
export const AUDIO_ACCEPT = 'audio/*';

/** Import files into the project's media, one after another, with the busy line in the top bar. */
export function useMediaUpload(): (files: FileList | File[]) => Promise<void> {
  const s = useStrings();
  const run = useStudio((x) => x.run);
  return (files) => run(s.media.importing, async () => {
    for (const f of Array.from(files)) await api.upload(f);
  });
}

/** True while a drag carries files (not text or a clip from the timeline). */
export function draggingFiles(e: { dataTransfer: DataTransfer }): boolean {
  return e.dataTransfer.types.includes('Files');
}
