import { fileURLToPath, URL } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// Vite configuration for the ChatDS client.
// - root is client/ so index.html and src/ live there
// - @shared/* alias mirrors the tsconfig paths used by the server and Vitest
// - /api is proxied to the Express server during dev and preview
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiPort = process.env.PORT ?? env.PORT ?? '3000';
  const apiTarget = `http://127.0.0.1:${apiPort}`;

  return {
    root: 'client',
    plugins: [react()],
    resolve: {
      alias: {
        '@shared': fileURLToPath(new URL('./shared/src', import.meta.url)),
      },
    },
    server: {
      port: 5173,
      proxy: {
        '/api': { target: apiTarget },
      },
    },
    preview: {
      port: 4173,
      proxy: {
        '/api': { target: apiTarget },
      },
    },
    build: {
      outDir: fileURLToPath(new URL('./dist/client', import.meta.url)),
      emptyOutDir: true,
    },
  };
});
