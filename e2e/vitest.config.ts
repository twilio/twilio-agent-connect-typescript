import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The live end-to-end suite: `npm run e2e`. Kept apart from `npm test` (its files
// are `*.e2e.ts`, which the default config doesn't pick up) and from CI: each
// run texts and calls real numbers. See e2e/README.md.
export default defineConfig({
  test: {
    root: fileURLToPath(new URL('..', import.meta.url)),
    include: ['e2e/**/*.e2e.ts'],
    environment: 'node',
    // One example at a time: they all listen on the same port.
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 30_000,
    reporters: ['verbose'],
  },
});
