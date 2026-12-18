/**
 * End-to-end: drive the real studio UI in Chromium against a real studio server and project.
 * Needs the studio bundle (`pnpm --filter @lynkmotion/studio build`), like server.test.ts.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { appendActivity, closeRenderers, getBrowser, ProjectStore, type ActivityLabel } from '@lynkmotion/engine';
import { BUILTIN_SCENES, CAPTION_STYLE_PRESETS, clipBox, clipViewport, coverage, TEMPLATES, TEXT_STYLE_PRESETS, type Clip, type Project, type VisualClip } from '@lynkmotion/core';
import { tempDir, testMedia } from '../../../packages/engine/test/fixtures.ts';
import { fileKeyStore, memoryKeyStore } from '../src/assistant/keys.ts';
import { clientsDir, writePresence } from '../src/clients.ts';
import { startStudioServer } from '../src/server.ts';
import { anthropicError, headerText, startFakeApi, type FakeApi, type Reply } from './fake-providers.ts';
import { cutsProject } from './playback-bench.ts';

// The studio servers below run for tests: their pages may take the ?lynk-test hook (window.__lynk).
process.env.LYNK_STUDIO_TEST = '1';
// the servers started here write in the user config folder (who is connected, keys): a folder of this file's own
process.env.LYNK_CONFIG_DIR = tempDir('lynk-config-');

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


const focusedId = () => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);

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

interface Box { x: number; y: number; w: number; h: number }

/** Bounding boxes of the editor's parts, by test id. */
async function editorBoxes(p: Page): Promise<Record<string, Box | null>> {
  return p.evaluate(() => {
    const box = (sel: string) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    return {
      topbar: box('header.topbar'), rail: box('[data-testid=tool-rail]'), viewer: box('[data-testid=viewer]'),
      inspector: box('[data-testid=inspector-column]'), timeline: box('[data-testid=timeline]'),
      video: box('[data-testid=viewer-canvas]'), stageTools: box('[data-testid=stage-tools]'),
    };
  });
}

/** The inspector's minimum height (token inspector-min-height): the tabs and the first property rows. */
const INSPECTOR_MIN_HEIGHT = 384;

const overlaps = (a: Box, b: Box) => a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;
const inside = (a: Box, b: Box) => a.x >= b.x - 0.5 && a.y >= b.y - 0.5 && a.x + a.w <= b.x + b.w + 0.5 && a.y + a.h <= b.y + b.h + 0.5;

/** Wait until the video has a real size (> 1 px) that holds still across two animation frames. */
async function waitForStableCanvas(p: Page) {
  const stable = () => p.evaluate(() => new Promise<boolean>((resolve) => {
    const c = document.querySelector('[data-testid=viewer-canvas]');
    if (!c) { resolve(false); return; }
    const a = c.getBoundingClientRect();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const b = c.getBoundingClientRect();
      resolve(a.width > 1 && a.height > 1 && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
    }));
  }));
  // A plain loop, not expect.poll: this also runs in beforeAll hooks.
  const end = Date.now() + 10_000;
  while (!(await stable())) {
    if (Date.now() > end) throw new Error('the video never got a stable size');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Every panel inside the window, no two overlapping, the video whole inside its stage and clear of its tools. */
async function expectEditorFits(p: Page, width: number, height: number, aspect: number) {
  await waitForStableCanvas(p);
  const b = await editorBoxes(p);
  const win = { x: 0, y: 0, w: width, h: height };
  const panels = ['topbar', 'rail', 'viewer', 'inspector', 'timeline'] as const;
  for (const k of [...panels, 'video', 'stageTools'] as const) {
    expect(b[k], k).not.toBeNull();
    expect(inside(b[k]!, win), `${k} ${JSON.stringify(b[k])} inside ${width}x${height}`).toBe(true);
  }
  for (const [i, a] of panels.entries()) {
    for (const c of panels.slice(i + 1)) expect(overlaps(b[a]!, b[c]!), `${a} overlaps ${c}`).toBe(false);
  }
  expect(inside(b.video!, b.viewer!), 'video inside the stage').toBe(true);
  expect(overlaps(b.video!, b.stageTools!), 'video clear of the stage tools').toBe(false);
  expect(b.video!.w / b.video!.h).toBeCloseTo(aspect, 1);
  // The rail shows all six tools and the timeline at least its tools row, ruler and one track.
  const clipped = await p.evaluate(() => {
    const rail = document.querySelector('[data-testid=tool-rail]')!;
    return rail.scrollHeight > rail.clientHeight + 1;
  });
  expect(clipped, 'rail clipped').toBe(false);
  expect(b.timeline!.h).toBeGreaterThanOrEqual(56 + 22 + 36);
  // The timeline tools row: every control and the timecode inside the row, none on top of another.
  const tools = await p.evaluate(() => {
    const row = document.querySelector('[data-testid=timeline] .tl-toolbar')!.getBoundingClientRect();
    const items = [...document.querySelectorAll('[data-testid=timeline] .tl-toolbar :is(button, input, .timecode)')]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { name: el.getAttribute('aria-label') ?? el.textContent ?? '', x: r.x, y: r.y, w: r.width, h: r.height };
      });
    return { row: { x: row.x, y: row.y, w: row.width, h: row.height }, items };
  });
  expect(tools.items.length).toBeGreaterThan(8);
  for (const [i, a] of tools.items.entries()) {
    expect(inside(a, tools.row), `${a.name} inside the tools row`).toBe(true);
    for (const c of tools.items.slice(i + 1)) expect(overlaps(a, c), `${a.name} overlaps ${c.name}`).toBe(false);
  }
}

/** The top bar's size and fit: clipped parts, how far undo and redo are off centre, room left to the right group. */
async function topBarLayout(p: Page) {
  return p.evaluate(() => {
    const bar = document.querySelector('header.topbar')!;
    const centre = bar.querySelector('.topbar-center')!.getBoundingClientRect();
    const right = bar.querySelector('.topbar-right')!;
    const items = [...right.children].map((el) => el.getBoundingClientRect());
    const firstRight = Math.min(...items.map((r) => r.x));
    const exp = bar.querySelector('[data-testid=export-open]')!;
    const clipped = [...bar.querySelectorAll('.topbar-left, .topbar-right, .topbar-right > *, [data-testid=export-open]')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => `${el.className} "${el.textContent}" ${el.scrollWidth}>${el.clientWidth}`);
    return {
      height: bar.getBoundingClientRect().height,
      exportText: exp.textContent,
      exportHeight: exp.getBoundingClientRect().height,
      clipped,
      centreOffset: centre.x + centre.width / 2 - window.innerWidth / 2,
      gapToRight: firstRight - (centre.x + centre.width),
    };
  });
}

/**
 * Controls whose pointer target is under 32 px: for every visible control the 32 x 32 square around its
 * centre (wider if the control is wider) must land on the control itself, so a hit area may be invisible.
 */
async function smallTargets(p: Page): Promise<string[]> {
  return p.evaluate(() => {
    const out: string[] = [];
    const sel = 'button, [role=button], [role=radio], [role=switch], [role=tab], a[href], input, select, textarea';
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      if (el.getClientRects().length === 0 || el.closest('.ui-offscreen') || el.classList.contains('ui-offscreen')) continue;
      if (el.getBoundingClientRect().width >= 32 && el.getBoundingClientRect().height >= 32) continue;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      const own = (x: number, y: number) => { const hit = document.elementFromPoint(x, y); return !!hit && (hit === el || el.contains(hit)); };
      if (!own(cx, cy)) continue; // covered or scrolled away: not reachable here
      const hx = Math.max(16, r.width / 2) - 0.5;
      const hy = Math.max(16, r.height / 2) - 0.5;
      const corners = [[cx - hx, cy - hy], [cx + hx, cy - hy], [cx - hx, cy + hy], [cx + hx, cy + hy]];
      if (!corners.every(([x, y]) => own(x, y))) out.push(`${el.dataset.testid ?? el.className} "${el.getAttribute('aria-label') ?? el.textContent ?? ''}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out;
  });
}

/** The window as RGB bytes (a screenshot, decoded). */
async function pixels(p: Page): Promise<{ data: Buffer; w: number; h: number }> {
  const { width: w, height: h } = p.viewportSize()!;
  const png = await p.screenshot();
  const data = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { input: png, maxBuffer: 64 << 20 });
  if (data.length !== w * h * 3) throw new Error(`screenshot is ${data.length} bytes, expected ${w}x${h}`);
  return { data, w, h };
}

/**
 * Text under WCAG AA contrast against the pixels really drawn behind it: each visible text (and a
 * shown placeholder) in `scope`, against the lightest pixel of its box in a screenshot taken with all
 * text made transparent. For light text on footage, the lightest pixel is the worst case.
 */
async function lowContrastOnPixels(p: Page, scope: string): Promise<string[]> {
  type Box = { name: string; color: [number, number, number]; large: boolean; x: number; y: number; w: number; h: number };
  const boxes: Box[] = await p.evaluate((sel) => {
    const rgb = (c: string): [number, number, number] => { const v = /rgba?\(([^)]+)\)/.exec(c)![1].split(',').map((x) => parseFloat(x)); return [v[0], v[1], v[2]]; };
    const out: Box[] = [];
    const add = (el: Element, name: string, color: string, size: number, weight: number, r: DOMRect) => {
      if (r.width < 1 || r.height < 1) return;
      out.push({ name, color: rgb(color), large: size >= 24 || (weight >= 700 && size >= 18.66), x: r.x, y: r.y, w: r.width, h: r.height });
    };
    for (const el of document.querySelectorAll<HTMLElement>(`${sel} *`)) {
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || el.closest('[aria-hidden=true], [inert], :disabled, [aria-disabled=true]')) continue;
      for (const n of el.childNodes) {
        if (n.nodeType !== 3 || !n.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) add(el, `${el.className || el.tagName} "${n.textContent.trim().slice(0, 30)}"`, s.color, parseFloat(s.fontSize), Number(s.fontWeight), r);
      }
      if ((el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && !el.value && el.placeholder) {
        const ph = getComputedStyle(el, '::placeholder');
        const r = el.getBoundingClientRect();
        const line = parseFloat(ph.lineHeight) || parseFloat(ph.fontSize) * 1.4;
        add(el, `placeholder "${el.placeholder.slice(0, 30)}"`, ph.color, parseFloat(ph.fontSize), Number(ph.fontWeight), new DOMRect(r.x + parseFloat(s.paddingLeft), r.y + parseFloat(s.paddingTop), Math.min(200, r.width / 2), line));
      }
    }
    return out;
  }, scope);
  const hide = await p.addStyleTag({ content: '*, *::placeholder { color: transparent !important; caret-color: transparent !important; }' });
  await p.waitForTimeout(100);
  const img = await pixels(p);
  await hide.evaluate((el) => (el as Element).remove());
  const lum = ([r, g, b]: number[]) => {
    const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const out: string[] = [];
  for (const b of boxes) {
    let worst: number[] | null = null;
    let worstLum = -1;
    for (let y = Math.max(0, Math.ceil(b.y)); y < Math.min(img.h, Math.floor(b.y + b.h)); y++) {
      for (let x = Math.max(0, Math.ceil(b.x)); x < Math.min(img.w, Math.floor(b.x + b.w)); x++) {
        const i = (y * img.w + x) * 3;
        const px = [img.data[i], img.data[i + 1], img.data[i + 2]];
        const l = lum(px);
        if (l > worstLum) { worstLum = l; worst = px; }
      }
    }
    if (!worst) continue;
    const t = lum(b.color);
    const ratio = (Math.max(t, worstLum) + 0.05) / (Math.min(t, worstLum) + 0.05);
    if (ratio < (b.large ? 3 : 4.5)) out.push(`${b.name} ${ratio.toFixed(2)} on rgb(${worst.join(',')})`);
  }
  return out;
}

/**
 * Text under WCAG AA contrast (4.5:1, 3:1 for large text), visible text only. The background is every
 * background colour from the page down to the text, laid over bg-000; on glass also over black and white,
 * because the picture behind glass can be anything.
 */
async function lowContrast(p: Page): Promise<string[]> {
  return p.evaluate(() => {
    type C = { r: number; g: number; b: number; a: number };
    const parse = (c: string): C | null => {
      const m = /rgba?\(([^)]+)\)/.exec(c);
      if (!m) return null;
      const v = m[1].split(',').map((x) => parseFloat(x));
      return { r: v[0], g: v[1], b: v[2], a: v.length > 3 ? v[3] : 1 };
    };
    const over = (t: C, u: C): C => ({ r: t.r * t.a + u.r * (1 - t.a), g: t.g * t.a + u.g * (1 - t.a), b: t.b * t.a + u.b * (1 - t.a), a: 1 });
    const lum = (c: C) => {
      const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const ratio = (a: C, b: C) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
      const text = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim();
      if (!text || el.getClientRects().length === 0 || el.closest('[aria-hidden=true], [inert], :disabled, [aria-disabled=true]')) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden') continue;
      const chain: C[] = [];
      let glass = false;
      let opacity = 1;
      for (let a: HTMLElement | null = el; a; a = a.parentElement) {
        const cs = getComputedStyle(a);
        const bg = parse(cs.backgroundColor);
        if (bg && bg.a > 0) chain.push(bg);
        if (cs.backdropFilter !== 'none') glass = true;
        opacity *= Number(cs.opacity);
      }
      if (opacity === 0) continue;
      const fg = parse(s.color)!;
      const bases: C[] = glass ? [{ r: 0, g: 0, b: 0, a: 1 }, { r: 255, g: 255, b: 255, a: 1 }, { r: 13, g: 14, b: 16, a: 1 }] : [{ r: 13, g: 14, b: 16, a: 1 }];
      const worst = Math.min(...bases.map((base) => {
        const bg = chain.reverse().reduce((c, layer) => over(layer, c), base);
        chain.reverse();
        return ratio(over({ ...fg, a: fg.a * opacity }, bg), bg);
      }));
      const size = parseFloat(s.fontSize);
      const need = size >= 24 || (Number(s.fontWeight) >= 700 && size >= 18.66) ? 3 : 4.5;
      if (worst < need) out.push(`${el.dataset.testid ?? el.className} "${text.slice(0, 30)}" ${worst.toFixed(2)}`);
    }
    return out;
  });
}

/** Buttons whose label is wider than the button (visible ones only). */
async function overflowingButtons(p: Page): Promise<string[]> {
  return p.evaluate(() => [...document.querySelectorAll('button')]
    .filter((el) => el.getClientRects().length > 0 && el.scrollWidth > el.clientWidth)
    .map((el) => `${el.getAttribute('data-testid') ?? ''} "${el.textContent}" ${el.scrollWidth}>${el.clientWidth}`));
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

  it('editor fits a 9:16 project at 1440x900', async () => {
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    await p.goto(srv.url);
    await p.waitForSelector('[data-testid=viewer-canvas]');
    await expectEditorFits(p, 1440, 900, 9 / 16);
    await p.close();
  });

  it('editor fits a 9:16 project at the smallest desktop window, 1100x700', async () => {
    const p = await (await getBrowser()).newPage({ viewport: { width: 1100, height: 700 } });
    await p.goto(srv.url);
    await p.waitForSelector('[data-testid=viewer-canvas]');
    await expectEditorFits(p, 1100, 700, 9 / 16);
    // her frame is behind the editor
    await expect.poll(() => p.isVisible('.backdrop-frame'), { timeout: 5000 }).toBe(true);
    await p.close();
  });

  it('play button and active rail item are not lime', async () => {
    const lime = 'rgb(201, 244, 92)';
    await page.click('[data-testid=rail-media]');
    expect(await page.getAttribute('[data-testid=rail-media]', 'aria-pressed')).toBe('true');
    const look = (sel: string) => page.evaluate((s) => {
      const c = getComputedStyle(document.querySelector(s)!);
      return { bg: c.backgroundColor, fg: c.color, w: c.width, h: c.height };
    }, sel);
    const rail = await look('[data-testid=rail-media]');
    expect(rail.bg).not.toBe(lime);
    expect(rail.fg).not.toBe(lime);
    const play = await look('[data-testid=play]');
    expect(play.bg).not.toBe(lime);
    expect(play.fg).not.toBe(lime);
    expect(play.bg).toBe('rgb(233, 235, 238)');
    expect([play.w, play.h]).toEqual(['44px', '44px']);
    await page.click('[data-testid=rail-media]');
  });

  it('a rail tool opens its panel next to the rail and closes it again', async () => {
    expect(await page.locator('[data-testid=flyout]').count()).toBe(0);
    for (const tool of ['media', 'text', 'captions', 'music', 'shapes', 'notes']) {
      await page.click(`[data-testid=rail-${tool}]`);
      await page.locator(`[data-testid=flyout][data-tool=${tool}]`).waitFor();
      for (const other of ['media', 'text', 'captions', 'music', 'shapes', 'notes']) {
        expect(await page.getAttribute(`[data-testid=rail-${other}]`, 'aria-pressed')).toBe(String(other === tool));
      }
    }
    // The panel floats next to the rail, over the stage edge.
    const rail = (await page.locator('[data-testid=tool-rail]').boundingBox())!;
    const fly = (await page.locator('[data-testid=flyout]').boundingBox())!;
    expect(fly.x).toBeGreaterThanOrEqual(rail.x + rail.width);
    await page.click('[data-testid=rail-notes]');
    expect(await page.locator('[data-testid=flyout]').count()).toBe(0);
  });

  it('Escape closes the open tool panel first, then clears the selection', async () => {
    await page.click(`[data-testid=clip-${ids.text}]`, { position: { x: 10, y: 10 } });
    await page.locator('[data-testid=inspector]').waitFor();
    await page.click('[data-testid=rail-media]');
    await page.locator('[data-testid=flyout]').waitFor();
    // focus is on the rail button, not inside the panel
    await page.keyboard.press('Escape');
    await page.locator('[data-testid=flyout]').waitFor({ state: 'detached' });
    expect(await page.locator('[data-testid=inspector]').count()).toBe(1);
    await page.keyboard.press('Escape');
    await page.locator('[data-testid=inspector]').waitFor({ state: 'detached' });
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
    // focus out of inputs (12 px in: the video has rounded corners, so its very corner is the stage)
    await page.click('[data-testid=viewer-canvas]', { position: { x: 12, y: 12 } });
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

  it('audio switches write their field to the project and undo restores it', async () => {
    const field = (pr: Project) => {
      const c = find(pr, ids.video);
      return c?.type === 'video' ? { duck: c.duckUnderSpeech ?? null, normalize: !!c.normalize, denoise: !!c.denoise } : null;
    };
    const off = { duck: null, normalize: false, denoise: false };
    for (const [testId, on] of [
      ['insp-duck', { ...off, duck: -12 }],
      ['insp-normalize', { ...off, normalize: true }],
      ['insp-denoise', { ...off, denoise: true }],
    ] as const) {
      await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 10, y: 10 } });
      await page.click(`[data-testid=${testId}]`);
      await until((pr) => JSON.stringify(field(pr)) === JSON.stringify(on));
      // focus out of the inspector (12 px in: the very corner of the video is the stage), then undo
      await page.click('[data-testid=viewer-canvas]', { position: { x: 12, y: 12 } });
      await page.keyboard.press('Control+z');
      await until((pr) => JSON.stringify(field(pr)) === JSON.stringify(off));
    }
  });

  it('a field keeps a stepped value on Tab, and a value that changed while it had focus but no typing', async () => {
    const volume = (pr: Project) => { const c = find(pr, ids.video); return c?.type === 'video' ? c.volume : null; };
    const text = (pr: Project) => { const c = find(pr, ids.text); return c?.type === 'text' ? c.text : null; };
    await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 10, y: 10 } });
    const field = page.locator('[data-testid=insp-volume]');
    try {
      // ArrowUp steps the value; leaving the field with Tab must not put the old text back
      await field.focus();
      await field.press('ArrowUp');
      await until((pr) => volume(pr) === 1.05);
      // the broadcast of the step reaches the page too
      await page.waitForTimeout(300);
      await field.press('Tab');
      await page.waitForTimeout(500);
      expect(volume(await state())).toBe(1.05);
      expect(await field.inputValue()).toBe('1.05');
      // an AI edit lands while she has the field focused without typing: leaving it keeps that edit
      await field.focus();
      await serverOps([{ op: 'clip.update', id: ids.video, set: { volume: 1.5 } }]);
      await page.waitForTimeout(500);
      // Tab, not a click on the video: that could select another clip (the split one) and close this field
      await field.press('Tab');
      await page.waitForTimeout(500);
      expect(volume(await state())).toBe(1.5);
      expect(await field.inputValue()).toBe('1.5');
      // the same for a text box
      await page.click(`[data-testid=clip-${ids.text}]`, { position: { x: 10, y: 10 } });
      const box = page.locator('[data-testid=insp-text]');
      await box.focus();
      await serverOps([{ op: 'clip.update', id: ids.text, set: { text: 'Van de AI' } }]);
      await page.waitForTimeout(500);
      await box.press('Tab');
      await page.waitForTimeout(500);
      expect(text(await state())).toBe('Van de AI');
      expect(await box.inputValue()).toBe('Van de AI');
    } finally {
      await serverOps([{ op: 'clip.update', id: ids.video, set: { volume: 1 } }, { op: 'clip.update', id: ids.text, set: { text: 'Drag me' } }]);
    }
  });

  it('a scrub that the system cancels, or whose field goes away mid-drag, changes nothing', async () => {
    const volume = async () => { const c = find(await state(), ids.video); return c?.type === 'video' ? c.volume : null; };
    const scrubAt = async () => {
      await page.click(`[data-testid=clip-${ids.video}]`, { position: { x: 10, y: 10 } });
      const handle = page.locator('.num:has([data-testid=insp-volume]) .scrub');
      await handle.scrollIntoViewIfNeeded();
      const b = (await handle.boundingBox())!;
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    };
    expect(await volume()).toBe(1);
    // a pen or touch drag the system takes over: pointercancel, then a pointerup elsewhere later
    let at = await scrubAt();
    await page.evaluate(() => {
      const el = document.querySelector('.num:has([data-testid=insp-volume]) .scrub')!;
      el.addEventListener('pointerdown', (e) => { (window as unknown as { __pid: number }).__pid = (e as PointerEvent).pointerId; }, { once: true });
    });
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + 40, at.y, { steps: 4 });
    expect(await page.inputValue('[data-testid=insp-volume]')).toBe('1.5');
    await page.evaluate(() => {
      const el = document.querySelector('.num:has([data-testid=insp-volume]) .scrub')!;
      el.dispatchEvent(new PointerEvent('pointercancel', { pointerId: (window as unknown as { __pid: number }).__pid, bubbles: true }));
    });
    await page.mouse.move(at.x + 80, at.y, { steps: 2 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    expect(await volume()).toBe(1);
    expect(await page.inputValue('[data-testid=insp-volume]')).toBe('1');
    // the inspector closes mid-drag (Escape clears the selection): letting go later commits nothing
    at = await scrubAt();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + 40, at.y, { steps: 4 });
    await page.keyboard.press('Escape');
    await page.locator('[data-testid=insp-volume]').waitFor({ state: 'detached' });
    await page.mouse.up();
    await page.waitForTimeout(500);
    expect(await volume()).toBe(1);
    // a whole drag still commits, once
    at = await scrubAt();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + 20, at.y, { steps: 4 });
    await page.mouse.up();
    await until((pr) => { const c = find(pr, ids.video); return c?.type === 'video' && c.volume === 1.25; });
    await serverOps([{ op: 'clip.update', id: ids.video, set: { volume: 1 } }]);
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

  it('dialogs trap focus and close on Escape', async () => {
    const inside = () => page.evaluate(() => !!document.activeElement?.closest('[role=dialog]'));
    const focusedTestId = () => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);
    async function check(open: () => Promise<void>, testid: string, opener: string) {
      await open();
      const dlg = page.locator(`[data-testid=${testid}]`);
      await dlg.waitFor();
      expect(await dlg.getAttribute('role')).toBe('dialog');
      expect(await dlg.getAttribute('aria-modal')).toBe('true');
      const labelledBy = await dlg.getAttribute('aria-labelledby');
      expect(await page.textContent(`[id="${labelledBy}"]`)).toBeTruthy();
      expect(await inside(), `${testid}: focus moves in`).toBe(true);
      for (let i = 0; i < 14; i++) { await page.keyboard.press('Tab'); expect(await inside(), `${testid}: Tab ${i}`).toBe(true); }
      for (let i = 0; i < 14; i++) { await page.keyboard.press('Shift+Tab'); expect(await inside(), `${testid}: Shift+Tab ${i}`).toBe(true); }
      // Escape closes the dialog only: the selection stays, the playhead does not move
      const before = await page.evaluate(() => document.querySelectorAll('.clip.selected, [data-selected=true]').length);
      await page.keyboard.press('Escape');
      await dlg.waitFor({ state: 'detached' });
      expect(await focusedTestId(), `${testid}: focus returns`).toBe(opener);
      expect(await page.evaluate(() => document.querySelectorAll('.clip.selected, [data-selected=true]').length)).toBe(before);
    }
    await check(() => page.click('[data-testid=export-open]'), 'export-dialog', 'export-open');
    await check(() => page.click('[data-testid=settings-open]'), 'settings-dialog', 'settings-open');
    // Koppelen (AI-assistent) swaps settings for the connect dialog; closing it returns to the settings button
    await check(async () => {
      await page.click('[data-testid=settings-open]');
      await page.getByRole('tab', { name: 'AI-assistent' }).click();
      await page.click('[data-testid=settings-connect]');
    }, 'connect-dialog', 'settings-open');
    // the close button and a click on the scrim close too
    await page.click('[data-testid=settings-open]');
    await page.getByRole('dialog').getByRole('button', { name: 'Sluiten' }).click();
    await page.locator('[data-testid=settings-dialog]').waitFor({ state: 'detached' });
    await page.click('[data-testid=export-open]');
    await page.mouse.click(5, 450);
    await page.locator('[data-testid=export-dialog]').waitFor({ state: 'detached' });
  });

  it('switching to English changes the labels without reloading', async () => {
    await page.evaluate(() => { (window as unknown as { __sameDocument: boolean }).__sameDocument = true; });
    await page.click('[data-testid=settings-open]');
    const dlg = page.locator('[data-testid=settings-dialog]');
    await dlg.waitFor();
    expect(await dlg.locator('h2').textContent()).toBe('Instellingen');
    const english = dlg.getByRole('radio', { name: 'English' });
    expect(await english.getAttribute('aria-checked')).toBe('false');
    await english.click();
    expect(await dlg.locator('h2').textContent()).toBe('Settings');
    expect(await english.getAttribute('aria-checked')).toBe('true');
    expect(await page.textContent('[data-testid=export-open]')).toBe('Export');
    expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
    expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument)).toBe(true);
    // the other settings: safe zones follow the viewer, calm motion is a radio group
    const safe = dlg.getByRole('switch', { name: 'Show safe zones' });
    expect(await safe.getAttribute('aria-checked')).toBe('true');
    await safe.click();
    expect(await safe.getAttribute('aria-checked')).toBe('false');
    expect(await page.locator('[data-testid=safe-zone-toggle]').getAttribute('aria-pressed')).toBe('false');
    expect(await page.evaluate(() => localStorage.getItem('lynk.safeZones'))).toBe('false');
    await safe.click();
    await dlg.getByRole('radio', { name: 'On' }).click();
    expect(await page.evaluate(() => localStorage.getItem('lynk.motion'))).toBe('on');
    expect(await page.locator('.app').getAttribute('data-reduced-motion')).not.toBeNull();
    await dlg.getByRole('radio', { name: 'System' }).click();
    // automatic updates only exist inside the desktop app
    expect(await dlg.getByRole('switch', { name: 'Update automatically' }).count()).toBe(0);
    expect(await dlg.textContent()).toMatch(/Lynk Motion \d+\.\d+\.\d+/);
    // back to Dutch with the keyboard: arrows move the choice in the radio group
    await english.focus();
    await page.keyboard.press('ArrowLeft');
    expect(await dlg.locator('h2').textContent()).toBe('Instellingen');
    expect(await page.textContent('[data-testid=export-open]')).toBe('Exporteren');
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
  });

  it('the spinner stands still under Rustige beweging and under the system setting', async () => {
    const spin = (p: Page) => p.evaluate(() => {
      const el = document.createElement('span');
      el.className = 'spinner';
      document.querySelector('.app')!.append(el);
      const name = getComputedStyle(el).animationName;
      el.remove();
      return name;
    });
    expect(await spin(page)).toBe('spin');
    await page.click('[data-testid=settings-open]');
    const dlg = page.locator('[data-testid=settings-dialog]');
    await dlg.waitFor();
    await dlg.getByRole('radio', { name: 'Aan' }).click();
    try {
      expect(await spin(page)).toBe('none');
    } finally {
      await dlg.getByRole('radio', { name: 'Systeem' }).click();
      await page.keyboard.press('Escape');
      await dlg.waitFor({ state: 'detached' });
    }
    const calm = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    try {
      await calm.goto(srv.url);
      await calm.waitForSelector('.app');
      expect(await spin(calm)).toBe('none');
    } finally {
      await calm.close();
    }
  });

  it('export shows nine platforms in the order of R3-07', async () => {
    const expected = {
      nl: ['TikTok9:16', 'Instagram Reels9:16', 'YouTube Shorts9:16', 'Instagram feed4:5', 'YouTube16:9 liggend', 'LinkedIn1:1 of 4:5', 'X16:9 of 1:1', 'WhatsAppmax. 15 MB', 'Eigen instellingAlles zelf kiezen'],
      en: ['TikTok9:16', 'Instagram Reels9:16', 'YouTube Shorts9:16', 'Instagram feed4:5', 'YouTube16:9 landscape', 'LinkedIn1:1 or 4:5', 'X16:9 or 1:1', 'WhatsAppmax. 15 MB', 'CustomChoose it all yourself'],
    };
    for (const lang of ['nl', 'en'] as const) {
      const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
      await p.addInitScript((l) => { localStorage.setItem('lynk.lang', l); }, lang);
      try {
        await p.goto(srv.url);
        await p.waitForSelector('[data-testid=viewer-canvas]');
        await p.click('[data-testid=export-open]');
        const dlg = p.locator('[data-testid=export-dialog]');
        await dlg.waitFor();
        // one radio group of nine cards, each mapped to its engine preset
        const cards = dlg.getByRole('radiogroup', { name: lang === 'nl' ? 'Waar plaats je de video?' : 'Where will you post the video?' }).getByRole('radio');
        expect(await cards.allTextContents(), lang).toEqual(expected[lang]);
        expect(await cards.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid'))))
          .toEqual(['tiktok', 'instagram-reels', 'youtube-shorts', 'instagram-feed', 'youtube', 'linkedin', 'x', 'whatsapp', 'custom'].map((id) => `platform-${id}`));
        // a 3 x 3 grid: three columns, three rows, read left to right
        const boxes = await cards.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: r.width, h: r.height }; }));
        expect(new Set(boxes.map((b) => b.x)).size, lang).toBe(3);
        expect(new Set(boxes.map((b) => b.y)).size, lang).toBe(3);
        for (let i = 0; i < 9; i++) {
          expect(boxes[i].x, `card ${i} column`).toBe(boxes[i % 3].x);
          expect(boxes[i].y, `card ${i} row`).toBe(boxes[Math.floor(i / 3) * 3].y);
        }
        expect(boxes[1].x).toBeGreaterThan(boxes[0].x);
        expect(boxes[3].y).toBeGreaterThan(boxes[0].y);
        // the whole dialog fits the window, its actions included
        const d = (await dlg.boundingBox())!;
        expect(inside({ x: d.x, y: d.y, w: d.width, h: d.height }, { x: 0, y: 0, w: 1440, h: 900 })).toBe(true);
      } finally {
        await p.close();
      }
    }
  });

  it('export dialog: choosing Instagram Reels and Gebalanceerd starts an export and shows the done state', async () => {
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
    const dlg = page.locator('[data-testid=export-dialog]');
    await dlg.waitFor();
    expect(await dlg.locator('h2').textContent()).toBe('Exporteren');
    // the platform cards are one radio group (the nine cards themselves: the test above); arrow keys move the choice
    await page.click('[data-testid=platform-instagram-reels]');
    expect(await page.getAttribute('[data-testid=platform-instagram-reels]', 'aria-checked')).toBe('true');
    await page.keyboard.press('ArrowRight');
    expect(await page.getAttribute('[data-testid=platform-youtube-shorts]', 'aria-checked')).toBe('true');
    expect(await focusedId()).toBe('platform-youtube-shorts');
    await page.keyboard.press('ArrowLeft');
    expect(await page.getAttribute('[data-testid=platform-instagram-reels]', 'aria-checked')).toBe('true');
    const quality = dlg.getByRole('radiogroup', { name: 'Kwaliteit' });
    await quality.getByRole('radio', { name: /Hoog/ }).click();
    const high = await page.textContent('[data-testid=export-estimate]');
    await quality.getByRole('radio', { name: /Gebalanceerd/ }).click();
    expect(await quality.getByRole('radio', { name: /Gebalanceerd/ }).getAttribute('aria-checked')).toBe('true');
    const info = await page.textContent('[data-testid=export-info]');
    expect(info).toMatch(/^1080×1920 · 30 fps · 0:\d\d$/);
    const estimate = await page.textContent('[data-testid=export-estimate]');
    expect(estimate).toMatch(/^Geschat ± \d+ MB$/);
    expect(Number(/\d+/.exec(estimate!)![0])).toBeLessThanOrEqual(Number(/\d+/.exec(high!)![0]));
    await page.click('[data-testid=export-start]');
    // busy: a progress bar for the whole export, no stop button (the engine cannot cancel)
    await page.locator('[data-testid=export-progress]').waitFor();
    expect(await dlg.locator('h2').textContent()).toBe('Bezig met exporteren');
    expect(await page.textContent('[data-testid=export-dialog]')).toContain('Je video wordt klaargemaakt voor Instagram Reels.');
    expect(await dlg.getByRole('button', { name: 'Stoppen' }).count()).toBe(0);
    // Sluiten hides the dialog, not the export: the top bar shows its progress and reopens it
    await dlg.getByRole('button', { name: 'Sluiten', exact: true }).last().click();
    await dlg.waitFor({ state: 'detached' });
    expect(await page.textContent('[data-testid=export-open]')).toMatch(/^Exporteren \d+%$/);
    // in the smallest window the running export fits the top bar: one line, nothing clipped, undo and redo stay centred
    await page.setViewportSize({ width: 1100, height: 700 });
    const bar = await topBarLayout(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    expect(bar.exportText).toMatch(/^Exporteren \d+%$/);
    expect(bar.height).toBe(52);
    expect(bar.exportHeight).toBe(32);
    expect(bar.clipped, 'clipped in the top bar').toEqual([]);
    expect(Math.abs(bar.centreOffset), 'undo and redo off centre').toBeLessThan(1);
    expect(bar.gapToRight, 'centre group runs into the right group').toBeGreaterThanOrEqual(16);
    await page.click('[data-testid=export-open]');
    await dlg.waitFor();
    expect(await dlg.locator('h2').textContent()).toMatch(/^(Bezig met exporteren|Je video is klaar)$/);
    if (await page.locator('[data-testid=export-result]').count() === 0) {
      await dlg.getByRole('button', { name: 'Sluiten', exact: true }).last().click();
      await dlg.waitFor({ state: 'detached' });
      // finished while the dialog was closed: a quiet notice opens the result
      const notice = page.locator('[data-testid=export-notice]');
      await notice.waitFor({ timeout: 110_000 });
      expect(await notice.getAttribute('role')).toBe('status');
      expect(await notice.textContent()).toContain('Je video is klaar');
      expect(await page.textContent('[data-testid=export-open]')).toBe('Exporteren');
      await notice.getByRole('button', { name: 'Bekijken' }).click();
      expect(await notice.count()).toBe(0);
    }
    await page.waitForSelector('[data-testid=export-result]', { timeout: 110_000 });
    expect(await dlg.locator('h2').textContent()).toBe('Je video is klaar');
    const result = await page.textContent('[data-testid=export-result]');
    expect(result).toContain('Opgeslagen');
    expect(result).toMatch(/\.mp4/);
    expect(result).toMatch(/\d+,\d MB · 0:\d\d · 1080×1920/);
    // in a plain browser the primary action downloads the file
    const href = await page.getAttribute('[data-testid=export-download]', 'href');
    expect(href).toMatch(/^\/project-files\/exports\/.+\.mp4$/);
    expect(await page.getAttribute('[data-testid=export-download]', 'class')).toContain('primary');
    const file = join(dir, decodeURIComponent(href!.replace('/project-files/', '')));
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).size).toBeGreaterThan(10_000);
    const res = await fetch(`${srv.url}${href}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await dlg.getByRole('button', { name: 'Nog een versie maken' }).count()).toBe(1);
    // once seen and closed, Exporteren opens a fresh choice (with the last choice kept), not the old result
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
    await page.click('[data-testid=export-open]');
    await dlg.waitFor();
    expect(await dlg.locator('h2').textContent()).toBe('Exporteren');
    expect(await page.getAttribute('[data-testid=platform-instagram-reels]', 'aria-checked')).toBe('true');
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
  });

  it('LinkedIn exports with the linkedin preset', async () => {
    await page.click('[data-testid=export-open]');
    const dlg = page.locator('[data-testid=export-dialog]');
    await dlg.waitFor();
    await page.click('[data-testid=platform-linkedin]');
    expect(await page.getAttribute('[data-testid=platform-linkedin]', 'aria-checked')).toBe('true');
    // a 9:16 project: LinkedIn takes it as it is, so no aspect warning
    expect(await dlg.locator('.ui-export-warn').count()).toBe(0);
    expect(await page.textContent('[data-testid=export-info]')).toMatch(/^1080×1920 · 30 fps · 0:\d\d$/);
    const sent = page.waitForRequest((r) => r.url().endsWith('/api/export') && r.method() === 'POST');
    await page.click('[data-testid=export-start]');
    expect((await sent).postDataJSON()).toMatchObject({ preset: 'linkedin', quality: 'balanced' });
    await page.locator('[data-testid=export-progress]').waitFor();
    expect(await page.textContent('[data-testid=export-dialog]')).toContain('Je video wordt klaargemaakt voor LinkedIn.');
    await page.waitForSelector('[data-testid=export-result]', { timeout: 110_000 });
    expect(await dlg.textContent()).toContain('Je kunt hem nu op LinkedIn plaatsen.');
    const result = await page.textContent('[data-testid=export-result]');
    expect(result).toMatch(/\d+,\d MB · 0:\d\d · 1080×1920/);
    // the engine resolved the linkedin preset: its 30 fps cap and its limits, not another platform's
    const jobs = (await (await fetch(`${srv.url}/api/state`)).json()).jobs as { result?: { preset: string; file: string } }[];
    const done = jobs.map((j) => j.result).filter((r) => r?.preset === 'linkedin');
    expect(done.length).toBe(1);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', done[0]!.file], { encoding: 'utf8' }));
    expect(probe.streams[0]).toMatchObject({ width: 1080, height: 1920, r_frame_rate: '30/1' });
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
  });

  it('a note added in the studio appears in lynk context', async () => {
    await seek(1);
    await page.click('[data-testid=add-note]');
    const field = page.locator('[data-testid=note-field]');
    await field.waitFor();
    expect(await field.evaluate((el) => el === document.activeElement)).toBe(true);
    // Escape cancels, empty text cancels.
    await page.keyboard.press('Escape');
    expect(await page.locator('[data-testid=note-field]').count()).toBe(0);
    await page.click('[data-testid=add-note]');
    await page.keyboard.press('Enter');
    expect(await page.locator('[data-testid=note-field]').count()).toBe(0);
    expect((await state()).markers.length).toBe(0);
    // Typed text survives a click elsewhere; Annuleren drops it; Bewaren saves it.
    await page.click('[data-testid=add-note]');
    await page.locator('[data-testid=note-field]').fill('Tijdelijk');
    await page.click('[data-testid=viewer-canvas]', { position: { x: 5, y: 5 } });
    expect(await page.locator('[data-testid=note-field]').inputValue()).toBe('Tijdelijk');
    expect(await page.getAttribute('[data-testid=note-popover]', 'role')).toBe('dialog');
    await page.click('[data-testid=note-cancel]');
    expect(await page.locator('[data-testid=note-field]').count()).toBe(0);
    expect((await state()).markers.length).toBe(0);
    await page.click('[data-testid=add-note]');
    await page.locator('[data-testid=note-field]').fill('Eerst bewaren');
    await page.click('[data-testid=note-save]');
    await until((x) => x.markers.some((m) => m.label === 'Eerst bewaren'));
    await page.click('[data-testid=note-tag]');
    await page.click('[data-testid=rail-notes]');
    await page.click('[data-testid=note-delete]');
    await until((x) => x.markers.length === 0);
    await page.click('[data-testid=rail-notes]');
    // Enter saves.
    await page.click('[data-testid=add-note]');
    await page.locator('[data-testid=note-field]').fill('  Maak deze titel iets groter  ');
    await page.keyboard.press('Enter');
    const p = await until((x) => x.markers.some((m) => m.kind === 'note'));
    expect(p.markers[0].label).toBe('Maak deze titel iets groter');
    // the server has it; the page shows it once the reply or the change event is in
    await page.locator('[data-testid=note-tag]').waitFor();
    expect(await page.locator('[data-testid=note-tag]').count()).toBe(1);
    expect(await page.getAttribute('[data-testid=note-tag]', 'title')).toContain('Maak deze titel iets groter');
    await page.locator('[data-testid=note-bubble]').waitFor();
    expect(await page.locator('[data-testid=note-card]').innerText()).toContain('Maak deze titel iets groter');
    const { stdout } = await pexec(process.execPath, [LYNK, 'context', dir]);
    expect(stdout).toContain('Notes from the person');
    expect(stdout).toContain('Maak deze titel iets groter');
    // The tag moves the playhead; the rail list shows, jumps and deletes.
    await seek(3);
    expect(await page.locator('[data-testid=note-bubble]').count()).toBe(0);
    await page.click('[data-testid=note-tag]');
    await page.locator('[data-testid=note-bubble]').waitFor();
    await seek(3);
    await page.click('[data-testid=rail-notes]');
    expect(await page.locator('[data-testid=note-row]').innerText()).toContain('Maak deze titel iets groter');
    await page.click('[data-testid=note-jump]');
    await page.locator('[data-testid=note-bubble]').waitFor();
    await page.click('[data-testid=note-delete]');
    await until((x) => x.markers.length === 0);
    await page.locator('[data-testid=note-tag]').waitFor({ state: 'detached' });
    await page.click('[data-testid=rail-notes]');
  });

  it('logged no errors in the page', () => {
    expect(errors).toEqual([]);
  });
});

