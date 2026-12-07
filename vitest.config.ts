import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Sets the env the service reads at load time; see test/setup-env.ts.
    setupFiles: ['test/setup-env.ts'],
  },
  resolve: {
    alias: {
      mu: fileURLToPath(new URL('./test/mu-stub.ts', import.meta.url)),
    },
  },
});
