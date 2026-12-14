/**
 * End-to-end: drive the real studio UI in Chromium against a real studio server and project.
 * Needs the studio bundle (`pnpm --filter @lynkmotion/studio build`), like server.test.ts.
 */
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeRenderers, getBrowser, ProjectStore } from '@lynkmotion/engine';
import { clipBox, clipViewport, coverage, type Clip, type Project, type VisualClip } from '@lynkmotion/core';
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


async function serverOps(ops: unknown[]) {
  const r = await fetch(`${srv.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops, source: 'test' }) });
  if (!r.ok) throw new Error(await r.text());
}

/** Put the playhead at timeline time `t` by clicking the ruler. */
async function seek(t: number) {
  const ruler = (await page.locator('[data-testid=ruler]').boundingBox())!;
  const zoom = await page.evaluate(() => Number((document.querySelector('input.zoom') as HTMLInputElement).value));
  await page.mouse.click(ruler.x + zoom * t + 1, ruler.y + ruler.height / 2);
  await page.waitForTimeout(250);
}

/** Screen position of a project point in the viewer. */
async function toScreen(x: number, y: number) {
  const c = (await page.locator('[data-testid=viewer-canvas]').boundingBox())!;
  const p = await state();
  return { x: c.x + (x / p.settings.width) * c.width, y: c.y + (y / p.settings.height) * c.height, k: c.width / p.settings.width };
}

async function drag(from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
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
  // Landscape footage with a synthetic face walking from left to right (detection is off in tests).
  const wide = await store.importMedia(m.wide, { id: 'm_wide' });
  const wa = store.analysis[wide.id];
  wa.faces = {
    model: 'synthetic', sampleRate: 4,
    frames: Array.from({ length: 13 }, (_, i) => ({ t: i * 0.25, faces: [{ x: 300 + i * 90, y: 300, w: 200, h: 200, score: 0.9 }] })),
  };
  writeFileSync(store.paths.analysis(wide.id), JSON.stringify(wa, null, 2));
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

  it('top bar shows the wordmark and the project name', async () => {
    expect(await page.textContent('header.topbar .t-wordmark')).toContain('Lynk Motion');
    expect(await page.textContent('[data-testid=project-name]')).toContain('E2E');
    expect(await page.isVisible('[data-testid=export-open]')).toBe(true);
    const h = await page.evaluate(() => document.querySelector('header.topbar')!.getBoundingClientRect().height);
    expect(h).toBe(52);
  });

  it('reserves room for native window controls only inside the desktop app', async () => {
    const pad = () => page.evaluate(() => {
      const c = getComputedStyle(document.querySelector('header.topbar')!);
      return { left: c.paddingLeft, right: c.paddingRight };
    });
    expect(await pad()).toEqual({ left: '16px', right: '16px' });
    const win = await (await getBrowser()).newPage({ viewport: { width: 1600, height: 1000 } });
    await win.addInitScript(() => { (window as unknown as { lynkDesktop: unknown }).lynkDesktop = { platform: 'win32' }; });
    await win.goto(srv.url);
    await win.waitForSelector('header.topbar');
    expect(await win.evaluate(() => getComputedStyle(document.querySelector('header.topbar')!).paddingRight)).toBe('138px');
    await win.close();
    const mac = await (await getBrowser()).newPage({ viewport: { width: 1600, height: 1000 } });
    await mac.addInitScript(() => { (window as unknown as { lynkDesktop: unknown }).lynkDesktop = { platform: 'darwin' }; });
    await mac.goto(srv.url);
    await mac.waitForSelector('header.topbar');
    expect(await mac.evaluate(() => getComputedStyle(document.querySelector('header.topbar')!).paddingLeft)).toBe('76px');
    await mac.close();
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

  it('scales a clip by dragging its corner handle in one undo step', async () => {
    await seek(1);
    await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 20, y: 10 } });
    const handle = page.locator('[data-testid=handle-se]');
    await handle.waitFor();
    const h = (await handle.boundingBox())!;
    const from = { x: h.x + h.width / 2, y: h.y + h.height / 2 };
    const c = (await page.locator('[data-testid=viewer-canvas]').boundingBox())!;
    await drag(from, { x: from.x - c.width / 4, y: from.y - c.height / 4 });
    const p = await until((pr) => { const v = find(pr, ids.video); return !!v && 'transform' in v && v.transform.scale < 0.9; });
    const v = find(p, ids.video)!;
    // Scaling is around the anchor (the centre): the corner moved halfway to it.
    expect('transform' in v && v.transform.scale).toBeCloseTo(0.5, 1);
    await page.keyboard.press('Control+z');
    await until((pr) => { const x = find(pr, ids.video); return !!x && 'transform' in x && x.transform.scale === 1; });
  });

  it('dragging an animated clip writes a keyframe at the playhead', async () => {
    const before = find(await state(), ids.text)!;
    await serverOps([{ op: 'keyframe.set', clipId: ids.text, property: 'x', t: 0, value: 540 }]);
    await seek(before.start + 0.5);
    const from = await toScreen(540, 960);
    await page.mouse.click(from.x, from.y);
    await drag(from, { x: from.x + 100 * from.k, y: from.y });
    const p = await until((pr) => { const t = find(pr, ids.text); return !!t && 'keyframes' in t && (t.keyframes.x?.length ?? 0) === 2; });
    const t = find(p, ids.text)!;
    if (!('keyframes' in t)) throw new Error('no keyframes');
    const kf = t.keyframes.x!;
    expect(kf[1].t).toBeCloseTo(0.5, 1);
    expect(kf[1].value).toBeGreaterThan(600);
    expect(t.transform.x).toBeUndefined();
  });

  it('snaps the clip centre to the frame centre line', async () => {
    await serverOps([{ op: 'keyframe.remove', clipId: ids.text, property: 'x' }, { op: 'clip.update', id: ids.text, set: { transform: { x: 600 } } }]);
    await page.waitForTimeout(300);
    const from = await toScreen(600, 960);
    // Drop the centre 2 screen pixels right of the frame's centre line.
    await drag(from, { x: from.x - 60 * from.k + 2, y: from.y });
    const p = await until((pr) => { const t = find(pr, ids.text); return !!t && 'transform' in t && t.transform.x !== 600; });
    const t = find(p, ids.text)!;
    expect('transform' in t && t.transform.x).toBe(540);
  });

  it('dragging a filled clip past the edge keeps the frame covered', async () => {
    await serverOps([{ op: 'clip.update', id: ids.video, set: { transform: { x: 540, y: 960, scale: 1.5 } } }]);
    await seek(1);
    await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 20, y: 10 } });
    const from = await toScreen(300, 300);
    await drag(from, { x: from.x + 600 * from.k, y: from.y + 40 * from.k });
    const p = await until((pr) => { const v = find(pr, ids.video); return !!v && 'transform' in v && v.transform.x !== 540; });
    const v = find(p, ids.video) as VisualClip;
    // Scaled 1.5×, the box reaches 270 px past each side: that is as far as it can go.
    expect(v.transform.x).toBeCloseTo(810, 0);
    // Vertically the box has 480 px to spare, so the 40 px drag down is kept.
    expect(Math.abs(v.transform.y! - 1000)).toBeLessThan(1);
    expect(coverage(clipBox(p, v, 1)!, clipViewport(p, v)).covers).toBe(true);
  });

  it('dragging during a zoom-in intro still keeps the frame covered once the intro ends', async () => {
    await serverOps([{ op: 'clip.update', id: ids.video, set: { transform: { x: 540, y: 960, scale: 1.2 }, animations: [{ preset: 'zoomIn', duration: 1 }] } }]);
    await seek(0.2);
    await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 20, y: 10 } });
    const from = await toScreen(300, 300);
    await drag(from, { x: from.x + 600 * from.k, y: from.y });
    const p = await until((pr) => { const v = find(pr, ids.video); return !!v && 'transform' in v && v.transform.x !== 540; });
    const v = find(p, ids.video) as VisualClip;
    // At rest (scale 1.2) the box reaches 108 px past each side; the intro's extra zoom does not count.
    expect(v.transform.x).toBeCloseTo(648, 0);
    expect(coverage(clipBox(p, v, 2)!, clipViewport(p, v)).covers).toBe(true);
    await serverOps([{ op: 'clip.update', id: ids.video, set: { animations: [] } }]);
  });

  it('crop mode cuts the left edge in place', async () => {
    await serverOps([{ op: 'clip.update', id: ids.video, set: { transform: { x: 540, y: 960, scale: 1 } } }]);
    await page.waitForTimeout(300);
    await page.click('[data-testid=crop-mode]');
    const handle = page.locator('[data-testid=handle-w]');
    await handle.waitFor();
    expect(await page.locator('[data-testid=handle-rotate]').count()).toBe(0);
    const h = (await handle.boundingBox())!;
    const from = { x: h.x + h.width / 2, y: h.y + h.height / 2 };
    const k = (await toScreen(0, 0)).k;
    await drag(from, { x: from.x + 270 * k, y: from.y });
    const p = await until((pr) => { const v = find(pr, ids.video); return !!v && v.type === 'video' && (v.crop?.left ?? 0) > 0; });
    const v = find(p, ids.video) as VisualClip & { crop: { left: number } };
    expect(v.crop.left).toBeCloseTo(0.25, 2);
    const b = clipBox(p, v, 1)!.bounds;
    expect(b.x + b.width).toBeCloseTo(1080, 0);
    expect(b.x).toBeCloseTo(270, 0);
    expect(b.height).toBeCloseTo(1920, 0);
    // Leaving crop mode brings the rotate handle back (it sits above the frame, outside the stage).
    await page.click('[data-testid=crop-mode]');
    await page.locator('[data-testid=handle-rotate]').waitFor({ state: 'attached' });
  });

  it('zoom 200% shows handles outside the frame', async () => {
    // Half size and moved right, the video's right edge lies 290 px outside the frame.
    await serverOps([{ op: 'clip.update', id: ids.video, set: { crop: { top: 0, right: 0, bottom: 0, left: 0 }, transform: { x: 1100, y: 960, scale: 0.5 } } }]);
    await page.waitForTimeout(300);
    await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 20, y: 10 } });
    const handle = page.locator('[data-testid=handle-e]');
    await handle.waitFor({ state: 'attached' });
    // Screen centre of the handle from its own geometry.
    const centre = () => handle.evaluate((el) => {
      const r = el as SVGRectElement;
      const m = r.getScreenCTM()!;
      const x = r.x.baseVal.value + r.width.baseVal.value / 2;
      const y = r.y.baseVal.value + r.height.baseVal.value / 2;
      return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
    });
    const at = await centre();
    // The handle centre is fractional at fit zoom, but mouse events carry integer pixels, and zooming from
    // fit (about 0.25) to 200% magnifies a sub-pixel gap by 8x or more. So the pointer sits on a rounded
    // point and the expectation is computed from that same point: the layout of the stage does not matter.
    const pointer = { x: Math.round(at.x), y: Math.round(at.y) };
    const before = (await page.locator('[data-testid=viewer-canvas]').boundingBox())!.width;
    await page.mouse.move(pointer.x, pointer.y);
    await page.keyboard.down('Control');
    for (let i = 0; i < 6 && (await page.inputValue('[data-testid=zoom]')) !== '2'; i++) {
      await page.mouse.wheel(0, -100);
      await page.waitForTimeout(150);
    }
    await page.keyboard.up('Control');
    expect(await page.inputValue('[data-testid=zoom]')).toBe('2');
    const p = await state();
    const canvas = (await page.locator('[data-testid=viewer-canvas]').boundingBox())!;
    expect(canvas.width).toBeCloseTo(2 * p.settings.width, -1);
    // Zooming keeps the point under the pointer: the handle is still there, outside the frame.
    const now = await centre();
    const k = canvas.width / before;
    expect(Math.abs(now.x - (pointer.x + (at.x - pointer.x) * k))).toBeLessThan(1);
    expect(Math.abs(now.y - (pointer.y + (at.y - pointer.y) * k))).toBeLessThan(1);
    expect(now.x).toBeGreaterThan(canvas.x + canvas.width);
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.getAttribute('data-testid'), [now.x, now.y]);
    expect(hit).toBe('handle-e');
    await page.selectOption('[data-testid=zoom]', 'fit');
  });

  it('Fit with blurred background sets contain and background blur on the selected clip', async () => {
    await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 20, y: 10 } });
    await page.click('[data-testid=layout-fit-blur]');
    const p = await until((pr) => { const v = find(pr, ids.video); return v?.type === 'video' && v.background?.type === 'blur'; });
    const v = find(p, ids.video)!;
    expect(v.type === 'video' && v.fit).toBe('contain');
  });

  it('switches the background from blur to a colour and back', async () => {
    await page.selectOption('[data-testid=background-type]', 'color');
    let p = await until((pr) => { const v = find(pr, ids.video); return v?.type === 'video' && v.background?.type === 'color'; });
    let v = find(p, ids.video)!;
    expect(v.type === 'video' && v.background).toEqual({ type: 'color', color: '#000000' });
    await page.selectOption('[data-testid=background-type]', 'blur');
    p = await until((pr) => { const c = find(pr, ids.video); return c?.type === 'video' && c.background?.type === 'blur'; });
    v = find(p, ids.video)!;
    expect(v.type === 'video' && v.background).toMatchObject({ type: 'blur' });
    expect(v.type === 'video' && v.background && 'color' in v.background).toBe(false);
  });

  it('Reset transform clears scale and position', async () => {
    await serverOps([{ op: 'clip.update', id: ids.video, set: { transform: { x: 700, y: 900, scale: 1.3, rotation: 10 } } }]);
    await page.waitForTimeout(300);
    await page.click('[data-testid=reset-transform]');
    const p = await until((pr) => { const v = find(pr, ids.video); return !!v && 'transform' in v && v.transform.scale === 1; });
    const v = find(p, ids.video) as VisualClip;
    expect(v.transform.x).toBeUndefined();
    expect(v.transform.y).toBeUndefined();
    expect(v.transform.rotation).toBe(0);
  });

  it('Centre on face and align key the playhead in clip time', async () => {
    const main = (await state()).tracks[0];
    await serverOps([{ op: 'clip.add', trackId: main.id, clip: { id: 'c_wide', type: 'video', mediaId: 'm_wide', start: 6 } }]);
    await page.locator('[data-testid=clip-c_wide]').waitFor();
    await seek(6.5);
    await page.click('[data-testid=clip-c_wide]', { position: { x: 20, y: 10 } });
    await page.click('[data-testid=faces-toggle]');
    await page.locator('[data-testid=face-box]').first().waitFor({ state: 'attached' });
    await page.click('[data-testid=centre-face]');
    let p = await until((pr) => { const c = find(pr, 'c_wide'); return !!c && 'keyframes' in c && (c.keyframes.x?.length ?? 0) >= 1; });
    let c = find(p, 'c_wide')!;
    if (!('keyframes' in c)) throw new Error('no keyframes');
    // Keyframe times are clip-local: the playhead at 6.5 s is 0.5 s into the clip.
    expect(c.keyframes.x!.map((k) => k.t)).toEqual([expect.closeTo(0.5, 2)]);
    // Aligning an animated axis keys it at the same clip-local time.
    const centred = c.keyframes.x![0].value;
    await page.click('[data-testid=align-left]');
    p = await until((pr) => { const w = find(pr, 'c_wide'); return !!w && 'keyframes' in w && w.keyframes.x![0].value !== centred; });
    c = find(p, 'c_wide')!;
    if (!('keyframes' in c)) throw new Error('no keyframes');
    expect(c.keyframes.x!.map((k) => k.t)).toEqual([expect.closeTo(0.5, 2)]);
    await page.click('[data-testid=faces-toggle]');
  });

  it('Follow face writes x keyframes', async () => {
    await seek(6.5);
    await page.click('[data-testid=clip-c_wide]', { position: { x: 20, y: 10 } });
    await page.click('[data-testid=faces-toggle]');
    await page.locator('[data-testid=face-box]').first().waitFor({ state: 'attached' });
    await page.click('[data-testid=follow-face]');
    const p = await until((pr) => { const c = find(pr, 'c_wide'); return !!c && 'keyframes' in c && (c.keyframes.x?.length ?? 0) >= 2; });
    const c = find(p, 'c_wide')!;
    if (!('keyframes' in c)) throw new Error('no keyframes');
    // The face walks right, so the picture moves left.
    const kf = c.keyframes.x!;
    expect(kf[kf.length - 1].value).toBeLessThan(kf[0].value);
    await page.click('[data-testid=faces-toggle]');
  });

  it('Stacked creates a second track', async () => {
    const before = (await state()).tracks.length;
    await page.click('[data-testid=clip-c_wide]', { position: { x: 20, y: 10 } });
    await page.click('[data-testid=layout-stacked]');
    const p = await until((pr) => pr.tracks.length === before + 1);
    const stacked = p.tracks.find((t) => t.name === 'Stacked')!;
    expect(stacked.clips).toHaveLength(1);
    const top = find(p, 'c_wide') as VisualClip;
    expect(top.viewport).toEqual({ x: 0, y: 0, width: p.settings.width, height: p.settings.height / 2 });
  });

  it('exports an H.264 MP4 through the export dialog', async () => {
    // Export the talking-head edit only: the landscape clips added above make the timeline
    // half as long again, which pushes the export past its time budget on slower CI runners.
    const p = await state();
    const stacked = p.tracks.find((t) => t.name === 'Stacked');
    const wide = p.tracks.flatMap((t) => t.clips).filter((c) => 'mediaId' in c && c.mediaId === 'm_wide');
    await serverOps([
      ...(stacked ? [{ op: 'track.remove', id: stacked.id, force: true }] : []),
      ...wide.filter((c) => !stacked?.clips.some((s) => s.id === c.id)).map((c) => ({ op: 'clip.remove', id: c.id })),
    ]);
    await until((pr) => !pr.tracks.some((t) => t.clips.some((c) => 'mediaId' in c && c.mediaId === 'm_wide')));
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
