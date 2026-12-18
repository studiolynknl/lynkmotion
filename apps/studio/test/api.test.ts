import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, connectEvents } from '../src/lib/api.ts';
import { setLang } from '../src/strings/index.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; setLang('nl'); });

describe('api.upload', () => {
  it('says that the upload failed in her language when the server gives no message', async () => {
    globalThis.fetch = (async () => new Response('<html>too large</html>', { status: 413 })) as typeof fetch;
    const file = new File(['x'], 'clip.mp4');
    await expect(api.upload(file)).rejects.toThrow('Uploaden mislukt (HTTP 413)');
    setLang('en');
    await expect(api.upload(file)).rejects.toThrow('Upload failed (HTTP 413)');
  });

  it('keeps the server message when there is one', async () => {
    globalThis.fetch = (async () => Response.json({ ok: false, error: { message: 'Upload is larger than 16 GB.' } }, { status: 500 })) as typeof fetch;
    await expect(api.upload(new File(['x'], 'clip.mp4'))).rejects.toThrow('Upload is larger than 16 GB.');
  });
});

describe('connectEvents', () => {
  /** A socket that never connects: each one made is kept, so the test can close it as the network would. */
  class FakeSocket {
    static made: FakeSocket[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((m: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(readonly url: string) { FakeSocket.made.push(this); }
    close() { this.onclose?.(); }
  }

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); FakeSocket.made = []; });

  it('stopping during the back-off opens no socket afterwards', () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:1' });
    const stop = connectEvents(() => undefined, () => undefined);
    expect(FakeSocket.made.length).toBe(1);
    // the connection drops: a new one is due after the back-off
    FakeSocket.made[0].onclose?.();
    stop();
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.made.length).toBe(1);
  });
});
