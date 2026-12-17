/**
 * What an AI app's tool call is about, as data (a key and a few details) the studio turns into a sentence
 * in the person's language. Never throws: arguments come from outside, and a label that cannot be made is
 * 'other'.
 */
import { parseTime } from '@lynkmotion/core';
import type { ActivityLabel, ProjectStore } from '@lynkmotion/engine';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** The name of a media asset, from the project; undefined when unknown. */
function mediaName(store: ProjectStore | undefined, id: unknown): string | undefined {
  if (!store || typeof id !== 'string') return undefined;
  return store.project.media.find((m) => m.id === id)?.name;
}

export function activityLabel(tool: string, args: unknown, store?: ProjectStore): ActivityLabel {
  const a = isObj(args) ? args : {};
  switch (tool) {
    case 'get_context':
    case 'get_project':
    case 'get_reference':
      return { key: 'look' };
    case 'apply_ops':
      return { key: 'ops', count: Array.isArray(a.ops) ? a.ops.length : 0 };
    case 'import_media':
      return { key: 'import', count: Array.isArray(a.files) ? a.files.length : 0 };
    case 'transcribe': {
      const media = mediaName(store, a.mediaId);
      return media ? { key: 'transcribe', media } : { key: 'transcribe' };
    }
    case 'cutout': {
      const media = mediaName(store, a.mediaId);
      return media ? { key: 'cutout', media } : { key: 'cutout' };
    }
    case 'render_frame': {
      try {
        if (typeof a.time === 'number' || typeof a.time === 'string') {
          const at = parseTime(a.time, store?.project.settings.fps ?? 30);
          if (Number.isFinite(at)) return { key: 'frame', at };
        }
      } catch {
        // an unreadable time: the frame is still a frame
      }
      return { key: 'frame' };
    }
    case 'render_contact_sheet':
      return { key: 'sheet' };
    case 'export':
      return { key: 'export' };
    case 'create_project':
      return { key: 'create' };
    default:
      return { key: 'other' };
  }
}
