/**
 * Сборка публичного service worker (TSK-010).
 *
 * Единый allowlist оболочки для vite.config.ts и тестов: только публичные
 * same-origin файлы этой сборки. Шаблон лежит в `sw.template.js`; сборка
 * подставляет в него версию и список файлов.
 */

/**
 * Канонические публичные URL оболочки. `/index.html` намеренно отсутствует:
 * Cloudflare Static Assets перенаправляет его на `/`, а установка SW запрещает
 * редиректы, поэтому ключ офлайн-оболочки — `/`.
 */
export const SHELL_PUBLIC_FILES = [
  '/',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon-180.png',
] as const;

export const SW_VERSION_PLACEHOLDER = '__TASKBOARD_SW_BUILD__';
export const SW_ASSETS_PLACEHOLDER = '__TASKBOARD_SW_ASSETS__';

/** Хешированные JS/CSS текущей сборки; прочие артефакты в оболочку не входят. */
const HASHED_ASSET = /\.(?:js|css)$/;
/** Сам скрипт SW и карта исходников не кэшируются как оболочка. */
const EXCLUDED_FILES = new Set(['sw.js']);

/**
 * Allowlist оболочки: публичные файлы приложения + хешированные JS/CSS
 * собранного клиента. Список фиксирован, поэтому произвольные URL, query и
 * приватные ответы в Cache Storage не попадают.
 */
export function shellAssetUrls(fileNames: readonly string[]): string[] {
  const urls = new Set<string>(SHELL_PUBLIC_FILES);
  for (const fileName of fileNames) {
    const normalized = fileName.replace(/^\/+/, '');
    if (normalized.length === 0) continue;
    if (normalized.includes('..') || normalized.includes('?') || normalized.includes('#')) continue;
    if (EXCLUDED_FILES.has(normalized)) continue;
    if (!HASHED_ASSET.test(normalized)) continue;
    urls.add(`/${normalized}`);
  }
  return [...urls].sort();
}

/**
 * Версия сборки оболочки: меняется при изменении любого её содержимого —
 * SW-шаблона, HTML, manifest, иконок и имён собранных JS/CSS. Поэтому
 * неудачная установка B пишет и удаляет только собственный кэш, а рабочий
 * кэш A остаётся нетронутым. Хеш не криптографический: 64-битный FNV-1a.
 */
export function contentVersion(parts: readonly string[]): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const part of parts) {
    // Разделитель исключает склейку соседних частей в одинаковую строку.
    for (const char of `${part}\u0000`) {
      hash ^= BigInt(char.codePointAt(0) ?? 0);
      hash = (hash * prime) & mask;
    }
  }
  return hash.toString(16).padStart(16, '0');
}

export interface ServiceWorkerBuild {
  /** Hex-хеш сборки: имя кэша и версия оболочки. */
  readonly version: string;
  /** Точные публичные пути, которые кэшируются. */
  readonly assets: readonly string[];
}

/**
 * Версия публичной оболочки из содержимого сборки. `files` — содержимое
 * публичных файлов (manifest, иконки), `template` — исходник SW.
 */
export function shellVersion(input: {
  assets: readonly string[];
  html: string;
  template: string;
  files: Readonly<Record<string, string>>;
}): string {
  const files = Object.keys(input.files)
    .sort()
    .map((name) => `${name}=${input.files[name] ?? ''}`);
  return contentVersion([...input.assets, input.html, input.template, ...files]);
}

/**
 * Подстановка версии и allowlist в шаблон. Плейсхолдеры обязательны: сборка
 * не должна выпустить SW без версии или со старым набором файлов.
 */
export function renderServiceWorker(template: string, build: ServiceWorkerBuild): string {
  if (!/^[0-9a-f]{16}$/.test(build.version)) {
    throw new Error('Версия service worker: ожидается 16 hex-символов сборки');
  }
  if (!template.includes(SW_VERSION_PLACEHOLDER)) {
    throw new Error('Шаблон service worker: нет плейсхолдера версии');
  }
  if (!template.includes(SW_ASSETS_PLACEHOLDER)) {
    throw new Error('Шаблон service worker: нет плейсхолдера файлов оболочки');
  }
  return template
    .replace(SW_VERSION_PLACEHOLDER, build.version)
    .replace(SW_ASSETS_PLACEHOLDER, JSON.stringify(build.assets, null, 2));
}
