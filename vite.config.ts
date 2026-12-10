import { readFileSync } from 'node:fs';
import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vitest/config';
import {
  renderServiceWorker,
  shellAssetUrls,
  shellVersion,
  SHELL_PUBLIC_FILES,
} from './src/web/pwa/sw-build';

const ROOT = new URL('./', import.meta.url);
const SW_TEMPLATE_URL = new URL('./src/web/pwa/sw.template.js', import.meta.url);

/**
 * Публичные файлы оболочки, содержимое которых входит в версию. Изменение
 * только SW, manifest или иконки даёт новую версию и отдельный кэш.
 */
function shellFileContents(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const pathname of SHELL_PUBLIC_FILES) {
    if (pathname === '/') continue;
    files[pathname] = readFileSync(new URL(`./public${pathname}`, ROOT)).toString('base64');
  }
  return files;
}

/**
 * Публикует `/sw.js` той же сборки (TSK-010): версия и allowlist оболочки
 * вычисляются из собранного клиентского бандла и содержимого публичных файлов,
 * поэтому HTML и хешированные ресурсы одного билда всегда совпадают, а кэш
 * адресуется содержимым. Dev-сервер SW не отдаёт.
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
      const version = shellVersion({
        assets,
        html,
        template,
        files: shellFileContents(),
      });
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
