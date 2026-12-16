// A 20 s TikTok export (1080x1920, 30 fps): 20 cuts of one 60 s talking-head source, a title on top.
// Run: LYNK_CHROMIUM_PATH=... pnpm vitest bench --run packages/engine/test/bench/export.bench.ts
// Prints the wall time of each stage and the whole export.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, bench, describe } from 'vitest';
import { closeRenderers, exportProject, ProjectStore } from '../../src/index.ts';
import { tempDir } from '../fixtures.ts';

const dir = tempDir('lynk-export-bench-');
const src = join(dir, 'talk60.mp4');
if (!existsSync(src)) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=60', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=60',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
}
const store = await ProjectStore.init(join(dir, 'p'), { name: 'Bench', width: 1080, height: 1920, fps: 30 });
const media = await store.importMedia(src, { analyze: false });
const ops: unknown[] = [];
for (let i = 0; i < 20; i++) {
  ops.push({ op: 'clip.add', trackId: store.project.tracks[0].id, clip: { type: 'video', mediaId: media.id, start: i, duration: 1, in: i * 2.9 } });
}
ops.push({ op: 'clip.add', trackId: store.project.tracks[1].id, clip: { type: 'text', text: 'Drie tips voor betere reels', start: 0, duration: 20, style: { preset: 'bold-title' } } });
const r = await store.apply(ops as never, { source: 'bench' });
if (!r.ok) throw new Error(JSON.stringify(r));

afterAll(async () => { await closeRenderers(); store.close(); });

describe('export, 20 s, 1080x1920 at 30 fps, 20 cuts of one source', () => {
  bench('tiktok balanced', async () => {
    const t0 = performance.now();
    const marks: Record<string, number> = {};
    const res = await exportProject(store, { preset: 'tiktok', quality: 'balanced' }, (p) => { marks[p.stage] ??= performance.now() - t0; });
    const total = performance.now() - t0;
    console.log(`export ${(total / 1000).toFixed(1)} s (${(res as { encoder?: string }).encoder ?? 'libx264'}); stages start at ${Object.entries(marks).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)} s`).join(', ')}; ${(res.size / 1048576).toFixed(1)} MB`);
  }, { iterations: 3, time: 0, warmupIterations: 0 });
});
