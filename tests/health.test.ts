import { describe, expect, it } from 'vitest';
import { app } from '../src/worker/app';
import type { Env } from '../src/worker/env';

const INDEX_HTML = '<!doctype html><div id="root"></div>';

function createEnv(): Env {
  return {
    DB: undefined as unknown as D1Database,
    ASSETS: {
      fetch: async () =>
        new Response(INDEX_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    } as unknown as Fetcher,
  };
}

describe('worker routes', () => {
  it('GET /api/v1/health → 200 {"ok":true} без данных инфраструктуры', async () => {
    const response = await app.request('/api/v1/health', {}, createEnv());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('неизвестный /api маршрут → JSON 404, без SPA fallback', async () => {
    const response = await app.request('/api/v1/unknown', {}, createEnv());

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({ error: 'not_found' });
  });

  it('/auth и /telegram не отдаются как SPA', async () => {
    // /auth/telegram/start зарегистрирован в TSK-004, но без конфигурации
    // auth-маршрут отвечает 503, а не SPA-оболочкой.
    const authStart = await app.request('/auth/telegram/start', {}, createEnv());
    expect(authStart.status).toBe(503);
    expect(authStart.headers.get('content-type')).toContain('application/json');

    const unknownAuth = await app.request('/auth/unknown', {}, createEnv());
    expect(unknownAuth.status).toBe(404);
    expect(unknownAuth.headers.get('content-type')).toContain('application/json');

    const webhook = await app.request('/telegram/webhook', {}, createEnv());
    expect(webhook.status).toBe(404);
    expect(webhook.headers.get('content-type')).toContain('application/json');
  });

  it('POST /telegram/webhook без конфигурации → нейтральный 503, не SPA', async () => {
    const response = await app.request(
      '/telegram/webhook',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'synthetic-secret',
        },
        body: JSON.stringify({ update_id: 1 }),
      },
      createEnv(),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const payload = await response.text();
    expect(payload).not.toContain('DB');
    expect(payload).not.toContain('stack');
  });

  it('клиентский маршрут отдаёт index.html', async () => {
    const response = await app.request('/board', {}, createEnv());

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(INDEX_HTML);
  });

  it('отсутствующий статический ресурс → 404, а не index.html', async () => {
    for (const path of ['/assets/missing-hash.js', '/assets/css/absent.css', '/assets']) {
      const response = await app.request(path, {}, createEnv());
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(INDEX_HTML);
    }
  });

  it('отсутствующие PWA-файлы дают 404 без HTML-оболочки', async () => {
    for (const path of [
      '/manifest.webmanifest',
      '/sw.js',
      '/icons/missing.png',
      '/icons',
    ]) {
      const response = await app.request(path, {}, createEnv());
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(INDEX_HTML);
    }
  });

  it('корень и deep link задачи остаются SPA-маршрутами', async () => {
    for (const path of ['/', '/tasks/0f8fad5b-d9cb-469f-a165-70867728950e']) {
      const response = await app.request(path, {}, createEnv());
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(INDEX_HTML);
    }
  });

  it('API/auth ответы помечены Cache-Control: no-store', async () => {
    for (const path of ['/api/v1/health', '/api/v1/tasks', '/auth/telegram/start']) {
      const response = await app.request(path, {}, createEnv());
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('SPA-оболочка не получает no-store', async () => {
    const response = await app.request('/board', {}, createEnv());

    expect(response.headers.get('cache-control')).toBeNull();
  });
});
