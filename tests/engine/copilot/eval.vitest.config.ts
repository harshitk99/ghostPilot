// Vitest config for the live LLM evals (not run by `pnpm test`). See feedback.eval.ts.
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('../../../src', import.meta.url)) } },
  test: { include: ['tests/engine/**/*.eval.ts'], environment: 'node', root: fileURLToPath(new URL('../../..', import.meta.url)) },
});
