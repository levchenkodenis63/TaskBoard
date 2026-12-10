import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { renderServiceWorker, shellAssetUrls } from '../../src/web/pwa/sw-build';

/**
 * PWA-02/PWA-03: правила service worker без браузера.
 * Шаблон исполняется в изолированном контексте с поддельными caches/fetch:
 * проверяются allowlist кэша, неполная установка, активация и обработка fetch.
 */

const TEMPLATE = readFileSync(`${process.cwd()}/src/web/pwa/sw.template.js`, 'utf8');
const ORIGIN = 'https://taskboard.example';
const VERSION = '0123456789abcdef';
const ASSETS = shellAssetUrls([
  'index.html',
  'assets/index-aaaa.js',
  'assets/index-bbbb.css',
  '.assetsignore',
]);

interface FakeResponseInit {
  status?: number;
  type?: string;
  redirected?: boolean;
  headers?: Record<string, string>;
}

class FakeResponse {
  readonly body: string;
  readonly status: number;
  readonly type: string;
  readonly redirected: boolean;
  private readonly values: Record<string, string>;

  constructor(body = '', init: FakeResponseInit = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.type = init.type ?? 'basic';
    this.redirected = init.redirected ?? false;
    this.values = { ...(init.headers ?? {}) };
  }

  get headers(): { get(name: string): string | null } {
    return {
      get: (name: string) => this.values[name.toLowerCase()] ?? null,
    };
  }

  async text(): Promise<string> {
    return this.body;
  }

  clone(): FakeResponse {
    return new FakeResponse(this.body, {
      status: this.status,
      type: this.type,
      redirected: this.redirected,
      headers: this.values,
    });
  }
}

interface FakeCache {
  readonly entries: Map<string, FakeResponse>;
}

class FakeCaches {
  readonly stores = new Map<string, FakeCache>();

  constructor(initial: Record<string, Record<string, string>> = {}) {
    for (const [name, entries] of Object.entries(initial)) {
      const cache: FakeCache = { entries: new Map() };
      for (const [url, body] of Object.entries(entries)) {
        cache.entries.set(url, new FakeResponse(body, { headers: { 'content-type': 'text/html' } }));
      }
      this.stores.set(name, cache);
    }
  }

  async open(name: string): Promise<{
    put(key: string, value: FakeResponse): Promise<void>;
    match(key: string): Promise<FakeResponse | undefined>;
  }> {
    let cache = this.stores.get(name);
    if (!cache) {
      cache = { entries: new Map() };
      this.stores.set(name, cache);
    }
    const target = cache;
    return {
      put: async (key, value) => {
        target.entries.set(key, value);
      },
      match: async (key) => target.entries.get(key),
    };
  }

  async keys(): Promise<string[]> {
    return [...this.stores.keys()];
  }

  async has(name: string): Promise<boolean> {
    return this.stores.has(name);
  }

  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }

  entries(name: string): Map<string, FakeResponse> | undefined {
    return this.stores.get(name)?.entries;
  }
}

interface FetchCall {
  readonly url: string;
  readonly credentials: string | undefined;
  readonly cache: string | undefined;
  readonly redirect: string | undefined;
}

interface ScriptedFile {
  status?: number;
  type?: string;
  redirected?: boolean;
  contentType?: string;
}

interface ServiceWorkerOptions {
  version?: string;
  assets?: string[];
  files?: Record<string, ScriptedFile>;
  bodies?: Record<string, string>;
  caches?: FakeCaches;
  offline?: boolean;
}