describe('editor layout, 4:5 at 1280x800 (e2e)', () => {
  let srv45: Server;
  let p45: Page;

  beforeAll(async () => {
    const d = tempDir('lynk-e2e-45-');
    const m = testMedia();
    const store = await ProjectStore.init(d, { name: 'Wandeling Posbank', width: 1080, height: 1350 });
    const talk = await store.importMedia(m.talk, { id: 'm_talk' });
    const music = await store.importMedia(m.music, { id: 'm_music' });
    const [main, overlay] = store.project.tracks;
    const r = await store.apply([
      { op: 'clip.add', trackId: main.id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0 } },
      { op: 'clip.add', trackId: overlay.id, clip: { id: 'c_text', type: 'text', text: 'Welkom in mijn tuin', start: 0, duration: 3 } },
      { op: 'track.add', kind: 'audio', id: 't_music', index: 0 },
      { op: 'clip.add', trackId: 't_music', clip: { id: 'c_music', type: 'audio', mediaId: music.id, start: 0 } },
    ]);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    store.close();
    srv45 = await startStudioServer({ dir: d, port: 0 });
    p45 = await (await getBrowser()).newPage({ viewport: { width: 1280, height: 800 } });
    await p45.goto(srv45.url);
    await p45.waitForSelector('[data-testid=viewer-canvas]');
    await p45.waitForSelector('[data-testid=clip-c_text]');
    await waitForStableCanvas(p45);
  });

  afterAll(async () => {
    await p45?.close();
    await srv45?.close();
  });

  it('editor shows rail, stage, inspector and timeline at 1280x800 for a 4:5 project', async () => {
    await expectEditorFits(p45, 1280, 800, 4 / 5);
    // with a clip selected and a tool panel open it still fits
    await p45.click('[data-testid=clip-c_text]', { position: { x: 10, y: 10 } });
    await p45.click('[data-testid=rail-text]');
    await expectEditorFits(p45, 1280, 800, 4 / 5);
    await p45.click('[data-testid=rail-text]');
  });

  it('editor fits a 4:5 project at the smallest desktop window, 1100x700', async () => {
    const p = await (await getBrowser()).newPage({ viewport: { width: 1100, height: 700 } });
    await p.goto(srv45.url);
    await p.waitForSelector('[data-testid=viewer-canvas]');
    await expectEditorFits(p, 1100, 700, 4 / 5);
    expect(await overflowingButtons(p)).toEqual([]);
    await p.close();
  });

  it('tool panels name and explain their styles, templates and scenes in Dutch, without em dashes', async () => {
    const english = new Set([...Object.values(TEXT_STYLE_PRESETS), ...Object.values(CAPTION_STYLE_PRESETS), ...Object.values(BUILTIN_SCENES), ...Object.values(TEMPLATES)].map((p) => p.description));
    for (const tool of ['text', 'captions', 'shapes'] as const) {
      await p45.click(`[data-testid=rail-${tool}]`);
      const panel = p45.locator(`[data-testid=flyout][data-tool=${tool}]`);
      await panel.waitFor();
      if (tool === 'shapes') {
        await p45.click('[data-testid=template-lowerThird]');
        await panel.locator('.template-form').waitFor();
      }
      const texts = await panel.evaluate((el) => [...el.querySelectorAll('*')].flatMap((e) => [
        [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim(),
        e.getAttribute('title') ?? '', e.getAttribute('placeholder') ?? '',
      ]).filter(Boolean));
      expect(texts.filter((x) => x.includes(String.fromCharCode(0x2014))), tool).toEqual([]);
      expect(texts.filter((x) => english.has(x)), tool).toEqual([]);
      await p45.click(`[data-testid=rail-${tool}]`);
    }
    await p45.click('[data-testid=rail-captions]');
    expect(await p45.locator('[data-testid=flyout] .preset-row').first().innerText()).not.toMatch(/Bold pop/);
    await p45.click('[data-testid=rail-captions]');
  });

  it('every pointer target is at least 32 px, in the editor and in Instellingen', async () => {
    await p45.click('[data-testid=clip-c_text]', { position: { x: 10, y: 10 } });
    await p45.waitForTimeout(150);
    // the track buttons show on hover and keyboard focus
    await p45.hover('.track-header');
    expect(await smallTargets(p45)).toEqual([]);
    await p45.click('[data-testid=clip-c_video]', { position: { x: 10, y: 10 } });
    await p45.waitForTimeout(150);
    expect(await smallTargets(p45)).toEqual([]);
    await p45.click('[data-testid=settings-open]');
    await p45.locator('[data-testid=settings-dialog]').waitFor();
    expect(await smallTargets(p45)).toEqual([]);
    await p45.getByRole('tab', { name: 'AI-assistent' }).click();
    await p45.locator('[data-testid=settings-key-input]').waitFor();
    expect(await smallTargets(p45), 'AI-assistent').toEqual([]);
    await p45.keyboard.press('Escape');
    await p45.locator('[data-testid=settings-dialog]').waitFor({ state: 'detached' });
  });

  it('text keeps AA contrast in the editor and in the export and settings dialogs, also on chosen options', async () => {
    await p45.click('[data-testid=clip-c_text]', { position: { x: 10, y: 10 } });
    await p45.waitForTimeout(150);
    expect(await lowContrast(p45), 'editor').toEqual([]);
    await p45.click('[data-testid=export-open]');
    const dlg = p45.locator('[data-testid=export-dialog]');
    await dlg.waitFor();
    await p45.click('[data-testid=platform-instagram-feed]');
    await p45.click('[data-testid=quality-balanced]');
    await p45.waitForTimeout(250);
    expect(await lowContrast(p45), 'export').toEqual([]);
    await p45.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
    await p45.click('[data-testid=settings-open]');
    await p45.locator('[data-testid=settings-dialog]').waitFor();
    await p45.waitForTimeout(250);
    expect(await lowContrast(p45), 'settings').toEqual([]);
    await p45.getByRole('tab', { name: 'AI-assistent' }).click();
    await p45.locator('[data-testid=settings-key-input]').waitFor();
    await p45.waitForTimeout(250);
    expect(await lowContrast(p45), 'AI-assistent').toEqual([]);
    await p45.keyboard.press('Escape');
    await p45.locator('[data-testid=settings-dialog]').waitFor({ state: 'detached' });
  });

  it('no button label overflows in Dutch', async () => {
    expect(await p45.evaluate(() => document.documentElement.lang)).toBe('nl');
    expect(await overflowingButtons(p45)).toEqual([]);
    for (const clip of ['c_text', 'c_video', 'c_music']) {
      await p45.click(`[data-testid=clip-${clip}]`, { position: { x: 10, y: 10 } });
      await p45.waitForTimeout(150);
      expect(await overflowingButtons(p45), clip).toEqual([]);
    }
    for (const tool of ['media', 'text', 'captions', 'music', 'shapes', 'notes']) {
      await p45.click(`[data-testid=rail-${tool}]`);
      await p45.locator(`[data-testid=flyout][data-tool=${tool}]`).waitFor();
      expect(await overflowingButtons(p45), tool).toEqual([]);
    }
    await p45.click('[data-testid=rail-notes]');
    await p45.click('[data-testid=tab-transcript]');
    expect(await overflowingButtons(p45), 'transcript').toEqual([]);
    await p45.click('[data-testid=tab-inspector]');
    // the timeline tools row keeps its groups inside the row
    const row = await p45.evaluate(() => [...document.querySelectorAll('[data-testid=timeline] .tl-toolbar > *')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className));
    expect(row).toEqual([]);
  });
});

const LYNK = resolve(import.meta.dirname, '..', 'bin', 'lynk.mjs');
const pexec = promisify(execFile);

/** Run the real `lynk` CLI in its own process, as an agent would. */
async function lynk(...args: string[]) {
  await pexec(process.execPath, [LYNK, ...args]);
}

/** An empty project (no media, no clips) and a studio server on it. */
async function emptyProject(name: string): Promise<{ dir: string; srv: Server }> {
  const d = tempDir('lynk-e2e-journey-');
  const store = await ProjectStore.init(d, { name });
  store.close();
  return { dir: d, srv: await startStudioServer({ dir: d, port: 0 }) };
}

const stageOf = (p: Page) => p.evaluate(() => document.querySelector('.app')?.getAttribute('data-stage') ?? null);

