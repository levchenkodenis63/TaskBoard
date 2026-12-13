import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  contentVersion,
  renderServiceWorker,
  shellAssetUrls,
  shellVersion,
  SW_ASSETS_PLACEHOLDER,
  SW_VERSION_PLACEHOLDER,
} from '../../src/web/pwa/sw-build';

/**
 * PWA-02/PWA-03: allowlist и версия service worker собираются из содержимого.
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

  it('не кэширует /index.html: Cloudflare перенаправляет его на /', () => {
    // Установка SW запрещает редиректы, поэтому ключ оболочки канонический.
    expect(shellAssetUrls(['index.html'])).not.toContain('/index.html');
    expect(shellAssetUrls([])).not.toContain('/index.html');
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
    expect(() =>
      renderServiceWorker('const x = 1;', { version: '0123456789abcdef', assets: [] }),
    ).toThrow();
    expect(() => renderServiceWorker(TEMPLATE, { version: '01234567', assets: [] })).toThrow();
  });
});

describe('PWA-03: версия адресуется содержимым оболочки', () => {
  const base = {
    assets: shellAssetUrls(['index.html', 'assets/index-aaaa.js']),
    html: '<script src="/assets/index-aaaa.js"></script>',
    template: 'self.addEventListener("install", () => {});',
    files: { '/manifest.webmanifest': '{"name":"TaskBoard"}', '/icons/icon-192.png': 'aaaa' },
  };

  it('одинаковое содержимое даёт одну версию', () => {
    expect(shellVersion(base)).toBe(shellVersion(base));
    expect(shellVersion(base)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('изменение только SW-шаблона меняет версию и кэш', () => {
    expect(shellVersion({ ...base, template: `${base.template}\n// fix` })).not.toBe(
      shellVersion(base),
    );
  });

  it('изменение только manifest или иконки меняет версию и кэш', () => {
    const manifestChanged = shellVersion({
      ...base,
      files: { ...base.files, '/manifest.webmanifest': '{"name":"TaskBoard 2"}' },
    });
    const iconChanged = shellVersion({
      ...base,
      files: { ...base.files, '/icons/icon-192.png': 'bbbb' },
    });
    expect(manifestChanged).not.toBe(shellVersion(base));
    expect(iconChanged).not.toBe(shellVersion(base));
    expect(manifestChanged).not.toBe(iconChanged);
  });

  it('изменение сборки JS/CSS или HTML меняет версию', () => {
    const otherAssets = shellAssetUrls(['index.html', 'assets/index-cccc.js']);
    const html = '<script src="/assets/index-cccc.js"></script>';
    expect(shellVersion({ ...base, assets: otherAssets })).not.toBe(shellVersion(base));
    expect(shellVersion({ ...base, html })).not.toBe(shellVersion(base));
  });

  it('contentVersion учитывает границы частей', () => {
    expect(contentVersion(['ab', 'c'])).not.toBe(contentVersion(['a', 'bc']));
    expect(contentVersion([])).toMatch(/^[0-9a-f]{16}$/);
  });
});