function contentTypeFor(url: string): string {
  if (url === '/' || url.endsWith('.html')) return 'text/html; charset=utf-8';
  if (url.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (url.endsWith('.css')) return 'text/css; charset=utf-8';
  if (url.endsWith('.png')) return 'image/png';
  if (url.endsWith('.webmanifest')) return 'application/manifest+json';
  return 'application/octet-stream';
}

function createServiceWorker(options: ServiceWorkerOptions = {}) {
  const assets = options.assets ?? ASSETS;
  const version = options.version ?? VERSION;
  const files = options.files ?? {};
  const caches = options.caches ?? new FakeCaches();
  const fetchCalls: FetchCall[] = [];
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();

  const fakeFetch = async (
    input: string | { url: string },
    init: { credentials?: string; cache?: string; redirect?: string } = {},
  ): Promise<FakeResponse> => {
    const url = typeof input === 'string' ? input : input.url;
    fetchCalls.push({
      url,
      credentials: init.credentials,
      cache: init.cache,
      redirect: init.redirect,
    });
    if (options.offline) throw new TypeError('Failed to fetch');
    const file = files[url] ?? {};
    return new FakeResponse(options.bodies?.[url] ?? `body:${url}`, {
      status: file.status ?? 200,
      type: file.type ?? 'basic',
      redirected: file.redirected ?? false,
      headers: { 'content-type': file.contentType ?? contentTypeFor(url) },
    });
  };

  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
      listeners.set(type, listener);
    },
  };

  const code = renderServiceWorker(TEMPLATE, { version, assets });
  vm.runInNewContext(
    code,
    { self, caches, fetch: fakeFetch, URL, Response: FakeResponse, console },
    { filename: 'sw.js' },
  );

  const runLifecycle = (type: string): Promise<void> => {
    const listener = listeners.get(type);
    if (!listener) throw new Error(`Нет listener ${type}`);
    let waited: Promise<unknown> | undefined;
    listener({ waitUntil: (promise: Promise<unknown>) => (waited = promise) });
    if (!waited) throw new Error(`waitUntil не вызван в ${type}`);
    return (waited as Promise<unknown>).then(() => undefined);
  };

  const dispatch = (
    request: { method?: string; mode?: string; url: string },
  ): { handled: boolean; response?: Promise<FakeResponse> } => {
    const listener = listeners.get('fetch');
    if (!listener) throw new Error('Нет listener fetch');
    let response: Promise<FakeResponse> | undefined;
    listener({
      request: {
        method: request.method ?? 'GET',
        mode: request.mode ?? 'cors',
        url: request.url,
      },
      respondWith: (promise: Promise<FakeResponse>) => (response = promise),
    });
    return response ? { handled: true, response } : { handled: false };
  };

  return {
    caches,
    fetchCalls,
    cacheName: `taskboard-shell-${version}`,
    install: () => runLifecycle('install'),
    activate: () => runLifecycle('activate'),
    dispatch,
  };
}

