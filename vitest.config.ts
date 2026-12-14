import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: 'forks',
    // Face detection starts Chromium on every import; tests that need it ask for it explicitly.
    env: { LYNK_FACES: '0' },
  },
});
