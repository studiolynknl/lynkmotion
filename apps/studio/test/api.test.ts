import { afterEach, describe, expect, it } from 'vitest';
import { api } from '../src/lib/api.ts';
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