describe('PWA-02: установка версии оболочки', () => {
  it('кэширует только allowlist сборки, без учётных данных и query', async () => {
    const sw = createServiceWorker();
    await sw.install();

    const cached = [...(sw.caches.entries(sw.cacheName)?.keys() ?? [])].sort();
    expect(cached).toEqual([...ASSETS].sort());
    expect(cached).toContain('/');
    // /index.html Cloudflare перенаправляет на /: в предкэше его быть не может.
    expect(cached).not.toContain('/index.html');
    expect(cached).not.toContain('/assets/index-aaaa.js.map');
    expect(cached.some((path) => path.includes('?'))).toBe(false);
    expect(sw.fetchCalls.map((call) => call.url).sort()).toEqual([...ASSETS].sort());
    expect(sw.fetchCalls.map((call) => call.url)).not.toContain('/index.html');
    for (const call of sw.fetchCalls) {
      expect(call.credentials).toBe('omit');
      expect(call.cache).toBe('reload');
      expect(call.redirect).toBe('error');
    }
  });

  it('неполная установка B не активируется и сохраняет рабочую A', async () => {
    const caches = new FakeCaches({ 'taskboard-shell-old': { '/': 'shell-A' } });
    const sw = createServiceWorker({
      caches,
      files: { '/assets/index-bbbb.css': { status: 500 } },
    });

    await expect(sw.install()).rejects.toThrow();
    expect(await caches.keys()).toEqual(['taskboard-shell-old']);
    expect(caches.entries('taskboard-shell-old')?.get('/')?.body).toBe('shell-A');
    expect(caches.entries(sw.cacheName)).toBeUndefined();
  });

  it('существующая готовая версия переиспользуется и не удаляется при сбое', async () => {
    // Версия адресуется содержимым: кэш с тем же ключом уже полный.
    const caches = new FakeCaches({ 'taskboard-shell-0123456789abcdef': { '/': 'shell-A' } });
    const sw = createServiceWorker({
      caches,
      files: { '/assets/index-bbbb.css': { status: 500 } },
    });

    await expect(sw.install()).resolves.toBeUndefined();
    expect(caches.entries(sw.cacheName)?.get('/')?.body).toBe('shell-A');
  });

  it('отклоняет редирект, opaque-ответ и неверный тип содержимого', async () => {
    const cases: Array<{ files: Record<string, ScriptedFile> }> = [
      { files: { '/': { redirected: true } } },
      { files: { '/': { type: 'opaque' } } },
      { files: { '/assets/index-aaaa.js': { contentType: 'text/html' } } },
    ];
    for (const testCase of cases) {
      const sw = createServiceWorker({ files: testCase.files });
      await expect(sw.install()).rejects.toThrow();
      expect(sw.caches.entries(sw.cacheName)).toBeUndefined();
    }
  });

  it('новая сборка получает отдельный кэш и не смешивает версии', async () => {
    const caches = new FakeCaches();
    const first = createServiceWorker({ caches, version: 'aaaaaaaaaaaaaaaa' });
    await first.install();
    const second = createServiceWorker({ caches, version: 'bbbbbbbbbbbbbbbb' });
    await second.install();

    expect([...(await caches.keys())].sort()).toEqual([
      'taskboard-shell-aaaaaaaaaaaaaaaa',
      'taskboard-shell-bbbbbbbbbbbbbbbb',
    ]);
    expect(caches.entries('taskboard-shell-aaaaaaaaaaaaaaaa')?.size).toBe(ASSETS.length);
    expect(caches.entries('taskboard-shell-bbbbbbbbbbbbbbbb')?.size).toBe(ASSETS.length);
  });
});

describe('PWA-02/PWA-03: активация', () => {
  it('удаляет устаревшие кэши TaskBoard и сохраняет чужие', async () => {
    const caches = new FakeCaches({
      'taskboard-shell-old': { '/': 'shell-A' },
      'third-party-app': { '/': 'foreign' },
    });
    const sw = createServiceWorker({ caches });
    await sw.install();
    await sw.activate();

    expect([...(await caches.keys())].sort()).toEqual(
      ['taskboard-shell-0123456789abcdef', 'third-party-app'].sort(),
    );
    expect(caches.entries('third-party-app')?.get('/')?.body).toBe('foreign');
  });
});

