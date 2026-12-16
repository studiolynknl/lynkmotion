/**
 * Playback speed with many cuts: the project and the measurement shared by the studio e2e tests and
 * by this bench. Run the bench (it needs the built studio, FFmpeg and Chromium):
 *
 *   pnpm exec tsx apps/cli/test/playback-bench.ts [cuts=200] [seconds=8] [runs=3]
 *
 * It prints the page frame rate (animation frames per second) and the preview frame rate (frames the
 * viewer drew per second) while the studio plays the edit.
 */
import { ProjectStore, type getBrowser } from '@lynkmotion/engine';
import { longTalkVideo, tempDir } from '../../../packages/engine/test/fixtures.ts';

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof getBrowser>>['newPage']>>;

/** Seconds of source kept per clip and cut out after it. */
const KEEP = 0.2;
const DROP = 0.1;

/**
 * A 9:16 project with one 64 s source cut `cuts` times (`cuts + 1` clips of 0.2 s, 0.1 s dropped at each
 * cut), a word every 0.3 s in its transcript, and captions, as a jump-cut edit leaves it.
 */
export async function cutsProject(cuts = 200): Promise<{ dir: string; mediaId: string }> {
  const dir = tempDir('lynk-cuts-');
  const store = await ProjectStore.init(dir, { name: 'Cuts' });
  const media = await store.importMedia(longTalkVideo(), { id: 'm_long' });
  const step = KEEP + DROP;
  const n = Math.min(cuts, Math.floor(media.probe.duration / step) - 1);
  await store.saveTranscript(media.id, {
    format: 'lynkmotion.transcript', version: 1, mediaId: media.id, provider: 'fixture',
    words: Array.from({ length: Math.floor(media.probe.duration / step) }, (_, k) => ({ id: `w${k}`, text: `word${k}`, start: k * step, end: k * step + KEEP - 0.02 })),
  });
  const main = store.project.tracks[0].id;
  // Cut from the end backwards, so the earlier ranges are still where they were in the source.
  const removes = Array.from({ length: n }, (_, i) => n - 1 - i).map((i) => ({ op: 'timeline.removeRange' as const, start: +(i * step + KEEP).toFixed(4), end: +((i + 1) * step).toFixed(4) }));
  const r = await store.apply([
    { op: 'clip.add', trackId: main, clip: { id: 'c_long', type: 'video', mediaId: media.id, start: 0 } },
    { op: 'captions.generate', preset: 'bold-pop' },
    ...removes,
  ], { source: 'test' });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  const clips = store.project.tracks[0].clips.length;
  if (clips !== n + 1) throw new Error(`expected ${n + 1} clips, got ${clips}`);
  store.close();
  return { dir, mediaId: media.id };
}

export interface PlaybackSample {
  /** Animation frames per second: how often the page could paint. */
  fps: number;
  /** Frames the viewer drew per second. */
  drawn: number;
  /** The longest gap between two animation frames, in ms. */
  worstFrameMs: number;
  /** Milliseconds per second the page's main thread was busy (scripts, style, layout, paint). */
  busyMs: number;
}

/** Play from the start for `seconds`, then pause; the page must show the editor. */
export async function measurePlayback(page: Page, seconds: number): Promise<PlaybackSample> {
  await page.click('[data-testid=viewer-canvas]', { position: { x: 12, y: 12 } });
  await page.keyboard.press('Home');
  await page.waitForTimeout(500);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const busy = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration')!.value;
  let busyStart = 0;
  await page.exposeBinding('__lynkBenchStart', async () => { busyStart = await busy(); }).catch(() => undefined);
  const sample = page.evaluate((ms) => new Promise<Omit<PlaybackSample, 'busyMs'>>((resolve) => {
    const canvas = document.querySelector('[data-testid=viewer-canvas]')!;
    let drawn = 0;
    const onFrame = () => { drawn++; };
    canvas.addEventListener('lynk:frame', onFrame);
    let frames = 0;
    let worst = 0;
    let start = 0;
    let last = 0;
    const tick = (now: number) => {
      if (!start) { start = now; last = now; drawn = 0; void (window as unknown as { __lynkBenchStart(): Promise<void> }).__lynkBenchStart(); }
      else { frames++; worst = Math.max(worst, now - last); last = now; }
      if (now - start < ms) { requestAnimationFrame(tick); return; }
      canvas.removeEventListener('lynk:frame', onFrame);
      const s = (now - start) / 1000;
      resolve({ fps: frames / s, drawn: drawn / s, worstFrameMs: worst });
    };
    // Let playback settle for half a second before counting.
    setTimeout(() => requestAnimationFrame(tick), 500);
  }), seconds * 1000);
  await page.click('[data-testid=play]');
  const r = await sample;
  const busyEnd = await busy();
  await page.click('[data-testid=play]');
  await cdp.detach();
  return { ...r, busyMs: ((busyEnd - busyStart) * 1000) / seconds };
}

/**
 * Software GL in headless Chromium draws CSS blur slowly. The Backdrop behind the editor blurs its small
 * copy in canvas (a CSS blur over the window capped playback at about 6 fps there); the glass panels still
 * use `backdrop-filter`. So the bench also measures without the Backdrop (glass still blurs), and without
 * any CSS blur (the Backdrop's canvas blur stays), where the page's own work decides the frame rate.
 */
export const BENCH_MODES = {
  'as shipped': '',
  'without the Backdrop': '.backdrop { display: none !important; }',
  'without CSS blur': '*, *::before, *::after { filter: none !important; backdrop-filter: none !important; }',
} as const;

async function main() {
  const [cuts = 200, seconds = 8, runs = 3] = process.argv.slice(2).map(Number);
  const { getBrowser, closeRenderers } = await import('@lynkmotion/engine');
  const { startStudioServer } = await import('../src/server.ts');
  const { dir } = await cutsProject(cuts);
  const srv = await startStudioServer({ dir, port: 0 });
  try {
    for (const [mode, css] of Object.entries(BENCH_MODES)) {
      const page = await (await getBrowser()).newPage({ viewport: { width: 1600, height: 1000 } });
      // tsx keeps function names with a helper the page does not have.
      await page.addInitScript('globalThis.__name = (f) => f');
      await page.goto(srv.url);
      if (css) await page.addStyleTag({ content: css });
      await page.waitForSelector('[data-testid=clip-c_long]', { state: 'attached' });
      await page.waitForTimeout(1500);
      const out: PlaybackSample[] = [];
      for (let i = 0; i < runs; i++) {
        const r = await measurePlayback(page, seconds);
        out.push(r);
        console.log(`${mode}, run ${i + 1}: ${r.fps.toFixed(1)} fps, ${r.drawn.toFixed(1)} drawn/s, worst frame ${r.worstFrameMs.toFixed(0)} ms, main thread busy ${r.busyMs.toFixed(0)} ms/s`);
      }
      const avg = (k: keyof PlaybackSample) => out.reduce((a, r) => a + r[k], 0) / out.length;
      console.log(`${mode}: ${cuts} cuts, ${seconds} s x ${runs}: ${avg('fps').toFixed(1)} fps, ${avg('drawn').toFixed(1)} drawn/s, worst frame ${Math.max(...out.map((r) => r.worstFrameMs)).toFixed(0)} ms, main thread busy ${avg('busyMs').toFixed(0)} ms/s`);
      await page.close();
    }
  } finally {
    await srv.close();
    await closeRenderers();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
}
