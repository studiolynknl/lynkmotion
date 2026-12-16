import { configDefaults, defineConfig } from 'vitest/config';

/**
 * Files with timing bounds, and the heaviest ones (Chromium and FFmpeg on every core). On a 4-CPU CI
 * runner they starve each other and the rest of the suite, so CI runs them in a step of their own,
 * one file at a time: LYNK_TEST_GROUP=parallel runs every other file side by side, then
 * LYNK_TEST_GROUP=serial runs these. Without LYNK_TEST_GROUP (`pnpm test`) everything runs together.
 */
export const SERIAL_FILES = [
  'packages/engine/test/store.test.ts',
  'packages/engine/test/export.test.ts',
  'apps/desktop/test/app.e2e.test.ts',
  'apps/cli/test/studio.e2e.test.ts',
  'apps/cli/test/assistant-undo-timing.test.ts',
];

const group = process.env.LYNK_TEST_GROUP;
if (group && group !== 'serial' && group !== 'parallel') throw new Error(`LYNK_TEST_GROUP is "${group}": use serial or parallel`);

export default defineConfig({
  test: {
    include: group === 'serial' ? SERIAL_FILES : ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    exclude: [...configDefaults.exclude, ...(group === 'parallel' ? SERIAL_FILES : [])],
    fileParallelism: group !== 'serial',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: 'forks',
    // Face detection starts Chromium on every import; tests that need it ask for it explicitly.
    env: { LYNK_FACES: '0' },
    // after each file, name the FFmpeg and Chromium processes it left running
    setupFiles: ['packages/engine/test/leftovers.ts'],
  },
});