describe('PWA-02: правила fetch', () => {
  it('пропускает мимо Cache Storage сервисные маршруты, запись и внешние URL', async () => {
    const sw = createServiceWorker();
    await sw.install();
    const skipped = [
      { url: `${ORIGIN}/api/v1/tasks?view=board` },
      { url: `${ORIGIN}/api/v1/me` },
      { url: `${ORIGIN}/auth/telegram/start` },
      { url: `${ORIGIN}/telegram/webhook` },
      { url: 'https://other.example/icon.png' },
      { url: `${ORIGIN}/api/v1/tasks`, method: 'POST' },
      { url: `${ORIGIN}/tasks/0f8fad5b-d9cb-469f-a165-70867728950e` },
      { url: `${ORIGIN}/icons/icon-192.png?v=2` },
      { url: `${ORIGIN}/assets/index-aaaa.js?cache-bust` },
    ];
    for (const request of skipped) {
      expect(sw.dispatch(request).handled).toBe(false);
    }
  });

  it('навигация идёт в сеть, а офлайн отдаёт оболочку без записи URL задачи', async () => {
    const taskPath = '/tasks/0f8fad5b-d9cb-469f-a165-70867728950e';
    const taskUrl = `${ORIGIN}${taskPath}`;

    const online = createServiceWorker();
    await online.install();
    const network = online.dispatch({ url: taskUrl, mode: 'navigate' });
    expect(network.handled).toBe(true);
    expect((await network.response)?.body).toBe(`body:${taskUrl}`);
    expect([...(online.caches.entries(online.cacheName)?.keys() ?? [])]).not.toContain(taskPath);

    // Без прогретого кэша приложение не подменяет стандартное поведение браузера.
    const cold = createServiceWorker({ caches: new FakeCaches(), offline: true });
    await cold.install().catch(() => undefined);
    const coldResponse = await cold.dispatch({ url: taskUrl, mode: 'navigate' }).response;
    expect(coldResponse?.status).toBe(503);
    expect(coldResponse?.headers.get('cache-control')).toBe('no-store');

    // Прогретый кэш: офлайн-старт получает публичную оболочку этой версии.
    const warmed = createServiceWorker({ caches: online.caches, offline: true });
    const shell = warmed.dispatch({ url: taskUrl, mode: 'navigate' });
    expect(shell.handled).toBe(true);
    expect((await shell.response)?.body).toBe('body:/');
    expect([...(warmed.caches.entries(warmed.cacheName)?.keys() ?? [])]).not.toContain(taskPath);
  });

  it('публичный файл берётся из кэша текущей версии, а не прежней', async () => {
    const caches = new FakeCaches({
      'taskboard-shell-old': { '/icons/icon-192.png': 'old-icon' },
    });
    const sw = createServiceWorker({ caches });
    await sw.install();
    const current = sw.caches.entries(sw.cacheName);
    current?.set(
      '/icons/icon-192.png',
      new FakeResponse('new-icon', { headers: { 'content-type': 'image/png' } }),
    );
    const callsBefore = sw.fetchCalls.length;

    const result = sw.dispatch({ url: `${ORIGIN}/icons/icon-192.png` });
    expect(result.handled).toBe(true);
    expect((await result.response)?.body).toBe('new-icon');
    // Ответ взят из кэша этой версии: сети не потребовалось.
    expect(sw.fetchCalls.length).toBe(callsBefore);
  });
});

describe('PWA-03: неполная публикация B не ломает новый запуск', () => {
  const taskUrl = `${ORIGIN}/tasks/0f8fad5b-d9cb-469f-a165-70867728950e`;
  const htmlB = '<script type="module" src="/assets/index-new.js"></script>';

  it('HTML B с отсутствующей зависимостью заменяется рабочей оболочкой A', async () => {
    const sw = createServiceWorker({
      bodies: { [taskUrl]: htmlB },
      files: {
        [taskUrl]: { contentType: 'text/html; charset=utf-8' },
        '/assets/index-new.js': { status: 404 },
      },
    });
    await sw.install();

    const result = sw.dispatch({ url: taskUrl, mode: 'navigate' });
    expect(result.handled).toBe(true);
    const response = await result.response;
    // A продолжает работать: отдан сохранённый публичный HTML, а не пустой экран B.
    expect(response?.body).toBe('body:/');
    expect(response?.status).toBe(200);
  });

  it('полный HTML B обслуживается, даже пока SW B не активирован', async () => {
    const sw = createServiceWorker({
      bodies: { [taskUrl]: htmlB },
      files: {
        [taskUrl]: { contentType: 'text/html; charset=utf-8' },
        '/assets/index-new.js': { contentType: 'text/javascript; charset=utf-8' },
      },
    });
    await sw.install();

    const result = sw.dispatch({ url: taskUrl, mode: 'navigate' });
    const response = await result.response;
    expect(response?.body).toBe(htmlB);
  });

  it('HTML текущей сборки не требует дополнительных сетевых проверок', async () => {
    const htmlA = '<script type="module" src="/assets/index-aaaa.js"></script>';
    const sw = createServiceWorker({
      bodies: { [taskUrl]: htmlA },
      files: { [taskUrl]: { contentType: 'text/html; charset=utf-8' } },
    });
    await sw.install();
    const before = sw.fetchCalls.length;

    const result = sw.dispatch({ url: taskUrl, mode: 'navigate' });
    await result.response;
    // Навигация — единственный запрос: зависимости уже в кэше этой версии.
    expect(sw.fetchCalls.length).toBe(before + 1);
  });
});
