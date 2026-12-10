import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vitest/config';
import { renderServiceWorker, shellAssetUrls } from './src/web/pwa/sw-build';

const SW_TEMPLATE_URL = new URL('./src/web/pwa/sw.template.js', import.meta.url);

/**
 * Публикует `/sw.js` той же сборки (TSK-010): версия и allowlist оболочки
 * вычисляются из собранного клиентского бандла, поэтому HTML и хешированные
 * ресурсы одного билда всегда совпадают. Dev-сервер SW не отдаёт.
 */
function serviceWorkerAsset(): Plugin {
  return {
    name: 'taskboard-service-worker',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const environment = (this as unknown as { environment?: { name?: string } }).environment;
      const isClientBuild =
        environment?.name === 'client' || Object.hasOwn(bundle, 'index.html');
      if (!isClientBuild) return;

      const template = readFileSync(SW_TEMPLATE_URL, 'utf8');
      const assets = shellAssetUrls(Object.keys(bundle));
      const index = bundle['index.html'];
      const html = index && index.type === 'asset' ? String(index.source) : '';
      const version = createHash('sha256')
        .update(assets.join('\n'))
        .update(html)
        .digest('hex')
        .slice(0, 16);
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: renderServiceWorker(template, { version, assets }),
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  // Vitest запускает только unit-тесты worker/shared: Cloudflare-плагин не нужен.
  plugins: mode === 'test' ? [] : [react(), tailwindcss(), cloudflare(), serviceWorkerAsset()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
}));
