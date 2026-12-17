import { describe, expect, it } from 'vitest';
import type { AudioClip, VideoClip } from '@lynkmotion/core';
import { denoisedUrl, denoiseRoute } from '../src/preview/denoiseRoute.ts';
import { onEvent, useStudio } from '../src/lib/store.ts';

const clip = (type: 'audio' | 'video', denoise?: boolean) => ({ type, mediaId: 'm1', ...(denoise !== undefined ? { denoise } : {}) }) as unknown as AudioClip | VideoClip;

describe('denoiseRoute', () => {
  it('plays the original audio unless the clip asks for it and the file is ready', () => {
    expect(denoiseRoute(clip('audio'), new Set(['m1']))).toBe('source');
    expect(denoiseRoute(clip('audio', false), new Set(['m1']))).toBe('source');
    expect(denoiseRoute(clip('audio', true), new Set())).toBe('source');
    expect(denoiseRoute(clip('video', true), new Set(['other']))).toBe('source');
  });

  it('swaps the source of an audio clip, and gives a video clip an extra audio slot', () => {
    expect(denoiseRoute(clip('audio', true), new Set(['m1']))).toBe('swap');
    expect(denoiseRoute(clip('video', true), new Set(['m1']))).toBe('extra');
    expect(denoisedUrl('m1')).toBe('/cache/denoised/m1.m4a');
  });
});

describe('denoise events', () => {
  it('tracks the media whose cleaned file is ready, and drops it on an error', () => {
    useStudio.setState({ denoised: [] });
    onEvent({ type: 'denoise', mediaId: 'm1', status: 'running' });
    expect(useStudio.getState().denoised).toEqual([]);
    onEvent({ type: 'denoise', mediaId: 'm1', status: 'done' });
    expect(useStudio.getState().denoised).toEqual(['m1']);
    onEvent({ type: 'denoise', mediaId: 'm1', status: 'error', error: 'x' });
    expect(useStudio.getState().denoised).toEqual([]);
  });
});
