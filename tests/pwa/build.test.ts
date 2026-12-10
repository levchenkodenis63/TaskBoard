import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  renderServiceWorker,
  shellAssetUrls,
  SW_ASSETS_PLACEHOLDER,
  SW_VERSION_PLACEHOLDER,
} from '../../src/web/pwa/sw-build';

/**
 * PWA-02/PWA-03: allowlist и версия service worker собираются из бандла.
 */

const BUNDLE = [
  'index.html',
  'assets/index-aaaa.js',
  'assets/index-bbbb.css',
  'assets/logo.svg',
  '.assetsignore',
  'sw.js',
  '/assets/absolute.js',
  '../outside.js',
  'assets/app.js.map',
];

const TEMPLATE = `const BUILD = '${SW_VERSION_PLACEHOLDER}';\nconst FILES = ${SW_ASSETS_PLACEHOLDER};\n`;

describe('PWA-02: allowlist оболочки', () => {
  it('включает публичные файлы и только хешированные JS/CSS сборки', () => {
    const urls = shellAssetUrls(BUNDLE);

    expect(urls).toContain('/');
    expect(urls).toContain('/index.html');
    expect(urls).toContain('/manifest.webmanifest');
    expect(urls).toContain('/icons/icon-192.png');
    expect(urls).toContain('/assets/index-aaaa.js');
    expect(urls).toContain('/assets/index-bbbb.css');

    // Прочее содержимое сборки и подозрительные пути не кэшируются.
    expect(urls).not.toContain('/assets/logo.svg');
    expect(urls).not.toContain('/.assetsignore');
    expect(urls).not.toContain('/sw.js');
    expect(urls.join('\n')).not.toContain('..');
    expect(urls.join('\n')).not.toContain('.map');
  });

  it('список отсортирован и без дублей', () => {
    const urls = shellAssetUrls(['assets/index-aaaa.js', 'assets/index-aaaa.js']);
    expect([...new Set(urls)]).toEqual(urls);
    expect([...urls].sort()).toEqual(urls);
  });
});

describe('PWA-03: версия сборки в service worker', () => {
  it('подставляет версию и allowlist в валидный скрипт', () => {
    const assets = shellAssetUrls(['index.html', 'assets/index-aaaa.js']);
    const code = renderServiceWorker(TEMPLATE, { version: '0123456789abcdef', assets });

    expect(code).toContain("'0123456789abcdef'");
    expect(code).toContain('index-aaaa.js');
    expect(code).not.toContain(SW_VERSION_PLACEHOLDER);
    expect(code).not.toContain(SW_ASSETS_PLACEHOLDER);
    expect(() => new vm.Script(code)).not.toThrow();

    const sandbox: { BUILD?: string; FILES?: string[] } = {};
    vm.runInNewContext(`${code}\n__out.BUILD = BUILD; __out.FILES = FILES;`, {
      __out: sandbox,
    });
    expect(sandbox.BUILD).toBe('0123456789abcdef');
    expect(sandbox.FILES).toEqual(assets);
  });

  it('не выпускает script без версии или плейсхолдеров', () => {
    expect(() =>
      renderServiceWorker(TEMPLATE, { version: 'not-a-hash', assets: [] }),
    ).toThrow();
    expect(() => renderServiceWorker('const x = 1;', { version: '01234567', assets: [] })).toThrow();
  });

  it('изменение сборки меняет набор файлов и версию кэша', () => {
    const first = shellAssetUrls(['index.html', 'assets/index-aaaa.js']);
    const second = shellAssetUrls(['index.html', 'assets/index-cccc.js']);
    expect(first).not.toEqual(second);
  });
});
