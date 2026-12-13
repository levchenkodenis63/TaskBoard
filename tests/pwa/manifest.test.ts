import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * PWA-01: manifest и иконки установки TaskBoard.
 * Проверяются поля, размеры/назначения иконок и ссылки публичной оболочки.
 */

const ROOT = process.cwd();
const MANIFEST_PATH = `${ROOT}/public/manifest.webmanifest`;
const INDEX_PATH = `${ROOT}/index.html`;
const HEADERS_PATH = `${ROOT}/public/_headers`;
const PUBLIC_DIR = `${ROOT}/public`;

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

interface WebManifest {
  id: string;
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  theme_color: string;
  background_color: string;
  icons: ManifestIcon[];
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as WebManifest;

function pngSize(relativePath: string): { width: number; height: number } {
  const bytes = readFileSync(`${PUBLIC_DIR}/${relativePath.replace(/^\//, '')}`);
  expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  // IHDR: length(4) + type(4) + width(4) + height(4)
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function sizeOf(icon: ManifestIcon): { width: number; height: number } {
  const [width, height] = icon.sizes.split('x').map(Number);
  return { width: width ?? 0, height: height ?? 0 };
}

describe('PWA-01: manifest установки', () => {
  it('содержит согласованные поля запуска на корне приложения', () => {
    expect(manifest.id).toBe('/');
    expect(manifest.name).toBe('TaskBoard');
    expect(manifest.short_name).toBe('TaskBoard');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('стартует без параметров авторизации и query', () => {
    expect(manifest.start_url).not.toContain('?');
    expect(manifest.start_url).not.toContain('#');
    expect(manifest.start_url).not.toContain('auth');
    expect(manifest.start_url).not.toContain('initData');
    expect(manifest.scope).not.toContain('?');
  });

  it('объявляет PNG 192 и 512 для обычного использования', () => {
    const any = manifest.icons.filter((icon) => (icon.purpose ?? 'any') === 'any');
    const sizes = any.map((icon) => icon.sizes).sort();
    expect(sizes).toEqual(['192x192', '512x512']);
    for (const icon of any) {
      expect(icon.type).toBe('image/png');
      expect(icon.src.startsWith('/icons/')).toBe(true);
      const expected = sizeOf(icon);
      expect(pngSize(icon.src)).toEqual(expected);
    }
  });

  it('maskable иконка совпадает с объявленным размером и лежит в public/icons', () => {
    const maskable = manifest.icons.filter((icon) => icon.purpose === 'maskable');
    expect(maskable).toHaveLength(1);
    const icon = maskable[0];
    expect(icon?.src).toBe('/icons/icon-maskable-512.png');
    expect(icon?.sizes).toBe('512x512');
    expect(pngSize(icon?.src ?? '')).toEqual({ width: 512, height: 512 });
  });

  it('иконка Apple 180 px существует и объявлена в HTML', () => {
    expect(pngSize('/icons/apple-touch-icon-180.png')).toEqual({ width: 180, height: 180 });
    const html = readFileSync(INDEX_PATH, 'utf8');
    expect(html).toContain('rel="apple-touch-icon"');
    expect(html).toContain('/icons/apple-touch-icon-180.png');
  });
});

describe('PWA-01: публичная оболочка в HTML', () => {
  const html = readFileSync(INDEX_PATH, 'utf8');

  it('подключает manifest, theme-color и standalone-метаданные', () => {
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('name="theme-color"');
    expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(html).toContain('name="apple-mobile-web-app-title" content="TaskBoard"');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('viewport-fit=cover');
  });

  it('не содержит параметров авторизации и токенов', () => {
    expect(html.toLowerCase()).not.toContain('initdata');
    expect(html.toLowerCase()).not.toContain('token');
    expect(html).not.toContain('auth');
  });
});

describe('PWA-01/PWA-02: заголовки публичных файлов', () => {
  const headers = readFileSync(HEADERS_PATH, 'utf8');

  it('SW и manifest ревалидируются', () => {
    expect(headers).toMatch(/\/sw\.js[\s\S]*?Cache-Control: no-cache/);
    expect(headers).toMatch(/\/manifest\.webmanifest[\s\S]*?Cache-Control: no-cache/);
  });

  it('хешированные assets кэшируются как неизменяемые', () => {
    expect(headers).toMatch(/\/assets\/\*[\s\S]*?immutable/);
  });
});
