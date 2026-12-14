/**
 * End-to-end: drive the real studio UI in Chromium against a real studio server and project.
 * Needs the studio bundle (`pnpm --filter @lynkmotion/studio build`), like server.test.ts.
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeRenderers, getBrowser, ProjectStore } from '@lynkmotion/engine';
import type { Clip, Project } from '@lynkmotion/core';
import { tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';
import { startStudioServer } from '../src/server.ts';

type Server = Awaited<ReturnType<typeof startStudioServer>>;
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof getBrowser>>['newPage']>>;

let srv: Server;
let page: Page;
let dir: string;
const ids = { video: '', text: '', captions: '' };
const errors: string[] = [];

async function state(): Promise<Project> {
  return (await (await fetch(`${srv.url}/api/state`)).json()).project as Project;
}

function find(p: Project, id: string): Clip | undefined {
  return p.tracks.flatMap((t) => t.clips).find((c) => c.id === id);
}

/** Poll the server until `pred` holds: the UI applies ops asynchronously. */
async function until(pred: (p: Project) => boolean, ms = 10_000): Promise<Project> {
  const end = Date.now() + ms;
  for (;;) {
    const p = await state();
    if (pred(p)) return p;
    if (Date.now() > end) throw new Error(`condition not met; project: ${JSON.stringify(p.tracks.map((t) => t.clips.map((c) => [c.id, c.type, c.start, c.duration])))}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  dir = tempDir('lynk-e2e-');
  const m = testMedia();
  const store = await ProjectStore.init(dir, { name: 'E2E' });
  const talk = await store.importMedia(m.talk, { id: 'm_talk' });
  await store.saveTranscript(talk.id, {
    format: 'lynkmotion.transcript', version: 1, mediaId: talk.id, provider: 'fixture',
    words: [
      { id: 'w0', text: 'Hello', start: 0.2, end: 0.6 },
      { id: 'w1', text: 'world', start: 0.7, end: 1.1 },
      { id: 'w2', text: 'this', start: 3.2, end: 3.5 },
      { id: 'w3', text: 'works', start: 3.6, end: 4.0 },
    ],
  });
  const [main, overlay] = store.project.tracks;
  const r = await store.apply([
    { op: 'clip.add', trackId: main.id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0 } },
    { op: 'clip.add', trackId: overlay.id, clip: { id: 'c_text', type: 'text', text: 'Drag me', start: 0, duration: 2, style: { fontSize: 160, color: '#ffffff' } } },
    { op: 'captions.generate', preset: 'bold-pop' },
  ]);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  ids.video = 'c_video';
  ids.text = 'c_text';
  ids.captions = store.project.tracks.flatMap((t) => t.clips).find((c) => c.type === 'captions')!.id;
  store.close();

  srv = await startStudioServer({ dir, port: 0 });
  const browser = await getBrowser();
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(srv.url);
  await page.waitForSelector('[data-testid=viewer-canvas]');
  await page.waitForSelector(`[data-testid=clip-${ids.text}]`);
});

afterAll(async () => {
  await page?.close();
  await srv?.close();
  await closeRenderers();
});

describe('studio (e2e)', () => {
  it('loads the project into the timeline and viewer', async () => {
    expect(await page.textContent('[data-testid=project-name]')).toContain('E2E');
    for (const id of Object.values(ids)) expect(await page.isVisible(`[data-testid=clip-${id}]`)).toBe(true);
  });

  it('moves a clip by dragging it on the timeline', async () => {
    const box = (await page.locator(`[data-testid=clip-${ids.text}]`).boundingBox())!;
    const zoom = await page.evaluate(() => Number((document.querySelector('input.zoom') as HTMLInputElement).value));
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(x + (zoom * 1.5 * i) / 10, y);
    await page.mouse.up();
    const p = await until((pr) => (find(pr, ids.text)?.start ?? 0) > 1);
    // 1.5 s to the right, possibly snapped to a nearby edge; always frame-aligned
    const start = find(p, ids.text)!.start;
    expect(start).toBeGreaterThan(1.2);
    expect(start).toBeLessThan(1.8);
    expect(Math.abs(start * 30 - Math.round(start * 30))).toBeLessThan(1e-6);
    expect(find(p, ids.text)!.duration).toBeCloseTo(2, 6);
  });

  it('selects a clip by clicking it in the viewer', async () => {
    // put the playhead at 2 s, where the moved text is on screen, then click the canvas centre
    const ruler = (await page.locator('[data-testid=ruler]').boundingBox())!;
    const zoom = await page.evaluate(() => Number((document.querySelector('input.zoom') as HTMLInputElement).value));
    await page.mouse.click(ruler.x + zoom * 2 + 1, ruler.y + ruler.height / 2);
    await page.waitForTimeout(300);
    const canvas = (await page.locator('[data-testid=viewer-canvas]').boundingBox())!;
    await page.mouse.click(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await expect.poll(() => page.inputValue('[data-testid=insp-text]').catch(() => ''), { timeout: 5000 }).toBe('Drag me');
  });

  it('splits the video at the playhead', async () => {
    await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 20, y: 10 } });
    const ruler = (await page.locator('[data-testid=ruler]').boundingBox())!;
    const zoom = await page.evaluate(() => Number((document.querySelector('input.zoom') as HTMLInputElement).value));
    await page.mouse.click(ruler.x + zoom * 3 + 1, ruler.y + ruler.height / 2);
    await page.click('[data-testid=split]');
    const p = await until((pr) => pr.tracks[0].clips.length === 2);
    const [a, b] = p.tracks[0].clips;
    expect(a.start).toBe(0);
    expect(a.start + a.duration).toBeCloseTo(b.start, 6);
    expect(b.start).toBeCloseTo(3, 1);
    expect(Math.abs(b.start * 30 - Math.round(b.start * 30))).toBeLessThan(1e-6);
  });

  it('corrects a caption word in the inspector', async () => {
    await page.click(`[data-testid=clip-${ids.captions}]`, { position: { x: 10, y: 10 } });
    const input = page.locator('[data-testid=caption-word-0]');
    await input.waitFor();
    await input.fill('Hallo');
    await input.press('Enter');
    const p = await until((pr) => {
      const c = find(pr, ids.captions);
      return c?.type === 'captions' && c.words[0]?.text === 'Hallo';
    });
    const c = find(p, ids.captions);
    expect(c?.type === 'captions' && c.words.map((w) => w.text)).toEqual(['Hallo', 'world', 'this', 'works']);
  });

  it('undoes the last edit with the keyboard', async () => {
    await page.click('[data-testid=viewer-canvas]', { position: { x: 2, y: 2 } }); // focus out of inputs
    await page.keyboard.press('Control+z');
    await until((pr) => {
      const c = find(pr, ids.captions);
      return c?.type === 'captions' && c.words[0]?.text === 'Hello';
    });
    await page.keyboard.press('Control+Shift+z');
    await until((pr) => {
      const c = find(pr, ids.captions);
      return c?.type === 'captions' && c.words[0]?.text === 'Hallo';
    });
  });

  it('exports an H.264 MP4 through the export dialog', async () => {
    await page.click('[data-testid=export-open]');
    await page.waitForSelector('[data-testid=export-dialog]');
    await page.click('[data-testid=export-start]');
    await page.waitForSelector('[data-testid=export-result]', { timeout: 110_000 });
    const href = await page.getAttribute('[data-testid=export-download]', 'href');
    expect(href).toMatch(/^\/project-files\/exports\/.+\.mp4$/);
    const file = join(dir, decodeURIComponent(href!.replace('/project-files/', '')));
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).size).toBeGreaterThan(10_000);
    const res = await fetch(`${srv.url}${href}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
  });

  it('logged no errors in the page', () => {
    expect(errors).toEqual([]);
  });
});