describe('Stiltes weghalen (e2e)', () => {
  let sd: { srv: Server; page: Page };

  beforeAll(async () => {
    const d = tempDir('lynk-e2e-silences-');
    const m = testMedia();
    const store = await ProjectStore.init(d, { name: 'Stiltes' });
    // the talking head is silent at 2-3 s and 4.5-5 s; b-roll with sound covers the first silence, and music
    // that is not transcribed (so it counts as music) is cut with the second
    const talk = await store.importMedia(m.talk, { id: 'm_talk' });
    await store.saveTranscript(talk.id, {
      format: 'lynkmotion.transcript', version: 1, mediaId: talk.id, provider: 'fixture',
      words: [{ id: 'w0', text: 'Hallo', start: 0.2, end: 0.6 }, { id: 'w1', text: 'daar', start: 3.2, end: 3.6 }],
    });
    const broll = await store.importMedia(m.rotated, { id: 'm_broll' });
    const music = await store.importMedia(m.music, { id: 'm_music' });
    const [main, overlay] = store.project.tracks;
    const r = await store.apply([
      { op: 'clip.add', trackId: main.id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0 } },
      { op: 'clip.add', trackId: overlay.id, clip: { id: 'c_broll', type: 'video', mediaId: broll.id, start: 1.5 } },
      { op: 'track.add', kind: 'audio', id: 't_music', index: 0 },
      { op: 'clip.add', trackId: 't_music', clip: { id: 'c_music', type: 'audio', mediaId: music.id, start: 0 } },
    ]);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    store.close();
    const srv = await startStudioServer({ dir: d, port: 0 });
    const page = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(srv.url);
    await page.waitForSelector('[data-testid=clip-c_broll]');
    sd = { srv, page };
  });

  afterAll(async () => {
    await sd?.page.close();
    await sd?.srv.close();
  });

  it('says in Dutch which clip kept a silence, by its name, and not that music was cut', async () => {
    await sd.page.click('[data-testid=remove-silences]');
    const toast = sd.page.locator('[data-testid=error-toast]');
    await toast.waitFor();
    const text = await toast.innerText();
    expect(text).toContain('Stiltes weghalen');
    expect(text).toContain('Niet overal geknipt: onder rotated.mp4 klinkt nog geluid.');
    // the music that was cut is for agents (the op warning), not a toast she cannot act on
    expect(text).not.toContain('muziek');
    // no English core sentence and no clip ids
    expect(text).not.toContain('has sound there');
    expect(text).not.toContain('c_');
  });

  it('says when there is nothing left to cut', async () => {
    const page = sd.page;
    const toast = page.locator('[data-testid=error-toast]');
    if (await toast.count()) await toast.locator('button').click();
    // without the b-roll the kept silence is cut, quietly
    const r = await fetch(`${sd.srv.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: [{ op: 'clip.remove', id: 'c_broll' }], source: 'test' }) });
    expect(r.ok).toBe(true);
    const revision = async () => (await (await fetch(`${sd.srv.url}/api/state`)).json()).project.revision as number;
    const before = await revision();
    await page.click('[data-testid=remove-silences]');
    for (const end = Date.now() + 10_000; await revision() === before && Date.now() < end;) await page.waitForTimeout(100);
    expect(await revision()).toBeGreaterThan(before);
    await page.waitForTimeout(300);
    expect(await toast.count()).toBe(0);
    // what is left is shorter than the minimum: nothing to cut and nothing in the way
    await page.click('[data-testid=remove-silences]');
    await toast.waitFor();
    expect(await toast.innerText()).toContain('Geen stiltes gevonden om weg te halen.');
  });
});

/**
 * Sample the journey every animation frame until the editor shows: the stages seen, the computed transform
 * of the animated panels and the progress card, the stage's transform, and the web animations that ran.
 */
function sampleHandover(p: Page) {
  return p.evaluate(() => new Promise<{
    stages: string[]; transforms: Record<string, string[]>; stage: string[];
    animations: { duration: number; delay: number; transform: boolean }[]; sameCanvas: boolean;
  }>((resolve, reject) => {
    const canvas = document.querySelector('[data-testid=viewer-canvas]');
    const stages: string[] = [];
    const transforms: Record<string, string[]> = {};
    const stage: string[] = [];
    const seen = new Set<Animation>();
    const animations: { duration: number; delay: number; transform: boolean }[] = [];
    const started = performance.now();
    const tick = () => {
      const s = document.querySelector('.app')?.getAttribute('data-stage') ?? 'none';
      if (stages[stages.length - 1] !== s) stages.push(s);
      if (s === 'handover') {
        for (const el of document.querySelectorAll<HTMLElement>('[data-panel], [data-testid=progress-card]')) {
          const key = el.getAttribute('data-panel') ?? 'card';
          (transforms[key] ??= []).push(getComputedStyle(el).transform);
        }
        const st = document.querySelector('[data-testid=viewer-stage]');
        if (st) stage.push(getComputedStyle(st).transform);
        for (const a of document.getAnimations()) {
          if (seen.has(a) || a.constructor.name !== 'Animation') continue;
          seen.add(a);
          const effect = a.effect as KeyframeEffect;
          const t = effect.getTiming();
          animations.push({ duration: Number(t.duration), delay: Number(t.delay ?? 0), transform: effect.getKeyframes().some((k) => 'transform' in k) });
        }
      }
      const rail = document.querySelector('[data-testid=tool-rail]');
      if (s === 'editing' && rail && getComputedStyle(rail).visibility === 'visible') {
        resolve({ stages, transforms, stage, animations, sameCanvas: document.querySelector('[data-testid=viewer-canvas]') === canvas });
        return;
      }
      if (performance.now() - started > 20_000) { reject(new Error(`no editor after 20 s; stages ${stages.join(' > ')}`)); return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
}

const STEPS = 'Beelden bekeken|Stiltes weggeknipt|Ondertitels toevoegen';

describe('journey: waiting, working and handover (e2e)', () => {
  let jp: { dir: string; srv: Server };
  let pj: Page;

  beforeAll(async () => {
    jp = await emptyProject('Nieuwe video');
    pj = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    await pj.goto(jp.srv.url);
  });

  afterAll(async () => {
    await pj?.close();
    await jp?.srv.close();
  });

  it('an empty project opens on Wat wil je maken?', async () => {
    const screen = pj.locator('[data-testid=start-screen]');
    await screen.waitFor();
    expect(await stageOf(pj)).toBe('waiting');
    expect(await pj.textContent('[data-testid=start-screen] h1')).toBe('Wat wil je maken?');
    // the provider's name fills the line, the composer's label and the quiet note
    await expect.poll(() => screen.textContent()).toContain('Vertel Claude wat voor video je wilt.');
    expect(await screen.textContent()).toContain('Claude via je eigen sleutel');
    const drop = (await pj.locator('[data-testid=drop-zone]').boundingBox())!;
    expect([drop.width, drop.height]).toEqual([300, 533]);
    expect(await pj.getByRole('button', { name: 'Bestanden kiezen' }).isVisible()).toBe(true);
    expect(await pj.locator('[data-testid=start-screen] input[type=file]').count()).toBe(1);
    const composer = pj.getByRole('textbox', { name: 'Bericht aan Claude' });
    expect(await composer.getAttribute('placeholder')).toBe('Bijvoorbeeld: maak een Reel van mijn tuin');
    // Beginnen waits for her words
    const begin = pj.getByRole('button', { name: 'Beginnen', exact: true });
    expect(await begin.isDisabled()).toBe(true);
    const chips = screen.locator('[data-testid=start-chips] button');
    expect(await chips.allTextContents()).toEqual(['Reel van 30 seconden', 'Knip de stiltes weg', 'Zet er ondertitels onder', 'Voeg muziek toe']);
    // a chip fills the composer and focuses it, a second one is added to it; neither sends
    await chips.nth(0).click();
    expect(await composer.inputValue()).toBe('Reel van 30 seconden');
    expect(await composer.evaluate((el) => el === document.activeElement)).toBe(true);
    await chips.nth(1).click();
    expect(await composer.inputValue()).toBe('Reel van 30 seconden. Knip de stiltes weg');
    // the button follows the text on React's next render: wait for it
    await expect.poll(() => begin.isDisabled(), { timeout: 5000 }).toBe(false);
    expect(await stageOf(pj)).toBe('waiting');
    // Shift+Enter is a new line, not a send
    await composer.press('Shift+Enter');
    expect(await composer.inputValue()).toBe('Reel van 30 seconden. Knip de stiltes weg\n');
    await composer.fill('');
    // the field first (a failure then shows what is left in it), then the button that follows it
    await expect.poll(() => composer.inputValue(), { timeout: 5000 }).toBe('');
    await expect.poll(() => begin.isDisabled(), { timeout: 5000 }).toBe(true);
    expect(await pj.getByRole('button', { name: 'Zelf beginnen' }).isVisible()).toBe(true);
    // the old screen's connect button is gone: other AI apps are in Settings, AI-assistent
    expect(await pj.getByRole('button', { name: 'Claude koppelen' }).count()).toBe(0);
    expect(await pj.textContent('[data-testid=activity]')).toContain('Nog niet begonnen');
    expect(await pj.locator('[data-testid=tool-rail]').count()).toBe(0);
    expect(await pj.locator('[data-testid=export-open]').count()).toBe(0);
  });

  it('shows the progress card when an agent reports progress', async () => {
    await lynk('progress', jp.dir, '--steps', STEPS, '--current', '0', '--eta', '120');
    const card = pj.locator('[data-testid=progress-card]');
    await card.waitFor();
    expect(await stageOf(pj)).toBe('working');
    // no AI app has connected (the CLI reports the plan), so the card says "De AI"
    expect(await card.textContent()).toContain('De AI bewerkt je video');
    expect(await card.textContent()).toContain('Stap 1 van 3');
    expect(await card.textContent()).toContain('Nog ongeveer 2 minuten');
    expect(await card.locator('[role=progressbar]').getAttribute('aria-valuenow')).toBe('0');
    expect(await card.locator('li').count()).toBe(3);
    expect(await card.locator('li[aria-current=step]').textContent()).toContain('Beelden bekeken');
    expect((await card.boundingBox())!.width).toBe(380);
    // her video, without the editor around it
    expect(await pj.isVisible('[data-testid=viewer-canvas]')).toBe(true);
    expect(await pj.isVisible('[data-testid=tool-rail]')).toBe(false);
    expect(await pj.isVisible('[data-testid=inspector-column]')).toBe(false);
    expect(await pj.isVisible('[data-testid=timeline]')).toBe(false);
    expect(await pj.isVisible('[data-testid=export-open]')).toBe(false);
    expect(await pj.textContent('[data-testid=activity]')).toContain('De AI is bezig');
    expect(await pj.getByRole('button', { name: 'Toch zelf bewerken' }).isVisible()).toBe(true);
    // the next step moves the bar
    await lynk('progress', jp.dir, '--current', '1');
    await expect.poll(() => card.textContent()).toContain('Stap 2 van 3');
    expect(await card.locator('[role=progressbar]').getAttribute('aria-valuenow')).toBe('33');
  });

  it('hands over to the editor when progress is done', async () => {
    const sampled = sampleHandover(pj);
    await lynk('progress', jp.dir, '--current', '2', '--done');
    const r = await sampled;
    expect(r.stages).toEqual(['working', 'handover', 'editing']);
    // the panels slide in and the video moves: transforms ran
    expect(r.transforms.rail?.some((t) => t !== 'none')).toBe(true);
    expect(r.transforms.timeline?.some((t) => t !== 'none')).toBe(true);
    expect(new Set(r.stage).size).toBeGreaterThan(2);
    // one preview: the video did not reload
    expect(r.sameCanvas).toBe(true);
    expect(await pj.locator('[data-testid=progress-card]').count()).toBe(0);
    expect(await pj.isVisible('[data-testid=timeline]')).toBe(true);
    expect(await pj.isVisible('[data-testid=export-open]')).toBe(true);
    expect(await pj.evaluate(() => getComputedStyle(document.querySelector('[data-testid=viewer-stage]')!).transform)).toBe('none');
  });

  it('under reduced motion the handover only fades', async () => {
    const rp = await emptyProject('Rustig');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    try {
      await p.goto(rp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      await lynk('progress', rp.dir, '--steps', STEPS, '--current', '1');
      await p.locator('[data-testid=progress-card]').waitFor();
      const before = await p.evaluate(() => getComputedStyle(document.querySelector('[data-testid=viewer-stage]')!).transform);
      const sampled = sampleHandover(p);
      await lynk('progress', rp.dir, '--current', '2', '--done');
      const r = await sampled;
      expect(r.stages).toEqual(['working', 'handover', 'editing']);
      for (const [panel, ts] of Object.entries(r.transforms)) {
        expect(ts.length, panel).toBeGreaterThan(0);
        expect(ts.every((t) => t === 'none'), `${panel}: ${[...new Set(ts)].join(', ')}`).toBe(true);
      }
      // the video does not slide: it is where it was, or already in the editor
      expect([...new Set(r.stage)].every((t) => t === before || t === 'none'), [...new Set(r.stage)].join(', ')).toBe(true);
      expect(r.animations.length).toBeGreaterThan(0);
      for (const a of r.animations) {
        expect(a.transform).toBe(false);
        expect(a.duration).toBeLessThanOrEqual(300);
      }
    } finally {
      await p.close();
      await rp.srv.close();
    }
  });

  it('her video is watch only while Claude works: clicks, drags and keys change nothing', async () => {
    const wp = await emptyProject('Kijken');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(wp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      // an agent puts her footage in and announces its plan
      const talk = await wp.srv.store.importMedia(testMedia().talk, { id: 'm_talk' });
      const r = await wp.srv.store.apply([{ op: 'clip.add', trackId: wp.srv.store.project.tracks[0].id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0 } }], { source: 'cli' });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      await lynk('progress', wp.dir, '--steps', STEPS, '--current', '0');
      await p.locator('[data-testid=progress-card]').waitFor();
      await waitForStableCanvas(p);
      // the viewer has drawn her frame (the backdrop copies it), so a click could hit the clip
      await expect.poll(() => p.isVisible('.backdrop-frame'), { timeout: 10_000 }).toBe(true);
      await p.waitForTimeout(300);
      const before = (await state()).revision;
      const c = (await p.locator('[data-testid=viewer-canvas]').boundingBox())!;
      const mid = { x: c.x + c.width / 2, y: c.y + c.height / 2 };
      const diag = () => p.evaluate(() => ({
        handles: document.querySelectorAll('[data-testid=handles]').length,
        focus: document.activeElement?.getAttribute('data-testid') ?? null,
      }));
      // a click does not select her video or put the focus on it
      await p.mouse.click(mid.x, mid.y);
      await p.waitForTimeout(200);
      expect(await diag()).toEqual({ handles: 0, focus: null });
      // a drag does not move it
      await drag(mid, { x: mid.x + 60, y: mid.y + 40 });
      await p.waitForTimeout(300);
      expect((await state()).revision).toBe(before);
      // keys do not nudge, crop or cut it, also with the stage focused by Tab
      for (let i = 0; i < 12; i++) {
        await p.keyboard.press('Tab');
        expect((await diag()).focus, `tab ${i}`).not.toBe('viewer-stage');
      }
      for (const key of ['ArrowRight', 'ArrowDown', 'c', 'Delete', 's']) await p.keyboard.press(key);
      await p.waitForTimeout(500);
      expect(await stageOf(p)).toBe('working');
      expect((await state()).revision).toBe(before);
      expect((await diag()).handles).toBe(0);
    } finally {
      await p.close();
      await wp.srv.close();
    }

    async function state() {
      return (await (await fetch(`${wp.srv.url}/api/state`)).json()).project as Project;
    }
    async function drag(from: { x: number; y: number }, to: { x: number; y: number }) {
      await p.mouse.move(from.x, from.y);
      await p.mouse.down();
      await p.mouse.move(to.x, to.y, { steps: 6 });
      await p.mouse.up();
    }
  });

  it('plays the handover when the stage goes straight from waiting to handover', async () => {
    const hp = await emptyProject('Meteen klaar');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(hp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      // a finished plan without any edit yet keeps the empty project waiting
      await lynk('progress', hp.dir, '--steps', STEPS, '--current', '2', '--done');
      await p.waitForTimeout(300);
      expect(await stageOf(p)).toBe('waiting');
      // its edit arrives after: the studio hands over directly
      const sampled = sampleHandover(p);
      const r = await fetch(`${hp.srv.url}/api/ops`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'cli', ops: [{ op: 'clip.add', trackId: hp.srv.store.project.tracks[0].id, clip: { id: 'c_text', type: 'text', text: 'Hallo', start: 0, duration: 2 } }] }),
      });
      expect(r.ok).toBe(true);
      const s = await sampled;
      expect(s.stages).toEqual(['waiting', 'handover', 'editing']);
      // the choreography ran: the panels slid in
      expect(s.transforms.rail?.some((t) => t !== 'none')).toBe(true);
      expect(s.transforms.timeline?.some((t) => t !== 'none')).toBe(true);
    } finally {
      await p.close();
      await hp.srv.close();
    }
  });

  it('her own upload and transcript on the waiting screen do not start "Claude is bezig"', async () => {
    const up = await emptyProject('Zelf uploaden');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    // a transcription service that answers at once
    const asr = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ language: 'nl', text: 'Hoi.', words: [{ word: 'Hoi', start: 0.1, end: 0.4 }] })); });
    await new Promise<void>((r) => asr.listen(0, '127.0.0.1', () => r()));
    const env = { key: process.env.OPENAI_API_KEY, base: process.env.OPENAI_BASE_URL };
    process.env.OPENAI_API_KEY = 'test';
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(asr.address() as AddressInfo).port}`;
    try {
      await p.goto(up.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      await p.setInputFiles('[data-testid=start-file-input]', testMedia().talk);
      // her file in the list: its name and duration, under the count
      await p.locator('[data-testid=start-added]', { hasText: '1 video toegevoegd' }).waitFor();
      const file = p.locator('[data-testid=start-files] li');
      expect(await file.count()).toBe(1);
      expect(await file.locator('.start-file-name').textContent()).toBe('talk.mp4');
      expect(await file.locator('.start-file-dur').textContent()).toBe('0:06');
      expect(await p.textContent('[data-testid=drop-zone]')).toContain('Sleep meer beelden hierheen');
      // the same request the studio's transcribe button sends
      const mediaId = up.srv.store.project.media[0].id;
      const r = await fetch(`${up.srv.url}/api/transcribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mediaId, provider: 'openai' }) });
      expect(r.status, await r.clone().text()).toBe(200);
      await p.waitForTimeout(1500);
      expect(await stageOf(p)).toBe('waiting');
      expect(await p.textContent('[data-testid=activity]')).toContain('Nog niet begonnen');
      expect(await p.textContent('[data-testid=activity]')).not.toContain('Claude is bezig');
    } finally {
      process.env.OPENAI_API_KEY = env.key;
      process.env.OPENAI_BASE_URL = env.base;
      if (env.key === undefined) delete process.env.OPENAI_API_KEY;
      if (env.base === undefined) delete process.env.OPENAI_BASE_URL;
      asr.close();
      await p.close();
      await up.srv.close();
    }
  });

  it('skip link opens the editor while Claude keeps working', async () => {
    const sp = await emptyProject('Zelf');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(sp.srv.url);
      await lynk('progress', sp.dir, '--steps', STEPS, '--current', '0');
      await p.locator('[data-testid=progress-card]').waitFor();
      await p.getByRole('button', { name: 'Toch zelf bewerken' }).click();
      await p.locator('[data-testid=tool-rail]').waitFor({ state: 'visible' });
      expect(await stageOf(p)).toBe('editing');
      expect(await p.locator('[data-testid=progress-card]').count()).toBe(0);
      // Claude was not stopped: the plan goes on and the status line stays live
      expect(sp.srv.store.progress?.done).toBe(false);
      expect(await p.textContent('[data-testid=activity]')).toContain('De AI is bezig');
      await lynk('progress', sp.dir, '--current', '1');
      await p.waitForTimeout(300);
      expect(await stageOf(p)).toBe('editing');
      // later agent edits still arrive live
      const r = await fetch(`${sp.srv.url}/api/ops`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'cli', ops: [{ op: 'clip.add', trackId: sp.srv.store.project.tracks[0].id, clip: { id: 'c_late', type: 'text', text: 'Hallo', start: 0, duration: 2 } }] }),
      });
      expect(r.ok).toBe(true);
      await p.locator('[data-testid=clip-c_late]').waitFor();
      expect(await stageOf(p)).toBe('editing');
    } finally {
      await p.close();
      await sp.srv.close();
    }
  });
});

describe('start screen: Wat wil je maken? (e2e)', () => {
  // test-only key: never a real one; the provider is the fake below
  const KEY = `sk-ant-api03-${'startkey'.repeat(6)}`;
  let fake: FakeApi;

  beforeAll(async () => {
    fake = await startFakeApi();
  });

  afterAll(async () => {
    await fake?.close();
  });

  /** An empty project whose server has a working Claude key, answered by the fake. */
  async function withKey(name: string): Promise<{ dir: string; srv: Server }> {
    const d = tempDir('lynk-e2e-start-');
    (await ProjectStore.init(d, { name })).close();
    const keys = memoryKeyStore();
    keys.load({ claude: KEY });
    return { dir: d, srv: await startStudioServer({ dir: d, port: 0, assistant: { keys, endpoints: { claude: fake.url } } }) };
  }

  const message = (id: string, content: unknown[], stop = 'tool_use') => ({
    sse: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } },
  });

  it('Beginnen sends the text and moves to the working stage', async () => {
    const sp = await withKey('Beginnen');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(sp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      // the key has been looked at (the fake said it works) before her first message is scripted
      await expect.poll(() => fake.seen.some((x) => x.path.startsWith('/v1/models'))).toBe(true);
      // the reply: the model thinks a while, announces a plan of three steps, then keeps thinking
      fake.queue(
        { delayMs: 2_000, then: message('msg_1', [{ type: 'tool_use', id: 'toolu_1', name: 'report_progress', input: { steps: ['Beelden bekijken', 'Stiltes weghalen', 'Ondertitels maken'], current: 0 } }]) },
        { hold: true },
      );
      const before = fake.seen.length;
      const text = 'Maak hier een Reel van voor Instagram, met ondertitels en rustige muziek.';
      await p.getByRole('textbox', { name: 'Bericht aan Claude' }).fill(text);
      await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
      // the working stage at once, before the model has a plan: the reply itself is the agent at work
      await p.locator('[data-testid=working-screen]').waitFor({ timeout: 1_500 });
      expect(await stageOf(p)).toBe('working');
      expect(await p.locator('[data-testid=progress-card] li').count()).toBe(0);
      expect(await p.textContent('[data-testid=activity]')).toContain('Claude is bezig');
      // then its plan
      await expect.poll(() => p.textContent('[data-testid=progress-card]'), { timeout: 10_000 }).toContain('Stap 1 van 3');
      expect(await stageOf(p)).toBe('working');
      expect(await p.locator('[data-testid=start-screen]').count()).toBe(0);
      // her words went to the model from the server, in Dutch, the app's language
      const sent = fake.seen.slice(before).find((x) => x.path.startsWith('/v1/messages'))!;
      expect(JSON.stringify(sent.body.messages.at(-1))).toContain(text);
      expect(JSON.stringify(sent.body.system)).toContain('Dutch');
      const chat = await (await fetch(`${sp.srv.url}/api/chat`)).json() as { running: boolean; messages: { role: string; text: string }[] };
      expect(chat.running).toBe(true);
      expect(chat.messages[0]).toMatchObject({ role: 'user', text });
    } finally {
      await fetch(`${sp.srv.url}/api/chat/stop`, { method: 'POST' });
      await p.close();
      await sp.srv.close();
    }
  });

  it('without a key Beginnen opens Settings on the AI tab', async () => {
    const np = await emptyProject('Zonder sleutel');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(np.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      const composer = p.getByRole('textbox', { name: 'Bericht aan Claude' });
      await composer.fill('Maak een Reel van mijn tuin');
      await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
      const dlg = p.locator('[data-testid=settings-dialog]');
      await dlg.waitFor();
      expect(await dlg.getByRole('tab', { name: 'AI-assistent' }).getAttribute('aria-selected')).toBe('true');
      // why, in her language, above the key field
      expect(await dlg.locator('[data-testid=settings-reason]').textContent()).toBe('Claude heeft eerst je sleutel nodig. Zet hem hieronder erin, dan kun je beginnen.');
      await dlg.getByLabel('Sleutel van Anthropic', { exact: true }).and(dlg.locator('input')).waitFor();
      await p.keyboard.press('Escape');
      await dlg.waitFor({ state: 'detached' });
      // nothing was sent, and her text is still there
      expect(await composer.inputValue()).toBe('Maak een Reel van mijn tuin');
      expect(await stageOf(p)).toBe('waiting');
      const chat = await (await fetch(`${np.srv.url}/api/chat`)).json() as { messages: unknown[] };
      expect(chat.messages).toEqual([]);
      // Enter in the composer is Beginnen too
      await composer.press('Enter');
      await dlg.locator('[data-testid=settings-reason]').waitFor();
      expect(await composer.inputValue()).toBe('Maak een Reel van mijn tuin');
      await p.keyboard.press('Escape');
      await dlg.waitFor({ state: 'detached' });
      // Settings opened from the top bar starts on Algemeen, without the reason
      await p.click('[data-testid=settings-open]');
      await dlg.waitFor();
      expect(await dlg.getByRole('tab', { name: 'Algemeen' }).getAttribute('aria-selected')).toBe('true');
      expect(await dlg.locator('[data-testid=settings-reason]').count()).toBe(0);
      await p.keyboard.press('Escape');
    } finally {
      await p.close();
      await np.srv.close();
    }
  });

  it('a message that is too long says so', async () => {
    const tp = await withKey('Te lang');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(tp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      const composer = p.getByRole('textbox', { name: 'Bericht aan Claude' });
      await composer.fill('a'.repeat(20_001));
      await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
      const alert = p.locator('[data-testid=start-composer] [role=alert]');
      await alert.waitFor();
      expect(await alert.textContent()).toBe('Je bericht is te lang. Maak het korter en probeer het dan nog eens.');
      // nothing was sent, and her text is still there to shorten
      expect(await stageOf(p)).toBe('waiting');
      expect((await composer.inputValue()).length).toBe(20_001);
      const chat = await (await fetch(`${tp.srv.url}/api/chat`)).json() as { messages: unknown[] };
      expect(chat.messages).toEqual([]);
    } finally {
      await p.close();
      await tp.srv.close();
    }
  });

  it('Beginnen while the provider is overloaded or offline says so under the composer, without Settings', async () => {
    const op = await withKey('Overbelast');
    const ok = fake.fallback;
    // from the first look on: a working key is kept, and Beginnen would not ask the provider again
    fake.fallback = anthropicError(529, 'overloaded_error', 'Overloaded');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(op.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      const composer = p.getByRole('textbox', { name: 'Bericht aan Claude' });
      await composer.fill('Maak een Reel van mijn tuin');
      const alert = p.locator('[data-testid=start-composer] [role=alert]');
      for (const [reply, sentence] of [
        [anthropicError(529, 'overloaded_error', 'Overloaded'), 'Claude is even overbelast. Probeer het zo nog eens.'],
        [anthropicError(429, 'rate_limit_error', 'Number of requests has exceeded your rate limit.'), 'De aanbieder krijgt nu te veel verzoeken. Wacht even en probeer het dan opnieuw.'],
      ] as const) {
        fake.fallback = reply;
        await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
        await expect.poll(() => alert.textContent()).toBe(sentence);
        // her key is fine: Settings stays closed, nothing was sent, her words stay
        expect(await p.locator('[data-testid=settings-dialog]').count()).toBe(0);
        expect(await composer.inputValue()).toBe('Maak een Reel van mijn tuin');
        expect(await stageOf(p)).toBe('waiting');
        expect(((await (await fetch(`${op.srv.url}/api/chat`)).json()) as { messages: unknown[] }).messages).toEqual([]);
      }
      // once the provider answers again, Beginnen sends
      fake.fallback = ok;
      fake.queue(message('msg_1', [{ type: 'text', text: 'Ik begin.' }], 'end_turn'));
      await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
      await expect.poll(async () => ((await (await fetch(`${op.srv.url}/api/chat`)).json()) as { messages: { role: string; text: string }[] }).messages[0]).toMatchObject({ role: 'user', text: 'Maak een Reel van mijn tuin' });
    } finally {
      fake.fallback = ok;
      await fetch(`${op.srv.url}/api/chat/stop`, { method: 'POST' });
      await p.close();
      await op.srv.close();
    }
  });

  it('a refused key she fixes in Settings lets Beginnen send', async () => {
    const d = tempDir('lynk-e2e-start-');
    (await ProjectStore.init(d, { name: 'Tegoed op' })).close();
    // browser mode: keys.json in this test's own folder, with a key whose credit has run out
    const keys = fileKeyStore(tempDir('lynk-e2e-start-keys-'), {});
    keys.setKey('claude', KEY);
    const ok = fake.fallback;
    fake.fallback = anthropicError(402, 'billing_error', 'Your credit balance is too low.');
    const rp = { dir: d, srv: await startStudioServer({ dir: d, port: 0, assistant: { keys, endpoints: { claude: fake.url } } }) };
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(rp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      const composer = p.getByRole('textbox', { name: 'Bericht aan Claude' });
      await composer.fill('Maak een Reel van mijn tuin');
      await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
      const dlg = p.locator('[data-testid=settings-dialog]');
      await dlg.locator('[data-testid=settings-reason]', { hasText: 'Claude kan nog niet beginnen.' }).waitFor();
      await dlg.locator('[data-testid=settings-key-status]', { hasText: 'Je tegoed bij de aanbieder is op.' }).waitFor();
      // she tops up her credit and pastes the same key again: it is checked again, not taken from before
      fake.fallback = ok;
      await dlg.getByRole('button', { name: 'Wijzigen' }).click();
      const field = dlg.getByLabel('Sleutel van Anthropic', { exact: true }).and(dlg.locator('input'));
      await field.fill(KEY);
      await field.press('Enter');
      await dlg.locator('[data-testid=settings-key-status]', { hasText: 'Werkt. Bewaard op deze computer.' }).waitFor();
      await p.keyboard.press('Escape');
      await dlg.waitFor({ state: 'detached' });
      fake.queue(message('msg_1', [{ type: 'text', text: 'Ik begin.' }], 'end_turn'));
      await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
      await expect.poll(async () => ((await (await fetch(`${rp.srv.url}/api/chat`)).json()) as { messages: { role: string; text: string }[] }).messages[0]).toMatchObject({ role: 'user', text: 'Maak een Reel van mijn tuin' });
      expect(await p.locator('[data-testid=settings-dialog]').count()).toBe(0);
    } finally {
      fake.fallback = ok;
      await fetch(`${rp.srv.url}/api/chat/stop`, { method: 'POST' });
      await p.close();
      await rp.srv.close();
    }
  });

  it('her footage, blurred, fills the backdrop once she has added some', async () => {
    const bp = await emptyProject('Achtergrond');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(bp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      // no footage yet: the plain background
      await p.waitForTimeout(500);
      expect(await p.isVisible('[data-testid=backdrop] .backdrop-frame')).toBe(false);
      expect(await p.locator('[data-testid=backdrop] .backdrop-dim').count()).toBe(0);
      await p.setInputFiles('[data-testid=start-file-input]', testMedia().talk);
      await p.locator('[data-testid=start-added]', { hasText: '1 video toegevoegd' }).waitFor();
      // once the video is analysed: a frame of it, blurred, behind the screen with the dim over it
      await expect.poll(() => p.isVisible('[data-testid=backdrop] .backdrop-frame'), { timeout: 30_000 }).toBe(true);
      expect(await p.locator('[data-testid=backdrop] .backdrop-dim').count()).toBe(1);
      // drawn from her video: the copy is not empty. The blur draws it once the shown canvas has a size
      // (its resize observer, at the next rendering step), which can come after it stops being hidden.
      await expect.poll(() => p.evaluate(() => {
        const c = document.querySelector<HTMLCanvasElement>('[data-testid=backdrop] .backdrop-frame')!;
        const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
        return n;
      }), { timeout: 10_000 }).toBeGreaterThan(0);
      expect(await stageOf(p)).toBe('waiting');
    } finally {
      await p.close();
      await bp.srv.close();
    }
  });

  it('every text on the start screen holds AA contrast with a pure white frame behind it', async () => {
    const d = tempDir('lynk-e2e-start-white-');
    const white = join(d, 'wit.png');
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:size=1080x1920', '-frames:v', '1', white]);
    const store = await ProjectStore.init(d, { name: 'Wit' });
    await store.importMedia(white, { id: 'm_white' });
    store.close();
    const wp = { dir: d, srv: await startStudioServer({ dir: d, port: 0 }) };
    try {
      for (const lang of ['nl', 'en'] as const) {
        for (const [w, h] of [[1440, 900], [1280, 800]] as const) {
          const p = await (await getBrowser()).newPage({ viewport: { width: w, height: h } });
          try {
            await p.addInitScript((l) => { localStorage.setItem('lynk.lang', l); }, lang);
            await p.goto(wp.srv.url);
            await p.locator('[data-testid=start-screen]').waitFor();
            await p.evaluate(() => document.fonts.ready.then(() => undefined));
            // the white frame, blurred and dimmed, behind the whole screen
            await expect.poll(() => p.isVisible('[data-testid=backdrop] .backdrop-frame'), { timeout: 30_000 }).toBe(true);
            await p.waitForTimeout(500);
            const behind = await pixels(p);
            const i = ((h - 20) * behind.w + 20) * 3;
            expect(behind.data[i], 'the backdrop is drawn from the white frame').toBeGreaterThan(60);
            expect(await lowContrastOnPixels(p, '.app'), `${lang} ${w}x${h}`).toEqual([]);
          } finally {
            await p.close();
          }
        }
      }
    } finally {
      await wp.srv.close();
    }
  });

  it('Zelf beginnen opens the editor', async () => {
    const zp = await emptyProject('Zelf beginnen');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(zp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      await p.getByRole('button', { name: 'Zelf beginnen' }).click();
      await p.locator('[data-testid=tool-rail]').waitFor({ state: 'visible' });
      expect(await stageOf(p)).toBe('editing');
      expect(await p.locator('[data-testid=start-screen]').count()).toBe(0);
      expect(await p.isVisible('[data-testid=export-open]')).toBe(true);
    } finally {
      await p.close();
      await zp.srv.close();
    }
  });

  it('only Beginnen is lime', async () => {
    const lp = await emptyProject('Limoen');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(lp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      await p.getByRole('textbox', { name: 'Bericht aan Claude' }).fill('Een Reel');
      await p.mouse.move(1, 1);
      const lime = await p.evaluate(() => {
        const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        const probe = document.createElement('div');
        probe.style.background = accent;
        document.body.append(probe);
        const rgb = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return [...document.querySelectorAll<HTMLElement>('.app *')]
          .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).backgroundColor === rgb)
          .map((el) => el.textContent?.trim() ?? '');
      });
      expect(lime).toEqual(['Beginnen']);
    } finally {
      await p.close();
      await lp.srv.close();
    }
  });
});

describe('chat panel (e2e)', () => {
  // test-only keys: never real ones; every provider is a fake API of the test's own
  const KEYS = { claude: `sk-ant-api03-${'chatkey0'.repeat(6)}`, chatgpt: `sk-proj-${'chatkey0'.repeat(6)}` };
  const SIX = ['Beelden bekeken', 'Stiltes weggeknipt', 'Ondertitels toevoegen', 'Titel maken', 'Muziek eronder zetten', 'Laatste controle'];

  const message = (id: string, content: unknown[], stop = 'tool_use') => ({
    sse: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } },
  });
  const said = (id: string, text: string, stop = 'end_turn') => message(id, [{ type: 'text', text }], stop);
  /** An OpenAI Responses API answer, for ChatGPT. */
  const gpt = (output: unknown[]): Reply => ({
    status: 200,
    json: { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt', status: 'completed', incomplete_details: null, error: null, output, parallel_tool_calls: true, tool_choice: 'auto', tools: [] },
  });

  /**
   * A project, a fake provider and a studio server whose assistant it answers. With `clips` (the default)
   * her video and a title are on the timeline, so the editor opens; without, her video is only imported
   * and the project opens on Wat wil je maken?.
   */
  async function chatProject(name: string, o: { clips?: boolean; width?: number; height?: number; provider?: 'claude' | 'chatgpt'; key?: boolean } = {}) {
    const fake = await startFakeApi();
    const d = tempDir('lynk-e2e-chat-');
    const store = await ProjectStore.init(d, { name, width: o.width ?? 1080, height: o.height ?? 1920 });
    const talk = await store.importMedia(testMedia().talk, { id: 'm_talk' });
    if (o.clips !== false) {
      const [main, overlay] = store.project.tracks;
      const r = await store.apply([
        { op: 'clip.add', trackId: main.id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0 } },
        { op: 'clip.add', trackId: overlay.id, clip: { id: 'c_title', type: 'text', text: 'Welkom in mijn tuin', start: 0, duration: 3, style: { fontSize: 72 } } },
      ]);
      if (!r.ok) throw new Error(JSON.stringify(r.error));
    }
    store.close();
    const provider = o.provider ?? 'claude';
    const keys = memoryKeyStore();
    keys.load(o.key === false ? {} : { [provider]: KEYS[provider] }, provider);
    const srv = await startStudioServer({ dir: d, port: 0, assistant: { keys, endpoints: { claude: fake.url, chatgpt: fake.url } } });
    return {
      dir: d, srv, fake,
      async close() {
        await fetch(`${srv.url}/api/chat/stop`, { method: 'POST' }).catch(() => undefined);
        await srv.close();
        await fake.close();
      },
    };
  }

  type ChatLog = { running: boolean; messages: { role: string; text: string; stopped?: boolean; changed?: boolean; error?: string }[] };
  const chatLog = async (url: string) => (await (await fetch(`${url}/api/chat`)).json()) as ChatLog;
  const titleSize = (srv: Server) => (srv.store.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'c_title') as { style?: { fontSize?: number } } | undefined)?.style?.fontSize;

  async function openEditor(url: string, w = 1440, h = 900, lang: 'nl' | 'en' = 'nl') {
    const p = await (await getBrowser()).newPage({ viewport: { width: w, height: h } });
    await p.addInitScript((l) => { localStorage.setItem('lynk.lang', l); }, lang);
    await p.goto(url);
    await p.waitForSelector('[data-testid=viewer-canvas]');
    await p.locator('[data-testid=tool-rail]').waitFor({ state: 'visible' });
    return p;
  }

  async function openChat(p: Page) {
    if (await p.locator('.workspace [data-testid=chat-panel]').count() === 0) await p.click('[data-testid=rail-chat]');
    await p.locator('.workspace [data-testid=chat-panel]').waitFor();
  }

  async function send(p: Page, text: string, name = 'Claude') {
    const field = p.getByRole('textbox', { name: `Bericht aan ${name}` });
    await field.fill(text);
    await p.getByRole('button', { name: 'Versturen' }).click();
  }

  const box = (p: Page, sel: string) => p.locator(sel).first().boundingBox();

  it('without a key the panel offers to connect, then shows the AI app that connected and what it does', async () => {
    const config = tempDir('lynk-config-');
    const saved = process.env.LYNK_CONFIG_DIR;
    process.env.LYNK_CONFIG_DIR = config;
    const cp = await chatProject('Verbonden', { key: false });
    const p = await openEditor(cp.srv.url);
    try {
      await openChat(p);
      const panel = p.locator('.workspace [data-testid=chat-panel]');
      await panel.locator('[data-testid=chat-setup]').waitFor();
      expect(await panel.locator('[data-testid=chat-connect]').textContent()).toBe('Koppelen');
      expect(await panel.locator('[data-testid=chat-use-key]').textContent()).toBe('Of vul een API-sleutel in');
      expect(await p.textContent('[data-testid=rail-chat]')).toContain('AI');
      // the button opens the connect dialog
      await panel.locator('[data-testid=chat-connect]').click();
      await p.locator('[data-testid=connect-dialog]').waitFor();
      // the ChatGPT tab: three fields to copy, and not connected yet
      const dialog = p.locator('[data-testid=connect-dialog]');
      await dialog.locator('[data-testid=connect-tab-chatgpt]').click();
      const agent = await (await fetch(`${cp.srv.url}/api/agent-config`)).json();
      expect(await dialog.locator('[data-testid=connect-field-command]').inputValue()).toBe(agent.chatgpt.command);
      expect((await dialog.locator('[data-testid=connect-field-args]').inputValue()).split('\n')).toEqual(agent.chatgpt.args);
      expect(agent.chatgpt.args.at(-1)).toBe('mcp');
      expect(await dialog.locator('[data-testid=connect-field-env]').inputValue()).toBe('');
      expect(await dialog.locator('[data-testid=connect-status-chatgpt]').textContent()).toContain('Nog niet gekoppeld');
      // ChatGPT connects (a live pid, like `lynk mcp` writes): its tab turns to gekoppeld, Claude's does not
      writePresence(clientsDir(), { app: 'chatgpt', name: 'openai-mcp', label: 'ChatGPT', pid: process.pid, at: Date.now() });
      await dialog.locator('[data-testid=connect-status-chatgpt]', { hasText: 'ChatGPT is gekoppeld' }).waitFor();
      await dialog.locator('[data-testid=connect-tab-claude]').click();
      expect(await dialog.locator('[data-testid=connect-status-claude]').textContent()).toContain('Nog niet gekoppeld');
      await p.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      const at = Date.now();
      const entry = (id: string, status: 'start' | 'done', tool: string, label: ActivityLabel) => ({ id, at, app: 'chatgpt' as const, name: 'openai-mcp', tool, status, label });
      appendActivity(cp.srv.store.paths.activity, entry('a1', 'start', 'apply_ops', { key: 'ops', count: 3 }));
      appendActivity(cp.srv.store.paths.activity, entry('a1', 'done', 'apply_ops', { key: 'ops', count: 3 }));
      appendActivity(cp.srv.store.paths.activity, entry('a2', 'done', 'get_frame', { key: 'frame', at: 12 }));
      const connected = panel.locator('[data-testid=chat-connected]');
      await connected.waitFor();
      expect(await connected.textContent()).toContain('Verbonden met ChatGPT');
      expect(await connected.locator('[data-testid=chat-open-app]').textContent()).toContain('Open ChatGPT');
      await panel.locator('[data-testid=activity-row]').nth(1).waitFor();
      expect(await panel.locator('[data-testid=activity-row]').allTextContents()).toEqual(['3 bewerkingen toegepast', 'Bekijkt beeld op 0:12']);
      expect(await panel.locator('[data-testid=chat-connected-note]').textContent()).toBe('Typ je vraag in de ChatGPT-app.');
      expect(await panel.locator('[data-testid=chat-composer]').count()).toBe(0);
      expect(await p.textContent('[data-testid=rail-chat]')).toContain('ChatGPT');
    } finally {
      await p.close();
      await cp.close();
      if (saved === undefined) delete process.env.LYNK_CONFIG_DIR; else process.env.LYNK_CONFIG_DIR = saved;
    }
  });

  it('the working stage shows the plan inside the reply and the status Claude is bezig', async () => {
    const cp = await chatProject('Mijn tuin', { clips: false });
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(cp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      await expect.poll(() => cp.fake.seen.some((x) => x.path.startsWith('/v1/models'))).toBe(true);
      const main = cp.srv.store.project.tracks[0].id;
      cp.fake.queue(
        message('msg_1', [
          { type: 'text', text: 'Leuk! Ik maak er een Reel van ongeveer 40 seconden van. Dit ga ik doen:' },
          { type: 'tool_use', id: 'toolu_1', name: 'report_progress', input: { steps: SIX, current: 2 } },
          { type: 'tool_use', id: 'toolu_2', name: 'apply_ops', input: { ops: [{ op: 'clip.add', trackId: main, clip: { id: 'c_video', type: 'video', mediaId: 'm_talk', start: 0 } }] } },
        ]),
        { hold: true },
      );
      const text = 'Maak hier een Reel van voor Instagram, met ondertitels en rustige muziek.';
      await p.getByRole('textbox', { name: 'Bericht aan Claude' }).fill(text);
      await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
      const chat = p.locator('[data-testid=working-screen] [data-testid=chat-panel]');
      await chat.waitFor({ timeout: 5_000 });
      expect(await stageOf(p)).toBe('working');
      // the header names the provider and what it does
      expect(await chat.locator('[data-testid=chat-title]').textContent()).toBe('Claude');
      expect(await chat.locator('[data-testid=chat-subtitle]').textContent()).toBe('Bewerkt je video');
      // her message on the right, the reply under the provider's name
      expect(await chat.locator('[data-testid=chat-message-user]').textContent()).toBe(text);
      const reply = chat.locator('[data-testid=chat-reply]').last();
      await expect.poll(() => reply.textContent(), { timeout: 10_000 }).toContain('Leuk! Ik maak er een Reel');
      expect(await reply.locator('[data-testid=chat-speaker]').textContent()).toBe('Claude');
      // the plan inside the reply: bar, step, percentage and the six steps
      const card = reply.locator('[data-testid=progress-card]');
      await expect.poll(() => card.textContent(), { timeout: 10_000 }).toContain('Stap 3 van 6');
      expect(await card.textContent()).toContain('33%');
      expect(await card.locator('[role=progressbar]').getAttribute('aria-valuenow')).toBe('33');
      expect(await card.locator('li').count()).toBe(6);
      expect(await card.locator('li.is-done').count()).toBe(2);
      expect(await card.locator('li[aria-current=step]').textContent()).toContain('Ondertitels toevoegen');
      // that is the only progress card: not the round 2 one next to the video
      expect(await p.locator('[data-testid=progress-card]').count()).toBe(1);
      // the status line and the quiet way out
      expect(await p.textContent('[data-testid=activity]')).toContain('Claude is bezig');
      expect(await p.textContent('[data-testid=working-screen] [data-handover=footer]')).toContain('De editor verschijnt als Claude klaar is.');
      expect(await p.getByRole('button', { name: 'Toch zelf bewerken' }).isVisible()).toBe(true);
      // the composer waits, with the stop button
      const field = chat.getByRole('textbox', { name: 'Bericht aan Claude' });
      expect(await field.isDisabled()).toBe(true);
      expect(await chat.locator('[data-testid=chat-composer]').textContent()).toContain('Claude is bezig. Je kunt ondertussen meekijken.');
      const stop = chat.getByRole('button', { name: 'Stoppen' });
      expect(await stop.isEnabled()).toBe(true);
      expect(await chat.getByRole('button', { name: 'Versturen' }).count()).toBe(0);
      // her video beside the chat, the editor hidden
      await expect.poll(() => cp.srv.store.project.tracks[0].clips.length, { timeout: 10_000 }).toBe(1);
      await waitForStableCanvas(p);
      const video = (await box(p, '[data-testid=viewer-canvas]'))!;
      const panel = (await chat.boundingBox())!;
      expect(video.x + video.width).toBeLessThan(panel.x);
      expect(Math.abs((video.y + video.height / 2) - (panel.y + panel.height / 2))).toBeLessThan(60);
      expect(await p.isVisible('[data-testid=tool-rail]')).toBe(false);
      expect(await p.isVisible('[data-testid=timeline]')).toBe(false);
      // Toch zelf bewerken: the editor opens with the chat open, and the reply goes on
      await p.getByRole('button', { name: 'Toch zelf bewerken' }).click();
      await expect.poll(() => stageOf(p), { timeout: 5_000 }).toBe('editing');
      const editing = p.locator('.workspace [data-testid=chat-panel]');
      await editing.waitFor({ state: 'visible', timeout: 5_000 });
      expect(await editing.locator('[data-testid=chat-stop]').isVisible()).toBe(true);
      expect((await chatLog(cp.srv.url)).running).toBe(true);
      expect(await editing.locator('[data-testid=chat-reply] [data-testid=progress-card]').isVisible()).toBe(true);
      expect(await editing.locator('[data-testid=chat-reply] [data-testid=progress-card]').textContent()).toContain('Stap 3 van 6');
      expect(await p.textContent('[data-testid=activity]')).toBe('Claude is bezig');
    } finally {
      await p.close();
      await cp.close();
    }
  });

  it('the stop button ends the reply and keeps the edits', async () => {
    const cp = await chatProject('Stoppen', { clips: false });
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(cp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      await expect.poll(() => cp.fake.seen.some((x) => x.path.startsWith('/v1/models'))).toBe(true);
      const main = cp.srv.store.project.tracks[0].id;
      cp.fake.queue(
        message('msg_1', [
          { type: 'text', text: 'Ik begin met je video.' },
          { type: 'tool_use', id: 'toolu_1', name: 'report_progress', input: { steps: ['Beelden bekeken', 'Stiltes weggeknipt', 'Ondertitels toevoegen'], current: 0 } },
          { type: 'tool_use', id: 'toolu_2', name: 'apply_ops', input: { ops: [{ op: 'clip.add', trackId: main, clip: { id: 'c_video', type: 'video', mediaId: 'm_talk', start: 0 } }] } },
        ]),
        { hold: true },
      );
      await p.getByRole('textbox', { name: 'Bericht aan Claude' }).fill('Maak een Reel');
      await p.getByRole('button', { name: 'Beginnen', exact: true }).click();
      const working = p.locator('[data-testid=working-screen] [data-testid=chat-panel]');
      await working.locator('[data-testid=progress-card]').waitFor({ timeout: 10_000 });
      await expect.poll(() => cp.srv.store.project.tracks[0].clips.length, { timeout: 10_000 }).toBe(1);
      // during the handover both panels are there for a moment: only the editor's is exposed
      await p.evaluate(() => {
        const w = window as unknown as { handoverSamples: { panels: number; logs: number; fields: number }[] };
        w.handoverSamples = [];
        const exposed = (sel: string) => [...document.querySelectorAll(sel)].filter((el) => !el.closest('[aria-hidden=true], [inert]')).length;
        const tick = () => {
          const stage = document.querySelector('.app')?.getAttribute('data-stage');
          if (stage === 'handover') {
            w.handoverSamples.push({ panels: document.querySelectorAll('[data-testid=chat-panel]').length, logs: exposed('[role=log]'), fields: exposed('textarea[aria-label="Bericht aan Claude"]') });
          }
          if (stage !== 'editing') requestAnimationFrame(tick);
        };
        tick();
      });
      await working.getByRole('button', { name: 'Stoppen' }).click();
      // the reply ends as stopped and its edit stays
      await expect.poll(async () => (await chatLog(cp.srv.url)).running, { timeout: 10_000 }).toBe(false);
      const log = await chatLog(cp.srv.url);
      expect(log.messages.at(-1)).toMatchObject({ role: 'assistant', stopped: true, changed: true });
      expect(cp.srv.store.project.tracks[0].clips.map((c) => c.id)).toEqual(['c_video']);
      expect(cp.srv.store.progress).toMatchObject({ source: 'assistant', stopped: true });
      // the editor opens with the chat panel open
      await p.locator('[data-testid=tool-rail]').waitFor({ state: 'visible', timeout: 10_000 });
      await expect.poll(() => stageOf(p), { timeout: 10_000 }).toBe('editing');
      const chat = p.locator('.workspace [data-testid=chat-panel]');
      await chat.waitFor();
      expect(await p.getAttribute('[data-testid=rail-chat]', 'aria-pressed')).toBe('true');
      expect(await chat.locator('[data-testid=chat-subtitle]').textContent()).toBe('Vraag wat je wilt aanpassen');
      const samples = await p.evaluate(() => (window as unknown as { handoverSamples: { panels: number; logs: number; fields: number }[] }).handoverSamples);
      expect(samples.some((x) => x.panels === 2)).toBe(true);
      for (const x of samples) expect(x).toMatchObject({ logs: 1, fields: 1 });
      expect(await p.getByRole('log').count()).toBe(1);
      const reply = chat.locator('[data-testid=chat-reply]').last();
      expect(await reply.locator('[data-testid=chat-stopped]').textContent()).toBe('Gestopt');
      // its plan ends as stopped, not as done
      const card = reply.locator('[data-testid=progress-card]');
      expect(await card.textContent()).toContain('Claude is gestopt bij stap 1 van 3');
      expect(await card.textContent()).not.toContain('Alle 3 stappen gedaan');
      // she can write again, and undo what it did
      expect(await chat.getByRole('textbox', { name: 'Bericht aan Claude' }).isDisabled()).toBe(false);
      expect(await chat.getByRole('button', { name: 'Stoppen' }).count()).toBe(0);
      expect(await reply.getByRole('button', { name: 'Ongedaan maken' }).isEnabled()).toBe(true);
    } finally {
      await p.close();
      await cp.close();
    }
  });

  it('Ongedaan maken undoes the reply and is disabled after a studio edit', async () => {
    const cp = await chatProject('Ongedaan');
    const p = await openEditor(cp.srv.url);
    try {
      await openChat(p);
      const chat = p.locator('.workspace [data-testid=chat-panel]');
      cp.fake.queue(
        message('msg_1', [{ type: 'tool_use', id: 'toolu_1', name: 'apply_ops', input: { ops: [{ op: 'clip.update', id: 'c_title', set: { style: { fontSize: 96 } } }] } }]),
        said('msg_2', 'Gedaan. De titel is nu wat groter.'),
      );
      await send(p, 'Maak de titel iets groter');
      const first = chat.locator('[data-testid=chat-reply]').nth(0);
      const undo1 = first.getByRole('button', { name: 'Ongedaan maken' });
      await undo1.waitFor({ timeout: 10_000 });
      expect(titleSize(cp.srv)).toBe(96);
      expect(await undo1.isEnabled()).toBe(true);
      expect(await first.textContent()).toContain('Gedaan. De titel is nu wat groter.');
      // a reply without a plan: only its text, no empty progress card
      expect(await first.locator('[data-testid=progress-card]').count()).toBe(0);
      const started = Date.now();
      await undo1.click();
      await expect.poll(() => titleSize(cp.srv), { timeout: 5_000 }).toBe(72);
      expect(Date.now() - started).toBeLessThan(2_000);
      await first.locator('[data-testid=chat-undone]').waitFor();
      expect(await first.getByRole('button', { name: 'Ongedaan maken' }).count()).toBe(0);

      // a second reply, then an edit of her own in the studio
      cp.fake.queue(
        message('msg_3', [{ type: 'tool_use', id: 'toolu_2', name: 'apply_ops', input: { ops: [{ op: 'clip.update', id: 'c_title', set: { style: { fontSize: 110 } } }] } }]),
        said('msg_4', 'Gedaan.'),
      );
      await send(p, 'Nog iets groter');
      const second = chat.locator('[data-testid=chat-reply]').nth(1);
      const undo2 = second.getByRole('button', { name: 'Ongedaan maken' });
      await expect.poll(() => undo2.isEnabled().catch(() => false), { timeout: 10_000 }).toBe(true);
      expect(titleSize(cp.srv)).toBe(110);
      const r = await p.evaluate(async (track) => (await fetch('/api/ops', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'studio', ops: [{ op: 'clip.add', trackId: track, clip: { id: 'c_own', type: 'text', text: 'Van mij', start: 4, duration: 1 } }] }),
      })).ok, cp.srv.store.project.tracks[1].id);
      expect(r).toBe(true);
      await expect.poll(() => undo2.isDisabled(), { timeout: 5_000 }).toBe(true);
      expect(await second.locator('[data-testid=chat-undo-reason]').textContent()).toBe('Je hebt daarna nog iets veranderd');
      // nothing undoes her edit from the chat
      await undo2.click({ force: true });
      await p.waitForTimeout(300);
      expect(titleSize(cp.srv)).toBe(110);
      expect(cp.srv.store.project.tracks[1].clips.some((c) => c.id === 'c_own')).toBe(true);
    } finally {
      await p.close();
      await cp.close();
    }
  });

  it('the rail item is labelled ChatGPT when ChatGPT is chosen', async () => {
    const cp = await chatProject('ChatGPT', { provider: 'chatgpt' });
    const p = await openEditor(cp.srv.url);
    try {
      // the first item of the rail, with a divider under it
      const first = p.locator('[data-testid=tool-rail] > *').first();
      expect(await first.getAttribute('data-testid')).toBe('rail-chat');
      await expect.poll(() => first.textContent()).toBe('ChatGPT');
      expect(await p.evaluate(() => document.querySelector('[data-testid=rail-chat]')!.nextElementSibling?.classList.contains('rail-divider'))).toBe(true);
      expect(await p.evaluate(() => document.querySelector('[data-testid=rail-chat] + .rail-divider + *')?.getAttribute('data-testid'))).toBe('rail-media');
      expect(await first.getAttribute('aria-pressed')).toBe('false');
      await first.click();
      const chat = p.locator('.workspace [data-testid=chat-panel]');
      await chat.waitFor();
      expect(await first.getAttribute('aria-pressed')).toBe('true');
      expect(await chat.locator('[data-testid=chat-title]').textContent()).toBe('ChatGPT');
      const field = chat.getByRole('textbox', { name: 'Bericht aan ChatGPT' });
      expect(await field.getAttribute('placeholder')).toBe('Vraag ChatGPT iets…');

      // a reply in the editor: the status line names ChatGPT while it runs and once it is done
      cp.fake.queue(
        gpt([{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'apply_ops', arguments: JSON.stringify({ ops: [{ op: 'clip.update', id: 'c_title', set: { style: { fontSize: 96 } } }] }), status: 'completed' }]),
        { hold: true },
      );
      await send(p, 'Maak de titel iets groter', 'ChatGPT');
      await expect.poll(() => titleSize(cp.srv), { timeout: 10_000 }).toBe(96);
      expect(await p.textContent('[data-testid=activity]')).toBe('ChatGPT is bezig');
      expect(await chat.locator('[data-testid=chat-composer]').textContent()).toContain('ChatGPT is bezig. Je kunt ondertussen meekijken.');
      await chat.getByRole('button', { name: 'Stoppen' }).click();
      await expect.poll(() => p.textContent('[data-testid=activity]'), { timeout: 10_000 }).toMatch(/^ChatGPT was klaar om \d\d:\d\d$/);
    } finally {
      await p.close();
      await cp.close();
    }

    // on the working stage, with the chat closed: the progress card and the status line name ChatGPT too
    const wp = await chatProject('ChatGPT werkt', { provider: 'chatgpt', clips: false });
    const q = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await q.goto(wp.srv.url);
      await q.locator('[data-testid=start-screen]').waitFor();
      await expect.poll(() => wp.fake.seen.some((x) => x.path.includes('/models'))).toBe(true);
      wp.fake.queue(
        gpt([{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'report_progress', arguments: JSON.stringify({ steps: ['Beelden bekeken', 'Stiltes weggeknipt'], current: 0 }), status: 'completed' }]),
        { hold: true },
      );
      await q.getByRole('textbox', { name: 'Bericht aan ChatGPT' }).fill('Maak een Reel');
      await q.getByRole('button', { name: 'Beginnen', exact: true }).click();
      const chat = q.locator('[data-testid=working-screen] [data-testid=chat-panel]');
      await chat.locator('[data-testid=progress-card]').waitFor({ timeout: 10_000 });
      expect(await q.textContent('[data-testid=activity]')).toBe('ChatGPT is bezig');
      expect(await q.textContent('[data-testid=working-screen] [data-handover=footer]')).toContain('De editor verschijnt als ChatGPT klaar is.');
      await chat.getByRole('button', { name: 'Chat sluiten' }).click();
      const card = q.locator('[data-testid=working-screen] [data-testid=progress-card]');
      await card.waitFor();
      expect(await card.locator('.progress-title').textContent()).toBe('ChatGPT bewerkt je video');
      expect(await card.getAttribute('aria-label')).toBe('ChatGPT bewerkt je video');
      expect(await q.textContent('[data-testid=activity]')).toBe('ChatGPT is bezig');
    } finally {
      await q.close();
      await wp.close();
    }
  });

  it('closing the panel gives the video its space back', async () => {
    const cp = await chatProject('Ruimte');
    let p = await openEditor(cp.srv.url);
    try {
      // a project she has not chatted in opens with the panel closed
      expect(await p.locator('[data-testid=chat-panel]').count()).toBe(0);
      const closed = (await box(p, '[data-testid=viewer]'))!;
      await openChat(p);
      await waitForStableCanvas(p);
      const open = (await box(p, '[data-testid=viewer]'))!;
      const chat = (await box(p, '.workspace [data-testid=chat-panel]'))!;
      const rail = (await box(p, '[data-testid=tool-rail]'))!;
      // about 360 px of glass between the rail and the stage
      expect(chat.width).toBe(360);
      expect(chat.x).toBeGreaterThan(rail.x + rail.width);
      expect(open.x).toBeGreaterThanOrEqual(chat.x + chat.width);
      expect(closed.width - open.width).toBeGreaterThanOrEqual(360);
      await p.locator('.workspace [data-testid=chat-panel]').getByRole('button', { name: 'Chat sluiten' }).click();
      await p.locator('[data-testid=chat-panel]').waitFor({ state: 'detached' });
      await waitForStableCanvas(p);
      expect(await p.getAttribute('[data-testid=rail-chat]', 'aria-pressed')).toBe('false');
      expect(await box(p, '[data-testid=viewer]')).toEqual(closed);
      // remembered for this project: closed after a reload, and open after one once she opened it
      await p.close();
      p = await openEditor(cp.srv.url);
      await p.waitForTimeout(300);
      expect(await p.locator('[data-testid=chat-panel]').count()).toBe(0);
      await openChat(p);
      await p.close();
      p = await openEditor(cp.srv.url);
      await p.locator('.workspace [data-testid=chat-panel]').waitFor();
      expect(await p.getAttribute('[data-testid=rail-chat]', 'aria-pressed')).toBe('true');
      // only whether it is open is kept: no chat text, no key
      const kept = readFileSync(join(cp.dir, '.cache', 'studio.json'), 'utf8');
      expect(JSON.parse(kept)).toEqual({ chatOpen: true });
    } finally {
      await p.close();
      await cp.close();
    }
  });

  it('at 1280x800 and 1100x700 with the inspector open the chat floats and video, rail, inspector, stage tools and timeline do not clip', async () => {
    for (const [w, h, aspect, project] of [[1280, 800, 9 / 16, { width: 1080, height: 1920 }], [1280, 800, 4 / 5, { width: 1080, height: 1350 }], [1440, 900, 4 / 5, { width: 1080, height: 1350 }], [1440, 900, 9 / 16, { width: 1080, height: 1920 }], [1100, 700, 9 / 16, { width: 1080, height: 1920 }]] as const) {
      const cp = await chatProject(`Smal ${w} ${aspect}`, project);
      const p = await openEditor(cp.srv.url, w, h);
      const where = `${w}x${h} ${aspect.toFixed(2)}`;
      try {
        // a clip selected: the inspector shows its properties
        await p.click('[data-testid=clip-c_title]', { position: { x: 10, y: 10 } });
        await p.locator('[data-testid=inspector-column] .insp-name').waitFor();
        await openChat(p);
        await expectEditorFits(p, w, h, aspect);
        const b = await editorBoxes(p);
        const chat = (await box(p, '.workspace [data-testid=chat-panel]'))!;
        const c = { x: chat.x, y: chat.y, w: chat.width, h: chat.height };
        expect(inside(c, { x: 0, y: 0, w, h }), where).toBe(true);
        for (const k of ['rail', 'inspector', 'timeline', 'topbar'] as const) expect(overlaps(c, b[k]!), `${where}: chat overlaps ${k}`).toBe(false);
        // the stage's own tools stay clear of the chat, so none is hidden under it (WCAG 2.4.11)
        for (const tool of await p.locator('[data-testid=stage-tools] > *').all()) {
          const t = (await tool.boundingBox())!;
          expect(overlaps(c, { x: t.x, y: t.y, w: t.width, h: t.height }), `${where}: chat covers ${await tool.textContent()}`).toBe(false);
          expect(inside({ x: t.x, y: t.y, w: t.width, h: t.height }, { x: 0, y: 0, w, h }), `${where}: ${await tool.textContent()} off screen`).toBe(true);
        }
        const floating = await p.getAttribute('.workspace [data-testid=chat-panel]', 'data-floating');
        if (w < 1440) {
          // too narrow next to the inspector: 320 px, floating over the stage, which keeps its size
          expect(floating, where).toBe('true');
          expect(chat.width, where).toBe(320);
          expect(overlaps(c, b.viewer!), where).toBe(true);
        } else {
          // beside the stage: 360 px, or 320 for a 4:5 project
          expect(floating, where).toBe('false');
          expect(chat.width, where).toBe(aspect > 0.7 ? 320 : 360);
          expect(overlaps(c, b.viewer!), where).toBe(false);
        }
        // the panel itself does not clip: its composer is inside it
        const composer = (await box(p, '.workspace [data-testid=chat-composer]'))!;
        expect(inside({ x: composer.x, y: composer.y, w: composer.width, h: composer.height }, c), where).toBe(true);
      } finally {
        await p.close();
        await cp.close();
      }
    }
  });

  it('the inspector is level with the video within 2 px while the video is at least its minimum height, and centred on it below that', async () => {
    const cases = [[1440, 900, 9 / 16], [1280, 800, 9 / 16], [1440, 900, 16 / 9], [1280, 800, 16 / 9]] as const;
    let below = 0;
    for (const [w, h, aspect] of cases) {
      const cp = await chatProject(`Inspector ${w} ${aspect.toFixed(2)}`, aspect > 1 ? { width: 1920, height: 1080 } : {});
      const p = await openEditor(cp.srv.url, w, h);
      try {
        // a text clip selected: the inspector shows its properties, longer than any video is tall
        await p.click('[data-testid=clip-c_title]', { position: { x: 10, y: 10 } });
        await p.locator('[data-testid=inspector-column] .insp-name').waitFor();
        for (const chat of [false, true]) {
          const where = `${w}x${h} ${aspect > 1 ? '16:9' : '9:16'}, chat ${chat ? 'open' : 'closed'}`;
          if (chat) await openChat(p);
          await expectEditorFits(p, w, h, aspect);
          // the inspector settles after the video: wait one more frame pair
          await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const b = await editorBoxes(p);
          const video = b.video!;
          const insp = b.inspector!;
          const min = await p.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--inspector-min-height')));
          expect(min, 'the --inspector-min-height token').toBe(INSPECTOR_MIN_HEIGHT);
          if (video.h >= min - 2) {
            // as tall as the video: level at the top and at the bottom
            expect(Math.abs(insp.y + insp.h - (video.y + video.h)), `${where}: bottom ${JSON.stringify(insp)} vs ${JSON.stringify(video)}`).toBeLessThanOrEqual(2);
            expect(Math.abs(insp.y - video.y), `${where}: top`).toBeLessThanOrEqual(2);
          } else {
            // a short video (landscape next to the open chat): the inspector keeps its minimum, centred on the video
            below++;
            expect(insp.h, `${where}: at least the minimum ${JSON.stringify(insp)}`).toBeGreaterThanOrEqual(min - 1);
            expect(Math.abs(insp.y + insp.h / 2 - (video.y + video.h / 2)), `${where}: centred ${JSON.stringify(insp)} vs ${JSON.stringify(video)}`).toBeLessThanOrEqual(2);
          }
          // 9:16 at these sizes is never below the minimum: its inspector is as before
          if (aspect < 1) expect(video.h, `${where}: 9:16 video`).toBeGreaterThanOrEqual(min);
          // longer content scrolls inside the inspector; the page itself never scrolls
          const scroll = await p.evaluate(() => {
            const panel = document.querySelector('[data-testid=inspector-column] .panel-scroll')!;
            const doc = document.scrollingElement!;
            return { inner: panel.scrollHeight > panel.clientHeight, overflowY: getComputedStyle(panel).overflowY, page: doc.scrollHeight - doc.clientHeight, pageX: doc.scrollWidth - doc.clientWidth };
          });
          expect(scroll.inner, `${where}: inspector content longer than the panel`).toBe(true);
          expect(scroll.overflowY, where).toBe('auto');
          expect(scroll.page, `${where}: page scrolls`).toBe(0);
          expect(scroll.pageX, `${where}: page scrolls sideways`).toBe(0);
        }
      } finally {
        await p.close();
        await cp.close();
      }
    }
    // landscape next to the open chat at 1440 x 900 (a 360 px video) is the case below the minimum
    expect(below).toBeGreaterThan(0);
  });

  it('a 16:9 project at 1280 x 800: the inspector is at least its minimum height and centred on the video', async () => {
    const cp = await chatProject('Liggend 1280', { width: 1920, height: 1080 });
    const p = await openEditor(cp.srv.url, 1280, 800);
    try {
      await p.click('[data-testid=clip-c_title]', { position: { x: 10, y: 10 } });
      await p.locator('[data-testid=inspector-column] .insp-name').waitFor();
      // also with the stage narrowed to the layout's own minimum, where a 16:9 video is about 315 px high
      for (const narrow of [false, true]) {
        if (narrow) await p.evaluate(() => { document.querySelector<HTMLElement>('[data-testid=viewer]')!.style.maxWidth = '560px'; });
        await expectEditorFits(p, 1280, 800, 16 / 9);
        await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const b = await editorBoxes(p);
        const where = `1280x800 16:9${narrow ? ', 560 px stage' : ''}`;
        expect(b.inspector!.h, `${where}: ${JSON.stringify(b.inspector)}`).toBeGreaterThanOrEqual(INSPECTOR_MIN_HEIGHT - 1);
        expect(Math.abs(b.inspector!.y + b.inspector!.h / 2 - (b.video!.y + b.video!.h / 2)), `${where}: centred ${JSON.stringify(b.inspector)} vs ${JSON.stringify(b.video)}`).toBeLessThanOrEqual(2);
        if (narrow) expect(b.video!.h, `${where}: the video is shorter than the minimum`).toBeLessThan(INSPECTOR_MIN_HEIGHT);
        // the tabs and the first rows of the properties show without scrolling
        const rows = await p.evaluate(() => {
          const col = document.querySelector('[data-testid=inspector-column]')!.getBoundingClientRect();
          return [...document.querySelectorAll('[data-testid=inspector-column] .row')].filter((r) => r.getBoundingClientRect().bottom <= col.bottom).length;
        });
        expect(rows, where).toBeGreaterThanOrEqual(3);
      }
    } finally {
      await p.close();
      await cp.close();
    }
  });

  it('an external agent shows the progress card next to the video, not the chat', async () => {
    const cp = await chatProject('Extern', { clips: false });
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(cp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      await lynk('progress', cp.dir, '--steps', STEPS, '--current', '0');
      const card = p.locator('[data-testid=working-screen] [data-testid=progress-card]');
      await card.waitFor();
      expect(await stageOf(p)).toBe('working');
      expect(await card.textContent()).toContain('De AI bewerkt je video');
      expect((await card.boundingBox())!.width).toBe(380);
      expect(await p.locator('[data-testid=chat-panel]').count()).toBe(0);
      expect(await p.textContent('[data-testid=working-screen] [data-handover=footer]')).toContain('Je kunt dit venster gewoon open laten staan.');
      // and the editor it hands over to keeps the chat closed
      await lynk('progress', cp.dir, '--current', '2', '--done');
      await expect.poll(() => stageOf(p), { timeout: 10_000 }).toBe('editing');
      expect(await p.locator('[data-testid=chat-panel]').count()).toBe(0);
      expect(await p.getAttribute('[data-testid=rail-chat]', 'aria-pressed')).toBe('false');
    } finally {
      await p.close();
      await cp.close();
    }
  });

  it('the send button is white and Exporteren is the only lime button in the editor', async () => {
    const cp = await chatProject('Wit');
    const p = await openEditor(cp.srv.url);
    try {
      await openChat(p);
      const chat = p.locator('.workspace [data-testid=chat-panel]');
      // a finished reply with a plan and the suggestions under it
      cp.fake.queue(
        message('msg_1', [{ type: 'tool_use', id: 'toolu_1', name: 'report_progress', input: { steps: ['Titel maken'], current: 0 } }]),
        message('msg_2', [{ type: 'tool_use', id: 'toolu_2', name: 'apply_ops', input: { ops: [{ op: 'clip.update', id: 'c_title', set: { style: { fontSize: 90 } } }] } }]),
        said('msg_3', 'Klaar.'),
      );
      await send(p, 'Maak de titel groter');
      await chat.getByRole('button', { name: 'Ongedaan maken' }).waitFor({ timeout: 10_000 });
      // the chips fill the composer and send nothing
      const chips = chat.locator('[data-testid=chat-chips] button');
      expect(await chips.allTextContents()).toEqual(['Maak een kortere versie', 'Andere muziek', 'Ondertitels groter']);
      const before = (await chatLog(cp.srv.url)).messages.length;
      await chips.nth(1).click();
      const field = chat.getByRole('textbox', { name: 'Bericht aan Claude' });
      expect(await field.inputValue()).toBe('Andere muziek');
      await p.waitForTimeout(300);
      expect((await chatLog(cp.srv.url)).messages.length).toBe(before);
      await p.mouse.move(1, 1);
      const colours = await p.evaluate(() => {
        const css = (v: string) => {
          const probe = document.createElement('div');
          probe.style.background = getComputedStyle(document.documentElement).getPropertyValue(v).trim();
          document.body.append(probe);
          const rgb = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return rgb;
        };
        const lime = css('--accent');
        const send = document.querySelector('[data-testid=chat-panel] [data-testid=chat-send]')!;
        return {
          lime: [...document.querySelectorAll<HTMLElement>('.app button')]
            .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).backgroundColor === lime)
            .map((el) => el.textContent?.trim() ?? ''),
          send: getComputedStyle(send).backgroundColor,
          white: css('--text'),
          sendDisabled: (send as HTMLButtonElement).disabled,
        };
      });
      expect(colours.lime).toEqual(['Exporteren']);
      expect(colours.send).toBe(colours.white);
      expect(colours.sendDisabled).toBe(false);
    } finally {
      await p.close();
      await cp.close();
    }
  });

  it('after 30 tool rounds the reply ends with the limit text and its edits stay', async () => {
    const cp = await chatProject('Grens');
    const p = await openEditor(cp.srv.url);
    try {
      await openChat(p);
      // a model that keeps asking for tools
      let round = 0;
      const ask = () => message(`msg_r${++round}`, [{ type: 'tool_use', id: `toolu_r${round}`, name: 'apply_ops', input: { ops: [{ op: 'clip.update', id: 'c_title', set: { style: { fontSize: 72 + round } } }] } }]);
      cp.fake.queue(...Array.from({ length: 40 }, ask));
      await send(p, 'Blijf de titel groter maken');
      const error = p.locator('.workspace [data-testid=chat-reply] [data-testid=chat-error]');
      await error.waitFor({ timeout: 60_000 });
      expect(await error.textContent()).toContain('Claude heeft de grens van één antwoord bereikt. Vraag Claude om verder te gaan.');
      // 30 rounds ran; the limit stops the reply before a 31st request is sent
      expect(cp.fake.seen.filter((x) => x.path.startsWith('/v1/messages')).length).toBe(30);
      expect(titleSize(cp.srv)).toBe(72 + 30);
      expect((await chatLog(cp.srv.url)).messages.at(-1)).toMatchObject({ role: 'assistant', error: 'limit', changed: true });
      expect(await p.locator('.workspace [data-testid=chat-reply]').getByRole('button', { name: 'Ongedaan maken' }).isEnabled()).toBe(true);
    } finally {
      await p.close();
      await cp.close();
    }
  }, 120_000);

  it('each error shows its Dutch text', async () => {
    const cases: [string, Reply, string][] = [
      ['invalid', anthropicError(401, 'authentication_error', 'invalid x-api-key sk-ant-raw'), 'Je sleutel werkt niet. Kijk in Instellingen of je hem helemaal hebt gekopieerd, of maak een nieuwe.'],
      ['no-credit', anthropicError(402, 'billing_error', 'Your credit balance is too low to access the Anthropic API.'), 'Je tegoed bij de aanbieder is op. Vul het aan op hun site en probeer het dan opnieuw.'],
      ['rate-limited', anthropicError(429, 'rate_limit_error', 'Number of requests has exceeded your rate limit.'), 'De aanbieder krijgt nu te veel verzoeken. Wacht even en probeer het dan opnieuw.'],
      ['overloaded', anthropicError(500, 'api_error', 'Internal server error'), 'Claude is even overbelast. Probeer het zo nog eens.'],
      ['offline', anthropicError(408, 'timeout_error', 'Request timed out'), 'Geen verbinding met de aanbieder. Kijk of je internet werkt en probeer het opnieuw.'],
      ['blocked', anthropicError(403, 'permission_error', 'Request not allowed'), 'De aanbieder weigert dit verzoek, bijvoorbeeld door een VPN of een land waar de dienst niet beschikbaar is. Je sleutel is bewaard.'],
      ['limit', said('msg_limit', 'Ik was bezig met', 'max_tokens'), 'Claude heeft de grens van één antwoord bereikt. Vraag Claude om verder te gaan.'],
      ['refusal', said('msg_refusal', '', 'refusal'), 'Claude wil hier niet aan meewerken. Probeer het anders te vragen.'],
      ['failed', anthropicError(400, 'invalid_request_error', 'model: claude-x not found'), 'Claude kon dit verzoek niet aannemen. Probeer het nog eens.'],
    ];
    const cp = await chatProject('Fouten');
    const p = await openEditor(cp.srv.url);
    try {
      await openChat(p);
      const chat = p.locator('.workspace [data-testid=chat-panel]');
      for (const [i, [code, reply, text]] of cases.entries()) {
        cp.fake.queue(reply);
        await send(p, `Vraag ${i + 1}`);
        const error = chat.locator('[data-testid=chat-reply]').nth(i).locator('[data-testid=chat-error]');
        await error.waitFor({ timeout: 10_000 });
        expect(await error.textContent(), code).toContain(text);
        expect((await chatLog(cp.srv.url)).messages.at(-1)?.error, code).toBe(code);
        // the composer can be used again, without suggestions under an error
        await expect.poll(() => chat.getByRole('textbox', { name: 'Bericht aan Claude' }).isDisabled()).toBe(false);
        expect(await chat.locator('[data-testid=chat-chips]').count(), code).toBe(0);
      }
      // never the provider's own words
      const all = await chat.textContent();
      for (const raw of ['invalid x-api-key', 'credit balance', 'rate limit', 'Internal server error', 'timed out', 'not found', 'sk-ant']) expect(all).not.toContain(raw);
      // a wrong key links to Settings
      expect(await chat.locator('[data-testid=chat-reply]').nth(0).getByRole('button', { name: 'Naar Instellingen' }).count()).toBe(1);
      // only the failed one has Details, closed until she opens them
      expect(await chat.getByTestId('chat-details-toggle').count()).toBe(1);
      expect(await chat.getByTestId('chat-details').count()).toBe(0);
      await chat.getByTestId('chat-details-toggle').click();
      expect(await chat.getByTestId('chat-details').textContent()).toContain('400 invalid_request_error: ');
      expect(await chat.getByTestId('chat-details').textContent()).toContain('model: claude-x not found');
    } finally {
      await p.close();
      await cp.close();
    }
    // no key at all: the panel offers to connect an AI app, and "Of vul een API-sleutel in" opens Settings on the AI tab with the reason
    const np = await chatProject('Geen sleutel', { key: false });
    const q = await openEditor(np.srv.url);
    try {
      await openChat(q);
      await q.locator('.workspace [data-testid=chat-setup]').waitFor();
      expect(await q.locator('.workspace [data-testid=chat-composer]').count()).toBe(0);
      await q.locator('.workspace [data-testid=chat-use-key]').click();
      const dlg = q.locator('[data-testid=settings-dialog]');
      await dlg.waitFor();
      expect(await dlg.getByRole('tab', { name: 'AI-assistent' }).getAttribute('aria-selected')).toBe('true');
      expect(await dlg.locator('[data-testid=settings-reason]').textContent()).toBe('Claude heeft eerst je sleutel nodig. Zet hem hieronder erin, dan kun je beginnen.');
      expect(np.fake.seen.filter((x) => x.path.startsWith('/v1/messages'))).toEqual([]);
    } finally {
      await q.close();
      await np.close();
    }
  });

});

describe('connect dialog (e2e)', () => {
  it('copies the MCP config and notices when Claude connects', async () => {
    const cp = await emptyProject('Koppelen');
    const p = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await p.goto(cp.srv.url);
      await p.locator('[data-testid=start-screen]').waitFor();
      const dlg = p.locator('[data-testid=connect-dialog]');
      // from the start screen it is in Settings, AI-assistent: Andere AI-app koppelen
      const openConnect = async () => {
        await p.click('[data-testid=settings-open]');
        const settings = p.locator('[data-testid=settings-dialog]');
        await settings.getByRole('tab', { name: 'AI-assistent' }).click();
        await settings.getByRole('button', { name: 'Koppelen' }).click();
        await dlg.waitFor();
      };
      // Escape closes it and focus goes back to the button that opened Settings
      await openConnect();
      await p.keyboard.press('Escape');
      await dlg.waitFor({ state: 'detached' });
      expect(await p.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('settings-open');
      await openConnect();
      expect(await dlg.locator('h2').textContent()).toBe('AI-app koppelen');
      expect(await dlg.locator('[role=tab]').allTextContents()).toEqual(['Claude', 'ChatGPT']);
      expect(await dlg.locator('[role=tabpanel]:not([hidden]) ol > li').count()).toBe(3);
      expect(await p.textContent('[data-testid=connect-status-claude]')).toContain('Nog niet gekoppeld');
      await dlg.getByRole('button', { name: 'Koppeling kopiëren' }).click();
      await dlg.getByRole('button', { name: 'Gekopieerd' }).waitFor();
      const copied = JSON.parse(await p.inputValue('[data-testid=connect-config]'));
      expect(copied).toEqual((await (await fetch(`${cp.srv.url}/api/agent-config`)).json()).config);
      // Claude edits over MCP from its own process, as it does for real: the status changes by itself while
      // it is connected, and the dialog stays open while Claude starts
      const claude = new Client({ name: 'claude-ai', version: '0' });
      await claude.connect(new StdioClientTransport({ command: process.execPath, args: [LYNK, 'mcp', cp.dir], stderr: 'pipe', env: { ...process.env } as Record<string, string> }));
      try {
        const r = await claude.callTool({ name: 'apply_ops', arguments: { ops: [{ op: 'project.update', name: 'Koppelen door Claude' }] } });
        expect(r.isError).toBeFalsy();
        await p.locator('[data-testid=connect-status-claude]', { hasText: 'Claude is gekoppeld.' }).waitFor();
        // ChatGPT's tab is its own: not connected, and its three fields hold the same launch as the Claude config
        await dlg.locator('[data-testid=connect-tab-chatgpt]').click();
        expect(await p.textContent('[data-testid=connect-status-chatgpt]')).toContain('Nog niet gekoppeld');
        await dlg.locator('[data-testid=connect-tab-claude]').click();
      } finally {
        await claude.close();
      }
      expect(await dlg.getByRole('button', { name: 'Gekopieerd' }).count() + await dlg.getByRole('button', { name: 'Koppeling kopiëren' }).count()).toBe(1);
      await dlg.getByRole('button', { name: 'Klaar' }).click();
      await dlg.waitFor({ state: 'detached' });
    } finally {
      await p.close();
      await cp.srv.close();
    }
  });
});

describe('settings: Algemeen and AI-assistent (e2e)', () => {
  // test-only key: never a real one; the provider is the fake below
  const KEY = `sk-ant-api03-${'testkey'.repeat(6)}3f9a`;
  /** The hint as R3-01 draws it: the key's start, dots, its last four (from the backend's `sk-ant-…3f9a`). */
  const HINT = 'sk-ant-••••••••••3f9a';
  let fake: FakeApi;
  let keysDir: string;
  let sp: { dir: string; srv: Server };
  let ps: Page;
  const pageErrors: string[] = [];

  beforeAll(async () => {
    fake = await startFakeApi();
    keysDir = tempDir('lynk-e2e-keys-');
    const d = tempDir('lynk-e2e-settings-');
    (await ProjectStore.init(d, { name: 'Instellingen' })).close();
    // browser mode: keys.json in a folder of this test's own, the environment's keys ignored
    sp = { dir: d, srv: await startStudioServer({ dir: d, port: 0, assistant: { keys: fileKeyStore(keysDir, {}), endpoints: { claude: fake.url, chatgpt: fake.url } } }) };
    ps = await (await getBrowser()).newPage({ viewport: { width: 1440, height: 900 } });
    ps.on('pageerror', (e) => pageErrors.push(e.message));
    await ps.goto(sp.srv.url);
    await ps.locator('[data-testid=start-screen]').waitFor();
  });

  afterAll(async () => {
    await ps?.close();
    await sp?.srv.close();
    await fake?.close();
  });

  async function openSettings(tab?: 'AI-assistent') {
    await ps.click('[data-testid=settings-open]');
    const dlg = ps.locator('[data-testid=settings-dialog]');
    await dlg.waitFor();
    if (tab) await dlg.getByRole('tab', { name: tab }).click();
    return dlg;
  }
  async function closeSettings() {
    await ps.keyboard.press('Escape');
    await ps.locator('[data-testid=settings-dialog]').waitFor({ state: 'detached' });
  }
  const focusedName = () => ps.evaluate(() => document.activeElement?.textContent ?? null);
  /** The key field, by its label (the hint shown in its place has the same label). */
  const keyField = (dlg: ReturnType<Page['locator']>, label: string) => dlg.getByLabel(label, { exact: true }).and(dlg.locator('input'));

  it('settings has Algemeen and AI-assistent tabs with arrow-key navigation', async () => {
    const dlg = await openSettings();
    expect(await dlg.getByRole('tablist').getByRole('tab').allTextContents()).toEqual(['Algemeen', 'AI-assistent']);
    const general = dlg.getByRole('tab', { name: 'Algemeen' });
    const ai = dlg.getByRole('tab', { name: 'AI-assistent' });
    // Algemeen first: the tab is chosen and the only one in the Tab order (roving tabindex)
    expect(await general.getAttribute('aria-selected')).toBe('true');
    expect(await ai.getAttribute('aria-selected')).toBe('false');
    expect(await general.getAttribute('tabindex')).toBe('0');
    expect(await ai.getAttribute('tabindex')).toBe('-1');
    // each tab controls its panel, which is labelled by the tab
    for (const tab of [general, ai]) {
      const panel = ps.locator(`[id="${await tab.getAttribute('aria-controls')}"]`);
      expect(await panel.getAttribute('role')).toBe('tabpanel');
      expect(await panel.getAttribute('aria-labelledby')).toBe(await tab.getAttribute('id'));
    }
    const panelOf = async (tab: typeof general) => ps.locator(`[id="${await tab.getAttribute('aria-controls')}"]`);
    expect(await (await panelOf(general)).isVisible()).toBe(true);
    expect(await (await panelOf(ai)).isVisible()).toBe(false);
    // Algemeen: taal, Rustige beweging, veilige zones (automatisch bijwerken only in the app)
    expect(await dlg.getByRole('radiogroup', { name: 'Taal' }).isVisible()).toBe(true);
    expect(await dlg.getByRole('radiogroup', { name: 'Rustige beweging' }).isVisible()).toBe(true);
    expect(await dlg.getByRole('switch', { name: 'Veilige zones tonen' }).isVisible()).toBe(true);

    // arrows move the choice and the focus, wrapping; Home and End go to the first and last
    await general.focus();
    await ps.keyboard.press('ArrowRight');
    expect(await ai.getAttribute('aria-selected')).toBe('true');
    expect(await focusedName()).toBe('AI-assistent');
    expect(await (await panelOf(ai)).isVisible()).toBe(true);
    expect(await (await panelOf(general)).isVisible()).toBe(false);
    expect(await dlg.getByRole('radiogroup', { name: 'Aanbieder' }).isVisible()).toBe(true);
    await ps.keyboard.press('ArrowRight');
    expect(await general.getAttribute('aria-selected')).toBe('true');
    expect(await focusedName()).toBe('Algemeen');
    await ps.keyboard.press('ArrowLeft');
    expect(await ai.getAttribute('aria-selected')).toBe('true');
    await ps.keyboard.press('Home');
    expect(await general.getAttribute('aria-selected')).toBe('true');
    expect(await focusedName()).toBe('Algemeen');
    await ps.keyboard.press('End');
    expect(await ai.getAttribute('aria-selected')).toBe('true');
    expect(await ai.getAttribute('tabindex')).toBe('0');
    expect(await general.getAttribute('tabindex')).toBe('-1');
    // Tab leaves the tab list for the chosen panel, not for the other tab
    await ps.keyboard.press('Tab');
    expect(await ps.evaluate((id) => !!document.activeElement?.closest(`[id="${id}"]`), await ai.getAttribute('aria-controls'))).toBe(true);
    await closeSettings();
  });

  it('saving a key shows Werkt and the masked hint, never the key', async () => {
    const dlg = await openSettings('AI-assistent');
    const claude = dlg.getByRole('radio', { name: /Claude/ });
    const chatgpt = dlg.getByRole('radio', { name: /ChatGPT/ });
    await claude.waitFor();
    expect(await claude.getAttribute('aria-checked')).toBe('true');
    expect(await claude.textContent()).toContain('Van Anthropic');
    expect(await chatgpt.textContent()).toContain('Van OpenAI');
    expect(await dlg.textContent()).toContain('Je betaalt per gebruik bij de aanbieder, niet via Lynk Motion.');

    // no key yet: a field to paste one into
    const field = keyField(dlg, 'Sleutel van Anthropic');
    await field.waitFor();
    // nothing a password manager takes for a login: no form, no password field, the key hidden by CSS
    expect(await dlg.locator('form').count()).toBe(0);
    expect(await ps.locator('input[type=password]').count()).toBe(0);
    expect(await field.getAttribute('type')).toBe('text');
    expect(await field.getAttribute('autocomplete')).toBe('off');
    expect(await field.evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-text-security'))).toBe('disc');
    await field.fill(KEY);
    // Enter saves, as Bewaren does
    await field.press('Enter');
    await dlg.locator('[data-testid=settings-key-status]', { hasText: 'Werkt. Bewaard op deze computer.' }).waitFor();
    expect(await dlg.locator('[data-testid=settings-key-hint]').textContent()).toBe(HINT);
    // the typed key is gone from the page: not in the DOM, a field, storage or the address
    expect(await ps.content()).not.toContain(KEY);
    expect(await ps.evaluate(() => [...document.querySelectorAll('input')].map((i) => i.value).join('\n'))).not.toContain(KEY);
    expect(await ps.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain(KEY);
    expect(ps.url()).not.toContain(KEY);
    // it went to the provider once, from the server, and is kept in keys.json
    expect(fake.seen.filter((s) => headerText(s).includes(KEY)).length).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(keysDir, 'keys.json'), 'utf8')).claude).toBe(KEY);

    // Wijzigen clears the field for a new key; saving it empty removes nothing
    await dlg.getByRole('button', { name: 'Wijzigen' }).click();
    expect(await field.inputValue()).toBe('');
    expect(await dlg.getByRole('button', { name: 'Bewaren' }).isDisabled()).toBe(true);
    await dlg.getByRole('button', { name: 'Annuleren' }).click();
    expect(await dlg.locator('[data-testid=settings-key-hint]').textContent()).toBe(HINT);
    expect(JSON.parse(readFileSync(join(keysDir, 'keys.json'), 'utf8')).claude).toBe(KEY);
    await closeSettings();

    // opened again: the hint and the status come from the server
    const again = await openSettings('AI-assistent');
    await again.locator('[data-testid=settings-key-status]', { hasText: 'Werkt. Bewaard op deze computer.' }).waitFor();
    expect(await again.locator('[data-testid=settings-key-hint]').textContent()).toBe(HINT);

    // ChatGPT: chosen for every project, with its own (empty) key field
    await again.getByRole('radio', { name: /ChatGPT/ }).click();
    await keyField(again, 'Sleutel van OpenAI').waitFor();
    await expect.poll(() => JSON.parse(readFileSync(join(keysDir, 'keys.json'), 'utf8')).provider).toBe('chatgpt');
    expect(await again.getByRole('radio', { name: /ChatGPT/ }).getAttribute('aria-checked')).toBe('true');
    // arrows choose in the provider group too
    await ps.keyboard.press('ArrowLeft');
    await again.locator('[data-testid=settings-key-hint]').waitFor();
    await expect.poll(() => JSON.parse(readFileSync(join(keysDir, 'keys.json'), 'utf8')).provider).toBe('claude');
    expect(pageErrors).toEqual([]);
    await closeSettings();
  });

  it('shows its own sentence for a refused key, never the server\'s English message', async () => {
    const dlg = await openSettings('AI-assistent');
    await dlg.locator('[data-testid=settings-key-hint]').waitFor();
    await dlg.getByRole('button', { name: 'Wijzigen' }).click();
    // the real server refuses a key with spaces: BAD_KEY, with an English message next to the code
    await keyField(dlg, 'Sleutel van Anthropic').fill('sk-ant met spaties');
    await dlg.getByRole('button', { name: 'Bewaren' }).click();
    const error = dlg.locator('[data-testid=settings-key-error]');
    await error.waitFor();
    expect(await error.textContent()).toBe('Dit is geen API-sleutel. Plak de sleutel zoals de aanbieder hem geeft.');
    expect(await dlg.textContent()).not.toContain('That is not an API key');
    // a code the studio does not know, with an English message: its own general sentence
    await ps.route('**/api/assistant/key', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'SOMETHING_NEW', message: 'Internal failure in English' } }) }));
    try {
      await keyField(dlg, 'Sleutel van Anthropic').fill(`sk-ant-${'nieuw'.repeat(6)}`);
      await dlg.getByRole('button', { name: 'Bewaren' }).click();
      await error.filter({ hasText: 'Dat lukte niet. Probeer het nog eens.' }).waitFor();
      expect(await dlg.textContent()).not.toContain('Internal failure');
    } finally {
      await ps.unroute('**/api/assistant/key');
    }
    // nothing was replaced
    expect(JSON.parse(readFileSync(join(keysDir, 'keys.json'), 'utf8')).claude).toBe(KEY);
    await closeSettings();
  });

  it('a failed first load offers a retry, never "checking" next to the error', async () => {
    // the server's answer to the first look is lost: a code the studio does not know, in English
    // (the look asks for a fresh check: `/api/assistant?fresh=1`)
    const look = (u: URL) => u.pathname === '/api/assistant';
    await ps.route(look, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'SOMETHING_NEW', message: 'Internal failure in English' } }) }));
    const dlg = await openSettings('AI-assistent').catch(async (e) => { await ps.unroute(look); throw e; });
    try {
      const error = dlg.locator('[data-testid=settings-key-error]');
      await error.filter({ hasText: 'Dat lukte niet. Probeer het nog eens.' }).waitFor();
      // the two never show together: no "Sleutel controleren…" next to the error
      expect(await dlg.locator('[data-testid=settings-key-status]').count()).toBe(0);
      expect(await dlg.textContent()).not.toContain('Sleutel controleren');
      expect(await dlg.textContent()).not.toContain('Internal failure');
    } finally {
      await ps.unroute(look);
    }
    // a way forward: Opnieuw proberen asks again, and the saved key's hint and status come back
    await dlg.getByRole('button', { name: 'Opnieuw proberen' }).click();
    await dlg.locator('[data-testid=settings-key-status]', { hasText: 'Werkt. Bewaard op deze computer.' }).waitFor();
    expect(await dlg.locator('[data-testid=settings-key-hint]').textContent()).toBe(HINT);
    expect(await dlg.locator('[data-testid=settings-key-error]').count()).toBe(0);
    await closeSettings();
  });

  it('Waar vind ik mijn sleutel? opens the provider\'s key page in a new tab', async () => {
    const dlg = await openSettings('AI-assistent');
    const link = dlg.getByRole('link', { name: 'Waar vind ik mijn sleutel?' });
    expect(await link.getAttribute('href')).toBe('https://console.anthropic.com/settings/keys');
    expect(await link.getAttribute('target')).toBe('_blank');
    expect(await link.getAttribute('rel')).toBe('noopener');
    // it flows on after the cost sentence, as on R3-01: it starts on that sentence's last line
    expect(await link.evaluate((a) => {
      const range = document.createRange();
      range.selectNodeContents(a.parentElement!.firstChild!);
      const lines = range.getClientRects();
      return Math.abs(a.getClientRects()[0].top - lines[lines.length - 1].top) < 4;
    })).toBe(true);
    await dlg.getByRole('radio', { name: /ChatGPT/ }).click();
    await expect.poll(() => link.getAttribute('href')).toBe('https://platform.openai.com/api-keys');
    await dlg.getByRole('radio', { name: /Claude/ }).click();
    await expect.poll(() => link.getAttribute('href')).toBe('https://console.anthropic.com/settings/keys');
    await closeSettings();
  });

  it('Andere AI-app koppelen opens the connect dialog', async () => {
    const dlg = await openSettings('AI-assistent');
    const row = dlg.locator('[data-testid=settings-connect-row]');
    expect(await row.textContent()).toContain('Andere AI-app koppelen');
    expect(await row.textContent()).toContain('Voor gevorderden.');
    await row.getByRole('button', { name: 'Koppelen' }).click();
    const connect = ps.locator('[data-testid=connect-dialog]');
    await connect.waitFor();
    await dlg.waitFor({ state: 'detached' });
    expect(await connect.locator('h2').textContent()).toBe('AI-app koppelen');
    await expect.poll(() => ps.inputValue('[data-testid=connect-config]')).not.toBe('');
    await ps.keyboard.press('Escape');
    await connect.waitFor({ state: 'detached' });
    expect(await ps.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('settings-open');
  });

  it('Sleutel verwijderen takes her key off this computer: no key, and a field for a new one', async () => {
    // her key, saved (as the tests above leave it)
    const post = (path: string, body: unknown) => fetch(`${sp.srv.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post('/api/assistant/provider', { provider: 'claude' })).status).toBe(200);
    expect((await post('/api/assistant/key', { provider: 'claude', key: KEY })).status).toBe(200);
    const dlg = await openSettings('AI-assistent');
    await dlg.locator('[data-testid=settings-key-hint]', { hasText: HINT }).waitFor();
    // a quiet action next to the hint
    const remove = dlg.getByRole('button', { name: 'Sleutel verwijderen' });
    expect(await remove.isVisible()).toBe(true);
    expect(await remove.getAttribute('class')).toContain('ghost');
    await remove.click();
    const field = keyField(dlg, 'Sleutel van Anthropic');
    await field.waitFor();
    expect(await field.inputValue()).toBe('');
    expect(await dlg.locator('[data-testid=settings-key-hint]').count()).toBe(0);
    expect(await dlg.getByRole('button', { name: 'Sleutel verwijderen' }).count()).toBe(0);
    // gone from keys.json; the backend says there is no key
    expect(JSON.parse(readFileSync(join(keysDir, 'keys.json'), 'utf8')).claude).toBeUndefined();
    expect(readFileSync(join(keysDir, 'keys.json'), 'utf8')).not.toContain(KEY);
    expect((await (await fetch(`${sp.srv.url}/api/assistant`)).json()).status).toBe('missing');
    // still gone when Settings opens again
    await closeSettings();
    const again = await openSettings('AI-assistent');
    await keyField(again, 'Sleutel van Anthropic').waitFor();
    expect(await again.locator('[data-testid=settings-key-hint]').count()).toBe(0);
    expect(pageErrors).toEqual([]);
    await closeSettings();
  });
});

describe('playback with 200 cuts (e2e)', () => {
  let cs: Server;
  let pc: Page;
  const pcErrors: string[] = [];

  beforeAll(async () => {
    const { dir: d } = await cutsProject(200);
    cs = await startStudioServer({ dir: d, port: 0 });
    pc = await (await getBrowser()).newPage({ viewport: { width: 1600, height: 1000 } });
    pc.on('pageerror', (e) => pcErrors.push(e.message));
    // Keep every media element the page makes, so the test can count them (the preview never puts them in the DOM).
    await pc.addInitScript(() => {
      const made: HTMLMediaElement[] = [];
      (window as unknown as { __media: HTMLMediaElement[] }).__media = made;
      const create = Document.prototype.createElement as (this: Document, tag: string, opts?: ElementCreationOptions) => HTMLElement;
      Document.prototype.createElement = function (this: Document, tag: string, opts?: ElementCreationOptions) {
        const el = create.call(this, tag, opts);
        if (el instanceof HTMLMediaElement) made.push(el);
        return el;
      } as typeof Document.prototype.createElement;
    });
    // Count renders of timeline clips through React's devtools hook: a clip rendered when its element got new props.
    await pc.addInitScript(() => {
      type Fiber = { tag: number; memoizedProps: Record<string, unknown> | null; child: Fiber | null; sibling: Fiber | null };
      const w = window as unknown as { __clipRenders: { counting: boolean; n: number } };
      w.__clipRenders = { counting: false, n: 0 };
      const seen = new WeakSet<object>();
      const HOST_COMPONENT = 5;
      (window as unknown as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true, renderers: new Map(), inject: () => 1, checkDCE: () => undefined,
        onScheduleFiberRoot: () => undefined, onCommitFiberUnmount: () => undefined, onPostCommitFiberRoot: () => undefined,
        onCommitFiberRoot: (_id: number, root: { current: Fiber }) => {
          const stack: Fiber[] = [root.current];
          while (stack.length) {
            const f = stack.pop()!;
            const props = f.memoizedProps;
            if (f.tag === HOST_COMPONENT && props && typeof props === 'object' && 'data-clip-id' in props && !seen.has(props)) {
              seen.add(props);
              if (w.__clipRenders.counting) w.__clipRenders.n++;
            }
            if (f.sibling) stack.push(f.sibling);
            if (f.child) stack.push(f.child);
          }
        },
      };
    });
    // ?lynk-test exposes the store and the playhead to the page's scripts (window.__lynk).
    await pc.goto(`${cs.url}/?lynk-test`);
    await pc.waitForSelector('[data-testid=clip-c_long]', { state: 'attached' });
    await waitForStableCanvas(pc);
  });

  afterAll(async () => {
    await pc?.close();
    await cs?.close();
  });

  /** Playhead to `t` by clicking the ruler (the timeline scrolls there first). */
  async function seekTo(t: number) {
    await pc.evaluate((x) => {
      const scroll = document.querySelector('.tl-scroll')!;
      const zoom = Number((document.querySelector('input.zoom') as HTMLInputElement).value);
      scroll.scrollLeft = Math.max(0, x * zoom - 200);
    }, t);
    const ruler = (await pc.locator('[data-testid=ruler]').boundingBox())!;
    const zoom = await pc.evaluate(() => Number((document.querySelector('input.zoom') as HTMLInputElement).value));
    await pc.mouse.click(ruler.x + zoom * t + 1, ruler.y + ruler.height / 2);
    await pc.waitForTimeout(300);
  }

  async function play(ms: number) {
    await pc.click('[data-testid=play]');
    await pc.waitForTimeout(ms);
    await pc.click('[data-testid=play]');
    await pc.waitForTimeout(300);
  }

  it('200 cuts of one source use at most 2 video elements per source', async () => {
    expect((await state0()).tracks[0].clips.length).toBe(201);
    // While playing, at most one element of a source plays at a time: no doubled sound at a cut.
    const playingAtOnce = pc.evaluate(() => new Promise<number>((resolve) => {
      let most = 0;
      const end = performance.now() + 2500;
      const tick = () => {
        const media = (window as unknown as { __media: HTMLMediaElement[] }).__media;
        most = Math.max(most, media.filter((m) => !m.paused).length);
        if (performance.now() < end) requestAnimationFrame(tick);
        else resolve(most);
      };
      requestAnimationFrame(tick);
    }));
    await seekTo(0);
    await play(2500);
    expect(await playingAtOnce).toBeLessThanOrEqual(1);
    for (const t of [10, 20.1, 30.3]) await seekTo(t);
    await play(1000);
    const bySource = await pc.evaluate(() => {
      const out: Record<string, number> = {};
      for (const m of (window as unknown as { __media: HTMLMediaElement[] }).__media) {
        const src = m.getAttribute('src');
        if (!src || !(m instanceof HTMLVideoElement)) continue;
        out[src] = (out[src] ?? 0) + 1;
      }
      return out;
    });
    expect(Object.keys(bySource).length).toBe(1);
    for (const [src, n] of Object.entries(bySource)) expect(n, src).toBeLessThanOrEqual(2);
    // Not made and dropped at every cut either: two video elements in all.
    const made = await pc.evaluate(() => (window as unknown as { __media: HTMLMediaElement[] }).__media.filter((m) => m instanceof HTMLVideoElement).length);
    expect(made).toBeLessThanOrEqual(2);
  });

  it('plays a clip with volume 2 through a gain of 2, with el.volume at 1 (no cap at 100%)', async () => {
    type Lynk = { previewGain?: (id: string) => number | undefined; playhead: { get(): number }; useStudio: { getState(): { setPlaying(p: boolean): void; project: Project } } };
    // Every clip is 0.2 s long: give all of them volume 2, then read the gain of whichever plays.
    const ops = (await state0()).tracks[0].clips.filter((c) => c.type === 'video').map((c) => ({ op: 'clip.update', id: c.id, set: { volume: 2 } }));
    const r = await fetch(`${cs.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops, source: 'test' }) });
    expect(r.ok).toBe(true);
    await pc.waitForTimeout(500);
    await seekTo(0);
    try {
      await pc.click('[data-testid=play]');
      await pc.waitForTimeout(400);
        const got = await pc.evaluate(() => {
        const { previewGain, useStudio, playhead } = (window as unknown as { __lynk: Lynk }).__lynk;
        const t = playhead.get();
        const clip = useStudio.getState().project.tracks[0].clips.find((c) => t >= c.start && t < c.start + c.duration);
        return clip ? previewGain?.(clip.id) : undefined;
      });
      expect(got).toBe(2);
      const volumes = await pc.evaluate(() => (window as unknown as { __media: HTMLMediaElement[] }).__media.map((m) => m.volume));
      expect(volumes.every((v) => v === 1)).toBe(true);
    } finally {
      await pc.evaluate(() => (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState().setPlaying(false));
      await pc.waitForTimeout(300);
    }
  });

  it('a volume change while playing reaches the sound within a few frames', async () => {
    type Clip0 = { id: string; start: number; duration: number; volume: number };
    type Lynk = { previewGain?: (id: string) => number | undefined; playhead: { get(): number }; useStudio: { getState(): { setPlaying(p: boolean): void; project: { tracks: { clips: Clip0[] }[] } }; subscribe(f: (s: { project: { tracks: { clips: Clip0[] }[] } }) => void): () => void } };
    await seekTo(0);
    try {
      await pc.click('[data-testid=play]');
      await pc.waitForTimeout(400);
      // from the moment the page has the edit: frames until the clip that plays is heard at its new volume
      const frames = pc.evaluate(() => new Promise<number>((resolve) => {
        const { previewGain, useStudio, playhead } = (window as unknown as { __lynk: Lynk }).__lynk;
        const gainNow = () => {
          const t = playhead.get();
          const clip = useStudio.getState().project.tracks[0].clips.find((c) => t >= c.start && t < c.start + c.duration);
          return clip ? previewGain?.(clip.id) : undefined;
        };
        const off = useStudio.subscribe((st) => {
          if (st.project.tracks[0].clips[0].volume !== 0.5) return;
          off();
          let n = 0;
          const tick = () => {
            if (gainNow() === 0.5 || n >= 30) resolve(n);
            else { n++; requestAnimationFrame(tick); }
          };
          tick();
        });
      }));
      const ops = (await state0()).tracks[0].clips.filter((c) => c.type === 'video').map((c) => ({ op: 'clip.update', id: c.id, set: { volume: 0.5 } }));
      const r = await fetch(`${cs.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops, source: 'test' }) });
      expect(r.ok).toBe(true);
      expect(await frames).toBeLessThanOrEqual(3);
    } finally {
      await pc.evaluate(() => (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState().setPlaying(false));
      await pc.waitForTimeout(300);
    }
  });

  it('the playhead line stays with the clock when it holds or runs at another rate', async () => {
    type Lynk = { playhead: { get(): number }; useStudio: { getState(): { playing: boolean; setRate(r: number): void; setPlaying(p: boolean): void } } };
    const setRate = (r: number) => pc.evaluate((x) => (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState().setRate(x), r);
    /** For `ms` (and at least 5 frames), after every animation frame: how far the line is from playhead.get() (seconds), and how far the playhead moved. */
    const sample = (ms: number) => pc.evaluate((span) => new Promise<{ worst: number; n: number; moved: number }>((resolve) => {
      const { playhead } = (window as unknown as { __lynk: Lynk }).__lynk;
      const line = document.querySelector('[data-testid=playhead]')!;
      const content = document.querySelector('[data-testid=timeline] .tl-content')!;
      const zoom = Number((document.querySelector('input.zoom') as HTMLInputElement).value);
      const first = playhead.get();
      const end = performance.now() + span;
      let worst = 0;
      let n = 0;
      const step = () => requestAnimationFrame(() => setTimeout(() => {
        // The line is 1.5 px wide and centred on its position.
        const x = line.getBoundingClientRect().x + 0.75 - content.getBoundingClientRect().x;
        worst = Math.max(worst, Math.abs(x / zoom - playhead.get()));
        n++;
        // at least `ms`, and at least 5 frames: a loaded machine draws fewer frames in the same time
        // (2 in 800 ms on CI); at most 8 s, so a page that stops drawing still ends the sample
        const now = performance.now();
        if ((now < end || n < 5) && now < end - span + 8000) step();
        else resolve({ worst, n, moved: playhead.get() - first });
      }, 0));
      step();
    }), ms);
    const frame = 1 / 30;
    await seekTo(1);
    try {
      await pc.click('[data-testid=play]');
      const normal = await sample(1000);
      await setRate(2);
      const fast = await sample(1000);
      await setRate(0);
      await pc.waitForTimeout(500);
      const held = await sample(600);
      await setRate(1);
      const again = await sample(800);
      for (const [name, r] of Object.entries({ normal, fast, held, again })) {
        expect(r.n, name).toBeGreaterThanOrEqual(5);
        expect(r.worst, `${name}: line off the playhead by ${r.worst.toFixed(3)} s`).toBeLessThan(frame);
      }
      expect(normal.moved).toBeGreaterThan(0.6);
      expect(fast.moved).toBeGreaterThan(1.4);
      expect(Math.abs(held.moved)).toBeLessThan(1e-6);
      expect(again.moved).toBeGreaterThan(0.4);
    } finally {
      await setRate(1);
      await pc.evaluate(() => (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState().setPlaying(false));
      await pc.waitForTimeout(300);
    }
  });

  it('the playhead line follows the J/K/L shuttle, backwards too', async () => {
    type Lynk = { playhead: { get(): number }; useStudio: { getState(): { playing: boolean; rate: number; setPlaying(p: boolean): void } } };
    /** For `ms` (and at least 5 frames): how far the line strays from playhead.get() (seconds), and how far the playhead moved. */
    const sample = (ms: number) => pc.evaluate((span) => new Promise<{ worst: number; n: number; moved: number }>((resolve) => {
      const { playhead } = (window as unknown as { __lynk: Lynk }).__lynk;
      const line = document.querySelector('[data-testid=playhead]')!;
      const content = document.querySelector('[data-testid=timeline] .tl-content')!;
      const zoom = Number((document.querySelector('input.zoom') as HTMLInputElement).value);
      const first = playhead.get();
      const end = performance.now() + span;
      let worst = 0;
      let n = 0;
      const step = () => requestAnimationFrame(() => setTimeout(() => {
        const x = line.getBoundingClientRect().x + 0.75 - content.getBoundingClientRect().x;
        worst = Math.max(worst, Math.abs(x / zoom - playhead.get()));
        n++;
        // at least `ms`, and at least 5 frames: a loaded machine draws fewer frames in the same time
        // (2 in 800 ms on CI); at most 8 s, so a page that stops drawing still ends the sample
        const now = performance.now();
        if ((now < end || n < 5) && now < end - span + 8000) step();
        else resolve({ worst, n, moved: playhead.get() - first });
      }, 0));
      step();
    }), ms);
    const rate = () => pc.evaluate(() => (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState().rate);
    await seekTo(20);
    // the keys go to the editor, not to a field
    await pc.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    try {
      await pc.keyboard.press('l');
      await pc.keyboard.press('l');
      expect(await rate()).toBe(2);
      const fast = await sample(800);
      await pc.keyboard.press('j');
      await pc.keyboard.press('j');
      expect(await rate()).toBe(-1);
      const back = await sample(800);
      await pc.keyboard.press('k');
      expect(await pc.evaluate(() => (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState().playing)).toBe(false);
      for (const [name, r] of Object.entries({ fast, back })) {
        expect(r.n, name).toBeGreaterThanOrEqual(5);
        expect(r.worst, `${name}: line off the playhead by ${r.worst.toFixed(3)} s`).toBeLessThan(1 / 30);
      }
      expect(fast.moved).toBeGreaterThan(1);
      expect(back.moved).toBeLessThan(-0.4);
    } finally {
      await pc.keyboard.press('k');
      await pc.waitForTimeout(300);
    }
  });

  it('playing does not re-render the clips', async () => {
    await seekTo(0);
    await pc.evaluate(() => {
      const w = window as unknown as { __mutations: string[]; __observer: MutationObserver };
      w.__mutations = [];
      const content = document.querySelector('[data-testid=timeline] .tl-content')!;
      const playhead = content.querySelector('[data-testid=playhead]')!;
      w.__observer = new MutationObserver((list) => {
        for (const m of list) {
          if (playhead.contains(m.target)) continue;
          const el = m.target instanceof Element ? m.target : m.target.parentElement;
          w.__mutations.push(`${m.type} ${m.attributeName ?? ''} on ${el?.getAttribute('data-testid') ?? el?.className ?? '?'}`);
        }
      });
      w.__observer.observe(content, { subtree: true, childList: true, attributes: true, characterData: true });
      (window as unknown as { __clipRenders: { counting: boolean; n: number } }).__clipRenders = { counting: true, n: 0 };
    });
    const before = await pc.locator('[data-testid=playhead]').evaluate((el) => el.getBoundingClientRect().x);
    await pc.click('[data-testid=play]');
    await pc.waitForTimeout(2000);
    const during = await pc.locator('[data-testid=playhead]').evaluate((el) => el.getBoundingClientRect().x);
    const mutations = await pc.evaluate(() => {
      const w = window as unknown as { __mutations: string[]; __observer: MutationObserver };
      w.__observer.disconnect();
      const renders = (window as unknown as { __clipRenders: { counting: boolean; n: number } }).__clipRenders;
      renders.counting = false;
      return { list: w.__mutations, renders: renders.n };
    });
    await pc.click('[data-testid=play]');
    expect(during).toBeGreaterThan(before + 50);
    expect(mutations.list.slice(0, 10)).toEqual([]);
    expect(mutations.renders).toBe(0);
  });

  it('scrubbing still updates the inspector and the transcript highlight', async () => {
    // A text clip whose x is animated from 100 to 1100 over 10 s.
    const r = await fetch(`${cs.url}/api/ops`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'test', ops: [
        { op: 'track.add', kind: 'visual', id: 't_title' },
        { op: 'clip.add', trackId: 't_title', clip: { id: 'c_title', type: 'text', text: 'Titel', start: 0, duration: 10 } },
        { op: 'keyframe.set', clipId: 'c_title', property: 'x', t: 0, value: 100, easing: 'linear' },
        { op: 'keyframe.set', clipId: 'c_title', property: 'x', t: 10, value: 1100, easing: 'linear' },
      ] }),
    });
    expect(r.ok).toBe(true);
    await pc.waitForSelector('[data-testid=clip-c_title]');
    await seekTo(0);
    await pc.click('[data-testid=clip-c_title]', { position: { x: 10, y: 10 } });
    const x = () => pc.inputValue('[data-testid=insp-x]').then(Number);
    await expect.poll(x).toBe(100);
    // Scrub: press on the ruler and drag to 5 s.
    const ruler = (await pc.locator('[data-testid=ruler]').boundingBox())!;
    const zoom = await pc.evaluate(() => Number((document.querySelector('input.zoom') as HTMLInputElement).value));
    await pc.mouse.move(ruler.x + 1, ruler.y + ruler.height / 2);
    await pc.mouse.down();
    await pc.mouse.move(ruler.x + zoom * 2.5 + 1, ruler.y + ruler.height / 2, { steps: 5 });
    await expect.poll(x).toBe(350);
    await pc.mouse.move(ruler.x + zoom * 5 + 1, ruler.y + ruler.height / 2, { steps: 5 });
    await pc.mouse.up();
    await expect.poll(x).toBe(600);
    // The inspector follows the playhead while playing too.
    await pc.click('[data-testid=play]');
    await expect.poll(x, { timeout: 5000 }).toBeGreaterThan(650);
    await pc.click('[data-testid=play]');
    // The transcript: word 25 is spoken at 5.0-5.18 s on the timeline.
    await pc.click('[data-testid=tab-transcript]');
    await seekTo(5.05);
    const active = () => pc.evaluate(() => [...document.querySelectorAll('[data-testid=transcript] .word.active')].map((w) => w.getAttribute('data-word-id')));
    await expect.poll(active).toEqual(['w25']);
    const ruler2 = (await pc.locator('[data-testid=ruler]').boundingBox())!;
    await pc.mouse.move(ruler2.x + zoom * 5.05 + 1, ruler2.y + ruler2.height / 2);
    await pc.mouse.down();
    await pc.mouse.move(ruler2.x + zoom * 6.05 + 1, ruler2.y + ruler2.height / 2, { steps: 5 });
    await expect.poll(active).toEqual(['w30']);
    await pc.mouse.up();
    // And while playing it moves on.
    await pc.click('[data-testid=play]');
    await expect.poll(async () => Number((await active())[0]?.slice(1) ?? 0), { timeout: 5000 }).toBeGreaterThan(32);
    await pc.click('[data-testid=play]');
    await pc.click('[data-testid=tab-inspector]');
  });

  it('shortening the timeline while playing stops at the new end', async () => {
    type Lynk = { useStudio: { getState(): { playing: boolean; time: number; setPlaying(p: boolean): void } } };
    const now = () => pc.evaluate(() => { const s = (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState(); return { playing: s.playing, time: s.time }; });
    await seekTo(0);
    try {
      await pc.click('[data-testid=play]');
      await pc.waitForTimeout(300);
      expect((await now()).playing).toBe(true);
      // an agent cuts everything after 1.5 s while she watches (the clips' starts are float sums: give a frame of room)
      const end = Math.max(...(await state0()).tracks.flatMap((t) => t.clips.map((c) => c.start + c.duration)));
      const r = await fetch(`${cs.url}/api/ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: [{ op: 'timeline.removeRange', start: 1.5, end }], source: 'test' }) });
      expect(r.ok).toBe(true);
      const shorter = Math.max(...(await state0()).tracks.flatMap((t) => t.clips.map((c) => c.start + c.duration)));
      expect(shorter).toBeLessThan(1.6);
      await expect.poll(async () => (await now()).playing, { timeout: 4000 }).toBe(false);
      expect(Math.abs((await now()).time - shorter)).toBeLessThan(1 / 30 + 1e-6);
    } finally {
      await pc.evaluate(() => (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState().setPlaying(false));
      await pc.waitForTimeout(300);
    }
  });

  it('logged no errors in the page', () => {
    expect(pcErrors).toEqual([]);
  });

  async function state0(): Promise<Project> {
    return (await (await fetch(`${cs.url}/api/state`)).json()).project as Project;
  }
});

describe('3D scene in the preview (e2e)', () => {
  let ss: Server;
  let d: string;
  const scene = (hex: string) => `export default function ({ THREE }) { const scene = new THREE.Scene(); scene.background = new THREE.Color('${hex}');
    return { scene, camera: new THREE.PerspectiveCamera(), update() {} }; }`;

  beforeAll(async () => {
    d = tempDir('lynk-scene-');
    mkdirSync(join(d, 'scenes'), { recursive: true });
    writeFileSync(join(d, 'scenes', 'box.js'), scene('#ff0000'));
    const store = await ProjectStore.init(d, { name: 'Scene' });
    const r = await store.apply([{ op: 'clip.add', trackId: store.project.tracks[0].id, clip: { id: 'c_box', type: 'three', scene: 'scenes/box.js', start: 0, duration: 4 } }], { source: 'test' });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    store.close();
    ss = await startStudioServer({ dir: d, port: 0 });
  });

  afterAll(async () => {
    await ss?.close();
  });

  it('reloads a scene file an agent edits, as the export does', async () => {
    const p = await (await getBrowser()).newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await p.goto(ss.url);
      await p.waitForSelector('[data-testid=clip-c_box]', { state: 'attached' });
      await waitForStableCanvas(p);
      const centre = () => p.evaluate(() => {
        const c = document.querySelector('[data-testid=viewer-canvas]') as HTMLCanvasElement;
        return [...c.getContext('2d')!.getImageData(c.width >> 1, c.height >> 1, 1, 1).data.slice(0, 3)];
      });
      await expect.poll(async () => (await centre())[0], { timeout: 15_000 }).toBeGreaterThan(200);
      // the agent changes the scene file and nothing else
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(d, 'scenes', 'box.js'), scene('#0000ff'));
      await expect.poll(async () => { const [r, , b] = await centre(); return r < 50 && b > 200; }, { timeout: 15_000 }).toBe(true);
    } finally {
      await p.close();
    }
  });
});

describe('backdrop (e2e)', () => {
  let bs: Server;
  const PATTERN = { start: 0, end: 2 };
  const WHITE = { start: 2, end: 4 };

  beforeAll(async () => {
    const d = tempDir('lynk-backdrop-');
    // A known frame: a test pattern for 2 s, then plain white (the brightest frame shows a dark rim best).
    const pattern = join(d, 'pattern.png');
    const white = join(d, 'white.png');
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=1', '-frames:v', '1', pattern]);
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:size=1080x1920', '-frames:v', '1', white]);
    const store = await ProjectStore.init(d, { name: 'Backdrop' });
    const p = await store.importMedia(pattern, { id: 'm_pattern' });
    const w = await store.importMedia(white, { id: 'm_white' });
    const main = store.project.tracks[0].id;
    const r = await store.apply([
      { op: 'clip.add', trackId: main, clip: { id: 'c_pattern', type: 'image', mediaId: p.id, start: PATTERN.start, duration: PATTERN.end - PATTERN.start } },
      { op: 'clip.add', trackId: main, clip: { id: 'c_white', type: 'image', mediaId: w.id, start: WHITE.start, duration: WHITE.end - WHITE.start } },
    ], { source: 'test' });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    store.close();
    bs = await startStudioServer({ dir: d, port: 0 });
  });

  afterAll(async () => {
    await bs?.close();
  });

  type Lynk = { useStudio: { getState(): { setTime(t: number): void } } };

  /**
   * The editor at this size, paused at `t`, once the backdrop holds that frame. `cssBlur` takes the fallback
   * for a canvas that cannot filter (no `ctx.filter`): the browser blurs the copy, as before Task 7b.
   */
  async function open(size: [number, number], t: number, cssBlur = false) {
    const p = await (await getBrowser()).newPage({ viewport: { width: size[0], height: size[1] } });
    if (cssBlur) await p.addInitScript(() => { delete (CanvasRenderingContext2D.prototype as { filter?: string }).filter; });
    // Record the filter and moment of every draw into the backdrop's canvas, and the viewer's frame events
    // (the paused frame's time is on the viewer canvas as data-frame).
    await p.addInitScript(() => {
      const w = window as unknown as { __backdropDraws: { filter: string; box: [number, number]; copy: [number, number]; at: number }[]; __frames: { t?: string; at: number }[] };
      w.__backdropDraws = [];
      w.__frames = [];
      window.addEventListener('lynk:frame', (e) => w.__frames.push({ t: (e.target as HTMLCanvasElement).dataset.frame, at: performance.now() }), true);
      const draw = CanvasRenderingContext2D.prototype.drawImage as (...a: unknown[]) => void;
      CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...a: unknown[]) {
        const c = this.canvas;
        if (c instanceof HTMLCanvasElement && c.classList.contains('backdrop-frame')) {
          w.__backdropDraws.push({ filter: String(this.filter), box: [c.clientWidth, c.clientHeight], copy: [c.width, c.height], at: performance.now() });
        }
        return draw.apply(this, a);
      } as typeof CanvasRenderingContext2D.prototype.drawImage;
    });
    await p.goto(`${bs.url}/?lynk-test`);
    await p.waitForSelector('[data-testid=clip-c_white]', { state: 'attached' });
    await waitForStableCanvas(p);
    await p.evaluate((x) => (window as unknown as { __lynk: Lynk }).__lynk.useStudio.getState().setTime(x), t);
    // the viewer has drawn the frame at t, and the backdrop has copied it since (a draw after that frame's event)
    await expect.poll(() => p.evaluate((x) => {
      const w = window as unknown as { __backdropDraws: { at: number }[]; __frames: { t?: string; at: number }[] };
      const frame = w.__frames.filter((f) => f.t === String(x)).at(-1);
      return !!frame && w.__backdropDraws.some((d) => d.at >= frame.at);
    }, t), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => p.isVisible('.backdrop-frame'), { timeout: 10_000 }).toBe(true);
    // The panels are the same either way: hide them, so the whole window shows the backdrop.
    await p.addStyleTag({ content: '.topbar, .workspace, .timeline-dock, .toast { visibility: hidden !important; }' });
    await settled(p);
    return p;
  }

  /** Wait until two screenshots 400 ms apart are the same (the copy follows the frame within 250 ms). */
  async function settled(p: Page) {
    let last = await pixels(p);
    for (let i = 0; i < 25; i++) {
      await p.waitForTimeout(400);
      const next = await pixels(p);
      if (meanDiff(last, next).every((d) => d < 0.05)) return;
      last = next;
    }
    throw new Error('the backdrop never settled');
  }

  /** Mean absolute difference per channel (R, G, B), in 0-255. */
  function meanDiff(a: { data: Buffer }, b: { data: Buffer }): number[] {
    const sum = [0, 0, 0];
    for (let i = 0; i < a.data.length; i++) sum[i % 3] += Math.abs(a.data[i] - b.data[i]);
    return sum.map((s) => s / (a.data.length / 3));
  }

  /** Mean of R, G and B over the `n` x `n` square at x, y. */
  function sample(img: { data: Buffer; w: number }, x: number, y: number, n = 24): number {
    let s = 0;
    for (let j = y; j < y + n; j++) for (let i = x; i < x + n; i++) for (let c = 0; c < 3; c++) s += img.data[(j * img.w + i) * 3 + c];
    return s / (n * n * 3);
  }

  it('blurs the footage in canvas, not with a CSS filter', async () => {
    const p = await open([1600, 1000], 1);
    try {
      expect(await p.evaluate(() => getComputedStyle(document.querySelector('.backdrop-frame')!).filter)).toBe('none');
      type Draw = { filter: string; box: [number, number]; copy: [number, number] };
      const draws = () => p.evaluate(() => (window as unknown as { __backdropDraws: Draw[] }).__backdropDraws);
      /** The last draw's blur, against the token converted to copy pixels at that draw's size (object-fit: cover). */
      const lastBlur = async () => {
        const d = (await draws()).filter((x) => x.filter !== 'none').at(-1);
        if (!d) return null;
        const m = /^blur\(([\d.]+)px\) saturate\(0\.75\)$/.exec(d.filter);
        expect(m, d.filter).not.toBeNull();
        const token = parseFloat(await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--blur-footage')));
        const scale = Math.max(d.box[0] / d.copy[0], d.box[1] / d.copy[1]);
        return { blur: Number(m![1]), expected: token / scale, token, box: d.box };
      };
      const first = (await lastBlur())!;
      expect(first.token).toBe(80);
      expect(first.box).toEqual([1984, 1240]);
      expect(first.blur).toBeCloseTo(first.expected, 2);
      // tied to the token, and recomputed when the window changes size
      await p.evaluate(() => document.documentElement.style.setProperty('--blur-footage', '40px'));
      await p.setViewportSize({ width: 1100, height: 700 });
      await expect.poll(async () => (await lastBlur())?.box.join('x')).toBe('1364x868');
      const second = (await lastBlur())!;
      expect(second.token).toBe(40);
      expect(second.blur).toBeCloseTo(second.expected, 2);
    } finally {
      await p.close();
    }
  });

  it('falls back to the CSS filter when the blur token is not a length the canvas reads', async () => {
    const p = await open([1100, 700], 1);
    try {
      // valid CSS, so the browser still blurs by it; not a plain px length
      await p.evaluate(() => document.documentElement.style.setProperty('--blur-footage', 'calc(40px + 40px)'));
      await p.setViewportSize({ width: 1000, height: 700 });
      await expect.poll(() => p.evaluate(() => document.querySelector('.backdrop-frame')!.classList.contains('backdrop-frame-css'))).toBe(true);
      expect(await p.evaluate(() => getComputedStyle(document.querySelector('.backdrop-frame')!).filter)).toBe('blur(80px) saturate(0.75)');
      expect(await p.isVisible('.backdrop-frame')).toBe(true);
    } finally {
      await p.close();
    }
  });

  it('shows an image clip that loads late, without anything else changing', async () => {
    const p = await (await getBrowser()).newPage({ viewport: { width: 1100, height: 700 } });
    try {
      // the test pattern (on screen at 0 s) arrives a second late, as on a busy machine
      await p.route('**/api/media/m_pattern', async (route) => {
        await new Promise((r) => setTimeout(r, 1000));
        await route.continue();
      });
      await p.goto(`${bs.url}/?lynk-test`);
      await p.waitForSelector('[data-testid=clip-c_white]', { state: 'attached' });
      await waitForStableCanvas(p);
      /** Mean brightness of the viewer's frame, 0-255 (the pattern is bright, an empty frame black). */
      const brightness = () => p.evaluate(() => {
        const c = document.querySelector('[data-testid=viewer-canvas]') as HTMLCanvasElement;
        const s = document.createElement('canvas');
        s.width = 16;
        s.height = 16;
        const ctx = s.getContext('2d')!;
        ctx.drawImage(c, 0, 0, 16, 16);
        const d = ctx.getImageData(0, 0, 16, 16).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += (d[i] + d[i + 1] + d[i + 2]) / 3;
        return sum / (d.length / 4);
      });
      await expect.poll(brightness, { timeout: 10_000 }).toBeGreaterThan(60);
    } finally {
      await p.close();
    }
  });

  it('draws a paused frame without an image that does not arrive, and again with it once it does', async () => {
    const p = await (await getBrowser()).newPage({ viewport: { width: 1100, height: 700 } });
    try {
      // each paused frame, with the brightness of the viewer's frame when it was drawn (the pattern is
      // bright, an empty frame black)
      await p.addInitScript(() => {
        const frames: { at: number; bright: number }[] = [];
        (window as unknown as { __shown: typeof frames }).__shown = frames;
        window.addEventListener('lynk:frame', (e) => {
          const c = e.target as HTMLCanvasElement;
          if (!c.dataset?.frame) return;
          const s = document.createElement('canvas');
          s.width = 16;
          s.height = 16;
          const ctx = s.getContext('2d')!;
          ctx.drawImage(c, 0, 0, 16, 16);
          const d = ctx.getImageData(0, 0, 16, 16).data;
          let sum = 0;
          for (let i = 0; i < d.length; i += 4) sum += (d[i] + d[i + 1] + d[i + 2]) / 3;
          frames.push({ at: Date.now(), bright: sum / (d.length / 4) });
        }, true);
      });
      // the test pattern (on screen at 0 s) does not arrive until the test lets it
      let asked = 0;
      let release!: () => void;
      const released = new Promise<void>((r) => { release = r; });
      await p.route('**/api/media/m_pattern', async (route) => {
        asked ||= Date.now();
        await released;
        await route.continue();
      });
      await p.goto(`${bs.url}/?lynk-test`);
      const shown = () => p.evaluate(() => (window as unknown as { __shown: { at: number; bright: number }[] }).__shown);
      // the frame is drawn without it, once the image has had as long as a video seek gets (1.5 s)
      await expect.poll(async () => (await shown()).length, { timeout: 10_000 }).toBeGreaterThan(0);
      const [first] = await shown();
      expect(first.bright).toBeLessThan(60);
      expect(asked).toBeGreaterThan(0);
      expect(first.at - asked).toBeLessThan(3_000);
      // it arrives: the paused frame is drawn again, with it, though nothing else changed
      const before = (await shown()).length;
      release();
      await expect.poll(async () => (await shown()).slice(before).some((f) => f.bright > 60), { timeout: 10_000 }).toBe(true);
    } finally {
      await p.close();
    }
  });

  it('keeps the backdrop look', async () => {
    for (const size of [[1600, 1000], [1100, 700]] as [number, number][]) {
      for (const [name, at] of [['test pattern', (PATTERN.start + PATTERN.end) / 2], ['white', (WHITE.start + WHITE.end) / 2]] as const) {
        const before = await open(size, at, true);
        const after = await open(size, at);
        try {
          // the comparison is between the two paths: the browser's CSS blur, and the blur in the canvas
          expect(await before.evaluate(() => getComputedStyle(document.querySelector('.backdrop-frame')!).filter)).toBe('blur(80px) saturate(0.75)');
          expect(await after.evaluate(() => getComputedStyle(document.querySelector('.backdrop-frame')!).filter)).toBe('none');
          const a = await pixels(before);
          const b = await pixels(after);
          const diff = meanDiff(a, b);
          const { w, h } = b;
          const centre = sample(b, w / 2 - 12, h / 2 - 12);
          const corners = [sample(b, 0, 0), sample(b, w - 24, 0), sample(b, 0, h - 24), sample(b, w - 24, h - 24)];
          for (const d of diff) expect(d, `${name} at ${w}x${h}`).toBeLessThanOrEqual(6);
          // no dark rim: on the white frame every corner is as bright as the centre
          if (name === 'white') for (const c of corners) expect(centre - c, `corner against centre at ${w}x${h}`).toBeLessThanOrEqual(6);
        } finally {
          await before.close();
          await after.close();
        }
      }
    }
  });
});

/**
 * Screenshot mode, off by default: `LYNK_SCREENSHOTS=1` writes every stage at 1440x900 and 1280x800 in
 * Dutch and English to docs/screenshots/, named after the canvas screens (02 to 11; 12 is 05 in English).
 * Screen 01, the start screen, is in the desktop e2e.
 */
const SHOTS = process.env.LYNK_SCREENSHOTS === '1';
const SHOT_DIR = resolve(import.meta.dirname, '..', '..', '..', 'docs', 'screenshots');
const SHOT_SIZES = [[1440, 900], [1280, 800]] as const;
const SHOT_COPY = {
  nl: {
    name: 'Mijn tuin', title: 'Welkom in mijn tuin', note: 'Maak deze titel iets groter',
    words: ['dit', 'is', 'mijn', 'favoriete', 'plek'],
    steps: ['Beelden bekeken', 'Stiltes weggeknipt', 'Ondertitels toevoegen', 'Titel maken', 'Muziek eronder zetten', 'Laatste controle'],
  },
  en: {
    name: 'My garden', title: 'Welcome to my garden', note: 'Make this title a bit bigger',
    words: ['this', 'is', 'my', 'favourite', 'spot'],
    steps: ['Footage reviewed', 'Silences cut', 'Adding captions', 'Making a title', 'Adding music', 'Final check'],
  },
} as const;

/**
 * Round 3 in screenshot mode: R3-02, R3-03, R3-05A and R3-07 with the in-app chat, answered by a fake
 * provider (a test-only key, never a real one or a real API), plus the handover halfway, the transcript tab
 * in the inspector and Settings after a failed first look. Named `r3-` and the canvas screen; R3-01 is in
 * the desktop e2e.
 */
const SHOT_KEY = `sk-ant-api03-${'shotkey0'.repeat(6)}3f9a`;
const SHOT_R3 = {
  nl: {
    files: ['tuin-ochtend.mp4', 'kas.mp4', 'bloemen-close.mp4'], music: 'rustige-muziek.m4a',
    talk: [
      ['Dit is mijn favoriete plek in de tuin.', 'Hier begint elke ochtend.', 'Met een kop koffie.'],
      ['In de kas groeien de tomaten.', 'Ze zijn bijna rijp.', 'Nog een week, denk ik.'],
      ['Kijk eens naar deze bloemen.', 'Ik heb ze zelf gezaaid.', 'In maart al.'],
    ],
    request: 'Maak hier een Reel van voor Instagram, met ondertitels en rustige muziek.',
    plan: 'Leuk! Ik maak er een Reel van ongeveer 18 seconden van. Dit ga ik doen:',
    done: 'Klaar. Ik heb de stiltes weggeknipt, ondertitels en een titel toegevoegd en rustige muziek eronder gezet. De video duurt nu 18 seconden.',
    ask: 'Maak de titel iets groter',
    answer: 'Gedaan. De titel is nu wat groter en staat nog steeds binnen de veilige zone.',
  },
  en: {
    files: ['garden-morning.mp4', 'greenhouse.mp4', 'flowers-close.mp4'], music: 'calm-music.m4a',
    talk: [
      ['This is my favourite spot in the garden.', 'Every morning starts here.', 'With a cup of coffee.'],
      ['The tomatoes grow in the greenhouse.', 'They are almost ripe.', 'One more week, I think.'],
      ['Have a look at these flowers.', 'I sowed them myself.', 'Back in March.'],
    ],
    request: 'Make this into an Instagram Reel, with captions and calm music.',
    plan: 'Nice! I will make a Reel of about 18 seconds. This is my plan:',
    done: 'Done. I cut the silences, added captions and a title, and put calm music under it. The video is now 18 seconds long.',
    ask: 'Make the title a bit bigger',
    answer: 'Done. The title is a bit bigger now and still inside the safe zone.',
  },
} as const;

/** Words for one clip's sentences, spread evenly over its 6 seconds from 0. */
function shotWords(sentences: readonly string[], prefix: string) {
  const texts = sentences.flatMap((x) => x.split(' '));
  const step = 5.8 / texts.length;
  return texts.map((text, i) => ({ id: `w_${prefix}${i}`, text, start: +(i * step).toFixed(2), end: +((i + 1) * step - 0.05).toFixed(2) }));
}


describe.runIf(SHOTS)('screenshots of every stage (LYNK_SCREENSHOTS=1)', () => {
  beforeAll(() => { mkdirSync(SHOT_DIR, { recursive: true }); });

  const shot = (p: Page, name: string, [w, h]: readonly [number, number], lang: string) =>
    p.screenshot({ path: join(SHOT_DIR, `${name}-${w}x${h}-${lang}.png`) });

  /** A fresh page in this language and size, with its fonts loaded. */
  async function open(url: string, lang: string, [w, h]: readonly [number, number]) {
    const p = await (await getBrowser()).newPage({ viewport: { width: w, height: h } });
    await p.addInitScript((l) => { localStorage.setItem('lynk.lang', l); }, lang);
    await p.goto(url);
    await p.evaluate(() => document.fonts.ready.then(() => undefined));
    return p;
  }
  const settle = (p: Page, ms = 400) => p.waitForTimeout(ms);
  /** Playhead to `t` by clicking the ruler, then wait until her frame is drawn (the backdrop copies it). */
  async function showFrame(p: Page, t: number) {
    const ruler = (await p.locator('[data-testid=ruler]').boundingBox())!;
    const zoom = await p.evaluate(() => Number((document.querySelector('input.zoom') as HTMLInputElement).value));
    await p.mouse.click(ruler.x + zoom * t + 1, ruler.y + ruler.height / 2);
    await waitForStableCanvas(p);
    await expect.poll(() => p.isVisible('.backdrop-frame'), { timeout: 10_000 }).toBe(true);
    await p.mouse.move(1, (p.viewportSize()?.height ?? 800) - 1);
    await settle(p, 800);
  }

  for (const lang of ['nl', 'en'] as const) {
    for (const size of SHOT_SIZES) {
      it(`journey, editor, export, connect and settings at ${size[0]}x${size[1]} in ${lang}`, async () => {
        const c = SHOT_COPY[lang];
        const jp = await emptyProject(c.name);
        const p = await open(jp.srv.url, lang, size);
        try {
          // 02 Wat wil je maken?, 10 connect (from Settings, AI-assistent, over the start screen)
          await p.locator('[data-testid=start-screen]').waitFor();
          await settle(p);
          await shot(p, '02-wat-wil-je-maken', size, lang);
          await p.click('[data-testid=settings-open]');
          await p.locator('[data-testid=settings-tab-assistant]').click();
          await p.click('[data-testid=settings-connect]');
          await p.locator('[data-testid=connect-dialog]').waitFor();
          await settle(p);
          await shot(p, '10-claude-koppelen', size, lang);
          await p.keyboard.press('Escape');
          await p.locator('[data-testid=connect-dialog]').waitFor({ state: 'detached' });
          // focus went back to the settings button: no keyboard focus ring in the next screens
          await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

          // 03 working: Claude announces a plan, brings in footage, title, captions, music and works on step 3
          const store = jp.srv.store;
          store.setProgress({ steps: [...c.steps], current: 0, done: false }, 'mcp');
          await p.locator('[data-testid=progress-card]').waitFor();
          const m = testMedia();
          const talk = await store.importMedia(m.talk, { id: 'm_talk' });
          await store.saveTranscript(talk.id, {
            format: 'lynkmotion.transcript', version: 1, mediaId: talk.id, provider: 'fixture',
            words: c.words.map((text, i) => ({ id: `w${i}`, text, start: 0.2 + i * 0.35, end: 0.5 + i * 0.35 })),
          });
          const music = await store.importMedia(m.music, { id: 'm_music' });
          const [main, overlay] = store.project.tracks;
          const r = await store.apply([
            { op: 'clip.add', trackId: main.id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0 } },
            { op: 'clip.add', trackId: overlay.id, clip: { id: 'c_text', type: 'text', text: c.title, start: 0.4, duration: 2.8, style: { fontSize: 90, color: '#ffffff' } } },
            { op: 'captions.generate', preset: 'bold-pop' },
            { op: 'clip.add', trackId: store.project.tracks.find((t) => t.kind === 'audio')!.id, clip: { id: 'c_music', type: 'audio', mediaId: music.id, start: 0, duration: 6 } },
          ], { source: 'mcp' });
          if (!r.ok) throw new Error(JSON.stringify(r.error));
          store.setProgress({ steps: [...c.steps], current: 2, done: false, etaSeconds: 120 }, 'mcp');
          await p.waitForSelector('[data-testid=progress-card] [role=progressbar][aria-valuenow="33"]');
          await settle(p, 1500);
          await shot(p, '03-claude-bewerkt', size, lang);

          // 04 handover, frozen halfway through the choreography
          store.setProgress({ steps: [...c.steps], current: 6, done: true }, 'mcp');
          await p.waitForFunction(() => document.querySelector('.app')?.getAttribute('data-stage') === 'handover', undefined, { polling: 'raf' });
          await p.evaluate(() => { for (const a of document.getAnimations()) if (a.constructor.name === 'Animation') { a.pause(); a.currentTime = 850; } });
          await settle(p, 120);
          await shot(p, '04-overdracht', size, lang);
          await p.evaluate(() => { for (const a of document.getAnimations()) if (a.constructor.name === 'Animation') a.play(); });

          // 05 editing (12 is this one in English): her note on the title, the title selected
          await p.waitForFunction(() => document.querySelector('.app')?.getAttribute('data-stage') === 'editing', undefined, { timeout: 20_000 });
          const n = await store.apply([{ op: 'marker.add', t: 1.2, label: c.note, kind: 'note' }], { source: 'studio' });
          if (!n.ok) throw new Error(JSON.stringify(n.error));
          await p.locator('[data-testid=note-tag]').waitFor();
          await p.click('[data-testid=clip-c_text]', { position: { x: 10, y: 10 } });
          await showFrame(p, 1.2);
          await shot(p, '05-bewerken', size, lang);

          // 11 settings
          await p.click('[data-testid=settings-open]');
          await p.locator('[data-testid=settings-dialog]').waitFor();
          await settle(p);
          await shot(p, '11-instellingen', size, lang);
          await p.keyboard.press('Escape');
          await p.locator('[data-testid=settings-dialog]').waitFor({ state: 'detached' });

          // 07 choose, 08 busy, 09 done
          await p.click('[data-testid=export-open]');
          await p.locator('[data-testid=export-dialog]').waitFor();
          await p.click('[data-testid=platform-instagram-reels]');
          await p.click('[data-testid=quality-balanced]');
          await settle(p);
          await shot(p, '07-exporteren', size, lang);
          await p.click('[data-testid=export-start]');
          await p.waitForFunction(() => Number(document.querySelector('[data-testid=export-progress]')?.getAttribute('aria-valuenow') ?? 0) >= 30, undefined, { timeout: 120_000, polling: 50 });
          await shot(p, '08-exporteren-bezig', size, lang);
          await p.waitForSelector('[data-testid=export-result]', { timeout: 150_000 });
          await settle(p);
          await shot(p, '09-export-klaar', size, lang);
          await p.keyboard.press('Escape');
        } finally {
          await p.close();
          await jp.srv.close();
        }

        // 06 editing a 4:5 project that Claude finished earlier: it opens straight in the editor
        const d = tempDir('lynk-shots-45-');
        const s45 = await ProjectStore.init(d, { name: lang === 'nl' ? 'Wandeling Posbank' : 'Posbank walk', width: 1080, height: 1350 });
        const m = testMedia();
        const talk = await s45.importMedia(m.talk, { id: 'm_talk' });
        const music = await s45.importMedia(m.music, { id: 'm_music' });
        const [main, overlay] = s45.project.tracks;
        const r = await s45.apply([
          { op: 'clip.add', trackId: main.id, clip: { id: 'c_video', type: 'video', mediaId: talk.id, start: 0 } },
          { op: 'clip.add', trackId: overlay.id, clip: { id: 'c_text', type: 'text', text: c.title, start: 0.4, duration: 2.8 } },
          { op: 'clip.add', trackId: s45.project.tracks.find((t) => t.kind === 'audio')!.id, clip: { id: 'c_music', type: 'audio', mediaId: music.id, start: 0, duration: 6 } },
        ]);
        if (!r.ok) throw new Error(JSON.stringify(r.error));
        s45.close();
        const srv45 = await startStudioServer({ dir: d, port: 0 });
        const q = await open(srv45.url, lang, size);
        try {
          await q.waitForSelector('[data-testid=clip-c_text]');
          await q.click('[data-testid=clip-c_text]', { position: { x: 10, y: 10 } });
          await showFrame(q, 1.2);
          await shot(q, '06-bewerken-4x5', size, lang);
        } finally {
          await q.close();
          await srv45.close();
        }
      }, 400_000);
    }
  }

  // Round 3 (see SHOT_R3): the in-app chat answered by a fake provider
  const message = (id: string, content: unknown[], stop = 'tool_use'): Reply => ({
    sse: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } },
  });
  const said = (id: string, text: string) => message(id, [{ type: 'text', text }], 'end_turn');
  const tool = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });

  for (const lang of ['nl', 'en'] as const) {
    for (const size of SHOT_SIZES) {
      it(`start, chat, editor with chat, export and settings at ${size[0]}x${size[1]} in ${lang}`, async () => {
        const c = SHOT_COPY[lang];
        const r3 = SHOT_R3[lang];
        const fake = await startFakeApi();
        // her three videos, each with a transcript of three sentences
        const d = tempDir('lynk-shots-r3-');
        const s0 = await ProjectStore.init(d, { name: c.name });
        const m = testMedia();
        for (const [i, file] of r3.files.entries()) {
          const a = await s0.importMedia(m.talk, { id: `m_${i}`, name: file });
          await s0.saveTranscript(a.id, { format: 'lynkmotion.transcript', version: 1, mediaId: a.id, provider: 'fixture', words: shotWords(r3.talk[i], `${i}_`) });
        }
        s0.close();
        const keys = memoryKeyStore();
        keys.load({ claude: SHOT_KEY }, 'claude');
        const srv = await startStudioServer({ dir: d, port: 0, assistant: { keys, endpoints: { claude: fake.url, chatgpt: fake.url } } });
        const p = await open(srv.url, lang, size);
        let gate = () => {};
        try {

          // R3-02 Wat wil je maken?: her footage, her request typed, the key checked by the fake
          await p.locator('[data-testid=start-screen]').waitFor();
          await expect.poll(() => fake.seen.some((x) => x.path.startsWith('/v1/models'))).toBe(true);
          await expect.poll(() => p.isVisible('[data-testid=backdrop] .backdrop-frame'), { timeout: 30_000 }).toBe(true);
          await p.fill('[data-testid=start-composer] textarea', r3.request);
          // without the focus ring of the field, as on the canvas
          await p.locator('[data-testid=start-composer] textarea').blur();
          await p.mouse.move(1, size[1] - 1);
          await settle(p, 800);
          await shot(p, 'r3-02-wat-wil-je-maken', size, lang);

          // R3-03 Claude bewerkt: the plan in the reply, step 3 of 6, her three videos with captions on the timeline
          // her music, added by her (an import from anyone else would count as the AI at work)
          const store = srv.store;
          await store.importMedia(m.music, { id: 'm_music', name: r3.music, source: 'studio' });
          const [main, overlay] = store.project.tracks;
          const audio = store.project.tracks.find((t) => t.kind === 'audio')!;
          const released = new Promise<void>((r) => { gate = r; });
          fake.queue(
            message('msg_1', [
              { type: 'text', text: r3.plan },
              tool('toolu_1', 'report_progress', { steps: [...c.steps], current: 2 }),
              tool('toolu_2', 'apply_ops', { ops: [
                ...r3.files.map((_, i) => ({ op: 'clip.add', trackId: main.id, clip: { id: `c_v${i}`, type: 'video', mediaId: `m_${i}`, start: i * 6 } })),
                { op: 'captions.generate', preset: 'bold-pop' },
              ] }),
            ]),
            { after: released, then: message('msg_2', [
              tool('toolu_3', 'apply_ops', { ops: [
                { op: 'clip.add', trackId: overlay.id, clip: { id: 'c_text', type: 'text', text: c.title, start: 0.4, duration: 2.8, style: { fontSize: 72, color: '#ffffff' } } },
                { op: 'clip.add', trackId: audio.id, clip: { id: 'c_music', type: 'audio', mediaId: 'm_music', start: 0, duration: 8 } },
              ] }),
              tool('toolu_4', 'report_progress', { current: 5, done: true }),
            ]) },
            said('msg_3', r3.done),
          );
          await p.click('[data-testid=start-composer] .composer-send');
          const working = p.locator('[data-testid=working-screen] [data-testid=chat-panel]');
          await working.locator('[data-testid=progress-card] [role=progressbar][aria-valuenow="33"]').waitFor({ timeout: 15_000 });
          await expect.poll(() => store.project.tracks[0].clips.length, { timeout: 10_000 }).toBe(3);
          await waitForStableCanvas(p);
          await settle(p, 1500);
          await shot(p, 'r3-03-claude-bewerkt', size, lang);

          // the handover after the chat, frozen halfway: the inspector comes in at its new height
          gate();
          await p.waitForFunction(() => document.querySelector('.app')?.getAttribute('data-stage') === 'handover', undefined, { polling: 'raf', timeout: 20_000 });
          await p.evaluate(() => { for (const a of document.getAnimations()) if (a.constructor.name === 'Animation') { a.pause(); a.currentTime = 850; } });
          await settle(p, 120);
          await shot(p, 'r3-04-overdracht', size, lang);
          await p.evaluate(() => { for (const a of document.getAnimations()) if (a.constructor.name === 'Animation') a.play(); });

          // R3-05A Bewerken met de chat: a second request, done, undoable; the title selected
          await p.waitForFunction(() => document.querySelector('.app')?.getAttribute('data-stage') === 'editing', undefined, { timeout: 20_000 });
          const chat = p.locator('.workspace [data-testid=chat-panel]');
          await chat.locator('[data-testid=chat-reply]', { hasText: r3.done }).waitFor({ timeout: 10_000 });
          fake.queue(
            message('msg_4', [tool('toolu_5', 'apply_ops', { ops: [{ op: 'clip.update', id: 'c_text', set: { style: { fontSize: 90 } } }] })]),
            said('msg_5', r3.answer),
          );
          await chat.locator('textarea').fill(r3.ask);
          await chat.locator('[data-testid=chat-send]').click();
          await chat.locator('[data-testid=chat-reply]', { hasText: r3.answer }).locator('.chat-undo-btn').waitFor({ timeout: 10_000 });
          await p.waitForSelector('[data-testid=clip-c_text]');
          await p.click('[data-testid=clip-c_text]', { position: { x: 10, y: 10 } });
          await showFrame(p, 1.2);
          await shot(p, 'r3-05a-bewerken-chat-links', size, lang);

          // the transcript tab in the inspector, as tall as the video: does it scroll inside?
          await p.click('[data-testid=tab-transcript]');
          await p.locator('[data-testid=transcript]').waitFor();
          await settle(p);
          const scroll = await p.evaluate(() => {
            const panel = document.querySelector('[data-testid=inspector-column] .panel-scroll')!;
            const body = document.querySelector('[data-testid=transcript] .transcript-body')!;
            return { panel: [panel.scrollHeight, panel.clientHeight], body: [body.scrollHeight, body.clientHeight] };
          });
          console.log(`[lynk] transcript tab at ${size[0]}x${size[1]} ${lang}: panel scroll/client ${scroll.panel.join('/')}, body ${scroll.body.join('/')}`);
          await shot(p, 'r3-05a-gesproken-tekst', size, lang);
          await p.click('[data-testid=tab-inspector]');

          // R3-07 Exporteren: nine platforms, Instagram Reels and Gebalanceerd chosen
          await p.click('[data-testid=export-open]');
          await p.locator('[data-testid=export-dialog]').waitFor();
          await p.click('[data-testid=platform-instagram-reels]');
          await p.click('[data-testid=quality-balanced]');
          await settle(p);
          await shot(p, 'r3-07-exporteren', size, lang);
          await p.keyboard.press('Escape');
          await p.locator('[data-testid=export-dialog]').waitFor({ state: 'detached' });

          // Settings, AI-assistent, after a failed first look: Opnieuw proberen
          const look = (u: URL) => u.pathname === '/api/assistant';
          await p.route(look, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'SOMETHING_NEW', message: 'Internal failure' } }) }));
          try {
            await p.click('[data-testid=settings-open]');
            await p.locator('[data-testid=settings-dialog]').waitFor();
            await p.click('[data-testid=settings-tab-assistant]');
            await p.locator('[data-testid=settings-key-retry]').waitFor();
            await settle(p);
            await shot(p, 'r3-01-instellingen-opnieuw-proberen', size, lang);
          } finally {
            await p.unroute(look);
          }
          await p.keyboard.press('Escape');
        } finally {
          gate();
          await fetch(`${srv.url}/api/chat/stop`, { method: 'POST' }).catch(() => undefined);
          await p.close();
          await srv.close();
          await fake.close();
        }
      }, 400_000);
    }
  }
});
