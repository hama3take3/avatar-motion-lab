import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  server: { host: '127.0.0.1', port: 5173, strictPort: false },
  build: {
    target: 'es2022', chunkSizeWarningLimit: 900,
    // two pages: the experimenter app and the Participant View window (no GUI)
    rollupOptions: { input: { main: resolve(__dirname, 'index.html'), participant: resolve(__dirname, 'participant.html') } },
  },
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
});
