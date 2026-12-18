import { describe, expect, it } from 'vitest';
import { blockStrayFileDrops } from '../src/lib/strayDrops.ts';

/** A drag event as the window gets it; in Node an EventTarget stands in for the window. */
const drag = (type: 'dragover' | 'drop', types: string[]) => Object.assign(new Event(type, { cancelable: true }), { dataTransfer: { types, dropEffect: 'copy' } });

describe('a file dropped outside the drop zones', () => {
  it('is refused, so the window does not open the file in place of the studio; other drags are left alone', () => {
    const win = new EventTarget();
    const stop = blockStrayFileDrops(win);
    try {
      for (const type of ['dragover', 'drop'] as const) {
        const files = drag(type, ['Files']);
        win.dispatchEvent(files);
        expect(files.defaultPrevented, type).toBe(true);
        // the timeline's own drag of a media item
        const media = drag(type, ['application/x-lynk-media']);
        win.dispatchEvent(media);
        expect(media.defaultPrevented, type).toBe(false);
      }
    } finally {
      stop();
    }
    const after = drag('drop', ['Files']);
    win.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  it('shows "not allowed" outside the drop zones, and leaves the drop effect of a zone alone', () => {
    const win = new EventTarget();
    const stop = blockStrayFileDrops(win);
    try {
      const outside = drag('dragover', ['Files']);
      win.dispatchEvent(outside);
      expect(outside.dataTransfer.dropEffect).toBe('none');
      // a drop zone (the media panel, the start screen) took it before the event reached the window
      const zone = drag('dragover', ['Files']);
      zone.preventDefault();
      win.dispatchEvent(zone);
      expect(zone.dataTransfer.dropEffect).toBe('copy');
    } finally {
      stop();
    }
  });
});
