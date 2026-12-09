import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * The root vitest config only includes `packages/*`, so the app keeps its own
 * config for everything under `lib/` (UI helpers and the pipeline). Run it with:
 *
 *   npx vitest run --config apps/extension/vitest.config.ts
 *
 * The workspace packages export TypeScript sources, so vitest transforms them
 * directly; no build step and no browser APIs are needed: ports, the inference
 * host and the engine worker are injected fakes.
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    environment: 'node',
    include: ['lib/**/*.test.ts'],
    passWithNoTests: false,
  },
});
