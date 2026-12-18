import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { MediaAsset } from '@lynkmotion/core';
import type { ProjectStore } from '../store.ts';
import { httpError, requireEnv, withTimeLimit } from './types.ts';

export interface CutoutProvider {
  name: string;
  description: string;
  requires: string;
  kinds: MediaAsset['kind'][];
  /** Returns the output file path and how to use it. `signal` stops it (its requests and waits). */
  cutout(input: string, outDir: string, signal?: AbortSignal): Promise<{ file: string; mode: 'alpha' | 'greenscreen' }>;
}

export const removeBgProvider: CutoutProvider = {
  name: 'removebg',
  description: 'remove.bg — removes the background of a photo (PNG with transparency).',
  requires: 'REMOVEBG_API_KEY',
  kinds: ['image'],
  async cutout(input, outDir, signal) {
    const key = requireEnv('REMOVEBG_API_KEY', 'removebg');
    const form = new FormData();
    form.append('image_file', new Blob([await readFile(input)]), basename(input));
    form.append('size', 'auto');
    form.append('format', 'png');
    const res = await fetch('https://api.remove.bg/v1.0/removebg', { method: 'POST', headers: { 'X-Api-Key': key }, body: form, signal });
    if (!res.ok) throw await httpError(res, 'remove.bg');
    await mkdir(outDir, { recursive: true });
    const file = join(outDir, `${basename(input, extname(input))}-cutout.png`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
    return { file, mode: 'alpha' };
  },
};

/**
 * Replicate video matting (e.g. Robust Video Matting). Produces a green-screen
 * video that Lynk Motion keys out with its built-in chroma key.
 * Needs REPLICATE_API_TOKEN and LYNK_REPLICATE_MATTING_VERSION (model version id).
 */
export const replicateMattingProvider: CutoutProvider = {
  name: 'replicate',
  description: 'Replicate video matting (people cut-out for video) → green-screen video keyed by the built-in chroma key.',
  requires: 'REPLICATE_API_TOKEN, LYNK_REPLICATE_MATTING_VERSION',
  kinds: ['video'],
  async cutout(input, outDir, signal) {
    const token = requireEnv('REPLICATE_API_TOKEN', 'replicate');
    const version = requireEnv('LYNK_REPLICATE_MATTING_VERSION', 'replicate');
    const headers = { Authorization: `Bearer ${token}` };
    // 1. upload the file
    const size = (await stat(input)).size;
    const form = new FormData();
    form.append('content', new Blob([await readFile(input)]), basename(input));
    const up = await fetch('https://api.replicate.com/v1/files', { method: 'POST', headers, body: form, signal });
    if (!up.ok) throw await httpError(up, `Replicate upload (${size} bytes)`);
    const uploaded = (await up.json()) as { urls: { get: string } };
    // 2. start the prediction
    const start = await fetch('https://api.replicate.com/v1/predictions', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version, input: { input_video: uploaded.urls.get, output_type: 'green-screen' } }), signal,
    });
    if (!start.ok) throw await httpError(start, 'Replicate prediction');
    let pred = (await start.json()) as { id: string; status: string; output?: string | string[]; error?: string; urls: { get: string } };
    // 3. poll
    const deadline = Date.now() + 30 * 60_000;
    while (!['succeeded', 'failed', 'canceled'].includes(pred.status)) {
      if (Date.now() > deadline) throw new Error('Replicate matting timed out after 30 minutes.');
      await sleep(3000, undefined, { signal });
      const r = await fetch(pred.urls.get, { headers, signal });
      if (!r.ok) throw await httpError(r, 'Replicate status');
      pred = (await r.json()) as typeof pred;
    }
    if (pred.status !== 'succeeded' || !pred.output) throw new Error(`Replicate matting ${pred.status}: ${pred.error ?? 'no output'}`);
    const url = Array.isArray(pred.output) ? pred.output[0] : pred.output;
    const dl = await fetch(url, { signal });
    if (!dl.ok) throw await httpError(dl, 'Replicate download');
    await mkdir(outDir, { recursive: true });
    const file = join(outDir, `${basename(input, extname(input))}-matte.mp4`);
    await writeFile(file, Buffer.from(await dl.arrayBuffer()));
    return { file, mode: 'greenscreen' };
  },
};

export const CUTOUT_PROVIDERS: Record<string, CutoutProvider> = { removebg: removeBgProvider, replicate: replicateMattingProvider };

/**
 * How long a cut-out may run before it is stopped: an hour, room for uploading a long video, Replicate's
 * own 30 minutes of matting and the download. Closing the project stops it sooner. Tests lower it.
 */
export const cutoutLimits = { ms: 60 * 60_000 };

/**
 * Cut out the subject of a media asset and import the result as a new asset.
 * For green-screen results, `chromaKey` tells you what to put on the clip.
 */
export async function cutoutMedia(store: ProjectStore, mediaId: string, providerName?: string, opts: { source?: string } = {}) {
  const asset = store.project.media.find((m) => m.id === mediaId);
  if (!asset) throw new Error(`Media ${mediaId} not found.`);
  const provider = providerName ? CUTOUT_PROVIDERS[providerName] : Object.values(CUTOUT_PROVIDERS).find((p) => p.kinds.includes(asset.kind));
  if (!provider) throw new Error(`No cut-out provider for ${asset.kind}. Options: ${Object.keys(CUTOUT_PROVIDERS).join(', ')}.`);
  if (!provider.kinds.includes(asset.kind)) throw new Error(`${provider.name} handles ${provider.kinds.join('/')} media, not ${asset.kind}.`);
  const out = await withTimeLimit(store.closeSignal, cutoutLimits.ms, 'The cut-out', (signal) => provider.cutout(store.mediaPath(asset), store.paths.tmp, signal));
  let imported: MediaAsset;
  try {
    // moved into media/ (same disk), so no copy is left in .cache/tmp
    imported = await store.importMedia(out.file, { name: `${asset.name} (cut-out)`, source: opts.source, move: true });
  } finally {
    await rm(out.file, { force: true }).catch(() => undefined);
  }
  return {
    asset: imported,
    chromaKey: out.mode === 'greenscreen' ? { color: '#00ff00', similarity: 0.35, smoothness: 0.08, spill: 0.2 } : undefined,
    hint: out.mode === 'greenscreen'
      ? `Add ${imported.id} as a video clip with "chromaKey": {"color":"#00ff00"} on a track above the background.`
      : `Add ${imported.id} as an image clip; it already has transparency.`,
  };
}
