// Edit, undo and redo on a project with three 6,000-word transcripts and a full undo history.
// Run: pnpm vitest bench --run packages/engine/test/bench/edit.bench.ts
import { bench, describe } from 'vitest';
import { longTranscriptProject, tempDir } from '../fixtures.ts';

const { store, mediaIds } = await longTranscriptProject(tempDir('lynk-bench-'));
for (let i = 0; i < 100; i++) {
  await store.apply([{ op: 'transcript.editWord', mediaId: mediaIds[i % 3], wordId: `w_${i + 1}`, text: `fill${i}` }], { source: 'bench' });
}
let n = 0;
const opts = { iterations: 20, time: 0, warmupIterations: 0 };

describe('ProjectStore, 3 × 6,000-word transcripts, 100 undo steps', () => {
  bench('edit (transcript word)', async () => {
    n++;
    await store.apply([{ op: 'transcript.editWord', mediaId: mediaIds[n % 3], wordId: `w_${300 + n}`, text: `edit${n}` }], { source: 'bench' });
  }, opts);
  bench('edit (timeline only)', async () => {
    await store.apply([{ op: 'marker.add', t: n++ % 20 }], { source: 'bench' });
  }, opts);
  bench('undo', async () => { await store.undo('bench'); }, opts);
  bench('redo', async () => { await store.redo('bench'); }, opts);
});
