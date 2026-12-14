import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from './fixtures.ts';

const FIXTURES = resolve(import.meta.dirname, 'fixtures.ts');

function build(cache: string): Promise<{ code: number | null; stderr: string }> {
  return new Promise((done) => {
    const script = `import(${JSON.stringify(pathToFileURL(FIXTURES).href)}).then((f) => { f.testMedia(); f.rotatedVfrVideo(); })`;
    const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], { env: { ...process.env, LYNK_TEST_MEDIA: cache } });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => done({ code, stderr }));
  });
}

describe('test media', () => {
  it('can be built by several test processes at once (CI starts them in parallel)', async () => {
    const cache = join(tempDir(), 'media');
    const runs = await Promise.all(Array.from({ length: 6 }, () => build(cache)));
    for (const r of runs) expect(r.stderr).toBe('');
    expect(runs.map((r) => r.code)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
