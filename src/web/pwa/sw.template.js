/*
 * Service worker TaskBoard (TSK-010).
 *
 * Шаблон сборки: vite.config.ts подставляет версию текущей сборки и явный
 * allowlist публичных файлов оболочки. В Cache Storage попадает только
 * публичная оболочка: HTML, manifest, иконки и хешированные JS/CSS этой
 * сборки. API, авторизация, Telegram webhook, запросы записи, внешние URL,
 * редиректы и ответы с параметрами ссылок проходят мимо Cache Storage.
 * Приватные данные задач и проектов на диск не сохраняются.
 */

'use strict';

const BUILD = '__TASKBOARD_SW_BUILD__';
const SHELL_FILES = __TASKBOARD_SW_ASSETS__;

const CACHE_PREFIX = 'taskboard-shell-';
const CACHE_NAME = CACHE_PREFIX + BUILD;
const SHELL = new Set(SHELL_FILES);
const SERVICE_PREFIXES = ['/api', '/auth', '/telegram'];

function hasPrefix(pathname, prefixes) {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'));
}

function isServicePath(pathname) {
  return hasPrefix(pathname, SERVICE_PREFIXES);
}

/** Ожидаемые типы публичных файлов: по ним проверяется ответ перед кэшем. */
function expectedContentTypes(pathname) {
  if (pathname === '/' || pathname.endsWith('.html')) return ['text/html'];
  if (pathname.endsWith('.js')) return ['javascript'];
  if (pathname.endsWith('.css')) return ['text/css'];
  if (pathname.endsWith('.png')) return ['image/png'];
  if (pathname.endsWith('.webmanifest')) return ['application/manifest+json', 'application/json'];
  return [];
}

function hasExpectedType(pathname, response) {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.length === 0) return false;
  return expectedContentTypes(pathname).some((type) => contentType.includes(type));
}

function isUsableResponse(pathname, response) {
  return (
    Boolean(response) &&
    response.status === 200 &&
    response.type === 'basic' &&
    response.redirected !== true &&
    hasExpectedType(pathname, response)
  );
}

/**
 * Полная подготовка новой версии. Пока набор не собран целиком, установка
 * падает и рабочая версия продолжает обслуживать приложение.
 */
async function prepareShell() {
  const cache = await caches.open(CACHE_NAME);
  try {
    for (const pathname of SHELL_FILES) {
      const response = await fetch(pathname, {
        credentials: 'omit',
        cache: 'reload',
        redirect: 'error',
      });
      if (!isUsableResponse(pathname, response)) {
        throw new Error('TaskBoard shell: unexpected response for ' + pathname);
      }
      await cache.put(pathname, response);
    }
  } catch {
    // Неполная установка не оставляет половину набора: версия удаляется, старая живёт.
    await caches.delete(CACHE_NAME);
    throw new Error('TaskBoard shell: установка версии не завершена');
  }
}

/**
 * Активация только после подготовки полного набора. Новая версия забирает
 * управление без принудительной перезагрузки открытых страниц, поэтому
 * редактор с черновиком не перезагружается. Устаревшие кэши TaskBoard
 * удаляются здесь, когда старых клиентов уже нет; чужие кэши сохраняются.
 */
async function purgeOldShells() {
  const names = await caches.keys();
  await Promise.all(
    names
      .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
      .map((name) => caches.delete(name)),
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(prepareShell());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(purgeOldShells());
});

/**
 * HTML навигации ревалидируется в сети, офлайн отдаётся сохранённая оболочка.
 * Ответ навигации не кэшируется, поэтому URL задачи и query не попадают на диск.
 */
async function navigationResponse(request) {
  try {
    const response = await fetch(request);
    if (response) return response;
  } catch {
    // Нет сети: ниже публичная оболочка.
  }
  const cache = await caches.open(CACHE_NAME);
  const shell = await cache.match('/index.html');
  if (shell) return shell;
  return new Response(
    '<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>TaskBoard</title></head>' +
      '<body><p role="status">Нет сети. Откройте TaskBoard после восстановления соединения.</p></body></html>',
    {
      status: 503,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    },
  );
}

/** Хешированные файлы этой сборки: только точный публичный путь без query. */
async function cachedShellFile(pathname) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(pathname);
  if (cached) return cached;
  try {
    const response = await fetch(pathname, { credentials: 'omit' });
    if (isUsableResponse(pathname, response)) {
      await cache.put(pathname, response.clone());
    }
    return response;
  } catch {
    return new Response('', { status: 504, statusText: 'Offline' });
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (!request || request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (isServicePath(url.pathname)) return;
  if (request.mode === 'navigate') {
    event.respondWith(navigationResponse(request));
    return;
  }
  if (url.search.length === 0 && SHELL.has(url.pathname)) {
    event.respondWith(cachedShellFile(url.pathname));
  }
});
