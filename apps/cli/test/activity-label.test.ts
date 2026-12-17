import { describe, expect, it } from 'vitest';
import { ProjectStore } from '@lynkmotion/engine';
import { tempDir } from '../../../packages/engine/test/fixtures.ts';
import { activityLabel } from '../src/activity-label.ts';

describe('activityLabel', () => {
  it('names what a call is about', async () => {
    expect(activityLabel('get_context', {})).toEqual({ key: 'look' });
    expect(activityLabel('apply_ops', { ops: [{}, {}] })).toEqual({ key: 'ops', count: 2 });
    expect(activityLabel('import_media', { files: ['/a.mp4'] })).toEqual({ key: 'import', count: 1 });
    expect(activityLabel('render_frame', { time: '0:01.5' })).toEqual({ key: 'frame', at: 1.5 });
    expect(activityLabel('render_frame', { time: 'nonsense' })).toEqual({ key: 'frame' });
    expect(activityLabel('export', {})).toEqual({ key: 'export' });
    expect(activityLabel('undo', null)).toEqual({ key: 'other' });
    expect(activityLabel('apply_ops', 'junk')).toEqual({ key: 'ops', count: 0 });
  });

  it('takes the media name from the project, and leaves it out when unknown', async () => {
    const store = await ProjectStore.init(tempDir(), { name: 'L' });
    expect(activityLabel('transcribe', { mediaId: 'm_nope' }, store)).toEqual({ key: 'transcribe' });
    await store.close();
  });
});
