import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  // Vitest запускает только unit-тесты worker/shared: Cloudflare-плагин не нужен.
  plugins: mode === 'test' ? [] : [react(), tailwindcss(), cloudflare()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
}));
