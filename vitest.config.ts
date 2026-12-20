import { fileURLToPath, URL } from 'node:url';

import { defineConfig } from 'vitest/config';

// Vitest runs server and shared tests in Node. The @shared/* alias mirrors
// the tsconfig paths and the Vite alias so imports resolve identically
// everywhere.
export default defineConfig({
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('./shared/src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: [
      'server/**/*.test.ts',
      'shared/**/*.test.ts',
      'client/**/*.test.{ts,tsx}',
      'scripts/**/*.test.ts',
      'scripts/**/*.test.mjs',
    ],
  },
});
