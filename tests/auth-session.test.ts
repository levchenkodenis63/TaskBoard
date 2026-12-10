import { describe, expect, it } from 'vitest';
import { isLocalDevelopmentOrigin, resolveCookieSettings } from '../src/worker/auth/cookies';
import { createHarness, cookieHeader, cookieValue, readSetCookies } from './support/harness';

/**
 * AC-03: сессии устройств, /api/v1/me, logout, expiry и cookie-политика.
 */

describe('GET /api/v1/me', () => {
  it('без cookie отвечает 401 UNAUTHENTICATED и no-store', async () => {
    const harness = createHarness();
    try {
      const response = await harness.request('/api/v1/me');
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('UNAUTHENTICATED');
    } finally {
      harness.close();
    }
  });

  it('с валидной сессией возвращает только id пользователя', async () => {
    const harness = createHarness();
    try {
      const login = await harness.login();
      const userId = harness.sql<{ id: string }>('SELECT id FROM users')[0]?.id;

      const response = await harness.request('/api/v1/me', {
        headers: { cookie: login.sessionCookie ?? '' },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toEqual({ user: { id: userId } });
      const raw = JSON.stringify(body);
      expect(raw).not.toContain('+10000000000');
      expect(raw).not.toContain('sub-100500');
      expect(raw).not.toContain(login.sessionToken ?? 'token');
    } finally {
      harness.close();
    }
  });

  it('поддельный токен отклоняется и cookie гасится', async () => {
    const harness = createHarness();
    try {
      const response = await harness.request('/api/v1/me', {
        headers: { cookie: cookieHeader(harness.cookies.sessionName, 'F'.repeat(43)) },
      });
      expect(response.status).toBe(401);
      const cleared = readSetCookies(response).find((cookie) =>
        cookie.startsWith('__Host-taskboard=;'),
      );
      expect(cleared).toBeDefined();
      expect(cleared).toContain('Max-Age=0');
    } finally {
      harness.close();
    }
  });

  it('истёкшая сессия отклоняется', async () => {
    const harness = createHarness();
    try {
      const login = await harness.login();
      harness.now += 30 * 24 * 60 * 60 + 1;

      const response = await harness.request('/api/v1/me', {
        headers: { cookie: login.sessionCookie ?? '' },
      });
      expect(response.status).toBe(401);
    } finally {
      harness.close();
    }
  });

  it('сессии устройств независимы', async () => {
    const harness = createHarness();
    try {
      const first = await harness.login();
      const second = await harness.login();

      const firstMe = await harness.request('/api/v1/me', {
        headers: { cookie: first.sessionCookie ?? '' },
      });
      const secondMe = await harness.request('/api/v1/me', {
        headers: { cookie: second.sessionCookie ?? '' },
      });
      expect(firstMe.status).toBe(200);
      expect(secondMe.status).toBe(200);
      expect(harness.count('sessions')).toBe(2);
    } finally {
      harness.close();
    }
  });

  it('запрос с чужим ожидаемым пользователем отклоняется без данных и без гашения сессии', async () => {
    const harness = createHarness();
    try {
      const login = await harness.login();
      const userId = harness.sql<{ id: string }>('SELECT id FROM users')[0]?.id ?? '';

      const mismatch = await harness.request('/api/v1/me', {
        headers: {
          cookie: login.sessionCookie ?? '',
          'X-Taskboard-Expected-User': '00000000-0000-4000-8000-000000000000',
        },
      });
      expect(mismatch.status).toBe(401);
      expect(mismatch.headers.get('cache-control')).toBe('no-store');
      const body = (await mismatch.json()) as Record<string, unknown>;
      expect(body).not.toHaveProperty('user');
      // Cookie нового владельца сохраняется: привязка не отзывает сессию.
      expect(readSetCookies(mismatch)).toHaveLength(0);

      const match = await harness.request('/api/v1/me', {
        headers: {
          cookie: login.sessionCookie ?? '',
          'X-Taskboard-Expected-User': userId,
        },
      });
      expect(match.status).toBe(200);
      await expect(match.json()).resolves.toEqual({ user: { id: userId } });

      // Старый клиент без заголовка продолжает работать.
      const legacy = await harness.request('/api/v1/me', {
        headers: { cookie: login.sessionCookie ?? '' },
      });
      expect(legacy.status).toBe(200);
    } finally {
      harness.close();
    }
  });
});

describe('POST /api/v1/auth/logout', () => {
  it('отзывает текущую сессию и очищает cookie', async () => {
    const harness = createHarness();
    try {
      const login = await harness.login();
      const logout = await harness.request('/api/v1/auth/logout', {
        method: 'POST',
        headers: {
          origin: harness.origin,
          'content-type': 'application/json',
          cookie: login.sessionCookie ?? '',
        },
      });

      expect(logout.status).toBe(204);
      expect(logout.headers.get('cache-control')).toBe('no-store');
      const cleared = readSetCookies(logout).find((cookie) =>
        cookie.startsWith('__Host-taskboard=;'),
      );
      expect(cleared).toBeDefined();
      expect(cleared).toContain('Max-Age=0');
      expect(harness.count('sessions')).toBe(0);

      const me = await harness.request('/api/v1/me', {
        headers: { cookie: login.sessionCookie ?? '' },
      });
      expect(me.status).toBe(401);
    } finally {
      harness.close();
    }
  });

  it('не отзывает сессии других устройств', async () => {
    const harness = createHarness();
    try {
      const first = await harness.login();
      const second = await harness.login();

      const logout = await harness.request('/api/v1/auth/logout', {
        method: 'POST',
        headers: {
          origin: harness.origin,
          'content-type': 'application/json',
          cookie: first.sessionCookie ?? '',
        },
      });
      expect(logout.status).toBe(204);

      const otherDevice = await harness.request('/api/v1/me', {
        headers: { cookie: second.sessionCookie ?? '' },
      });
      expect(otherDevice.status).toBe(200);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('без сессии идемпотентно отвечает 204', async () => {
    const harness = createHarness();
    try {
      const response = await harness.request('/api/v1/auth/logout', {
        method: 'POST',
        headers: { origin: harness.origin, 'content-type': 'application/json' },
      });
      expect(response.status).toBe(204);
    } finally {
      harness.close();
    }
  });

  it('чужой Origin не отзывает сессию', async () => {
    const harness = createHarness();
    try {
      const login = await harness.login();
      const response = await harness.request('/api/v1/auth/logout', {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          'content-type': 'application/json',
          cookie: login.sessionCookie ?? '',
        },
      });
      expect(response.status).toBe(403);
      expect(harness.count('sessions')).toBe(1);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('CSRF_FAILED');
    } finally {
      harness.close();
    }
  });
});

describe('cookie и локальная dev-политика', () => {
  it('production: __Host- имя, Secure, HttpOnly, SameSite=Lax, Path=/', async () => {
    const harness = createHarness({ appOrigin: 'https://taskboard.example' });
    try {
      const login = await harness.login();
      const cookie = readSetCookies(login.response).find((value) =>
        value.startsWith('__Host-taskboard='),
      );
      expect(cookie).toBeDefined();
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
      expect(cookie).toContain('Path=/');
      expect(cookie).not.toContain('Domain=');
    } finally {
      harness.close();
    }
  });

  it('локальный http: отдельное dev-имя без Secure, сессия работает', async () => {
    const harness = createHarness({ appOrigin: 'http://localhost:8787' });
    try {
      const login = await harness.login();
      const cookies = readSetCookies(login.response);
      const sessionCookie = cookies.find((value) => value.startsWith('taskboard_dev='));
      expect(sessionCookie).toBeDefined();
      expect(sessionCookie).not.toContain('Secure');
      expect(sessionCookie).toContain('HttpOnly');
      expect(cookieValue(cookies, '__Host-taskboard')).toBeUndefined();

      const me = await harness.request('/api/v1/me', {
        headers: { cookie: login.sessionCookie ?? '' },
      });
      expect(me.status).toBe(200);
    } finally {
      harness.close();
    }
  });

  it('токен сессии не попадает в тело ответа и в БД в открытом виде', async () => {
    const harness = createHarness();
    try {
      const login = await harness.login();
      const body = await login.response.text();
      expect(body).not.toContain(login.sessionToken ?? 'token');
      const dumped = JSON.stringify([
        harness.sql('SELECT * FROM sessions'),
        harness.sql('SELECT * FROM users'),
        harness.sql('SELECT * FROM auth_flows'),
      ]);
      expect(dumped).not.toContain(login.sessionToken ?? 'token');
      // Телефон хранится в users (ARCHITECTURE.md §2), но не должен попадать
      // в ответы API и в cookie.
      expect(await (await harness.request('/api/v1/me', {
        headers: { cookie: login.sessionCookie ?? '' },
      })).text()).not.toContain('+10000000000');
    } finally {
      harness.close();
    }
  });
});

describe('cookie: небезопасный режим только для локального HTTP', () => {
  it('публичный HTTP APP_ORIGIN отклоняется конфигурацией', async () => {
    const harness = createHarness({ appOrigin: 'http://taskboard.example' });
    try {
      const response = await harness.request('/auth/telegram/start');
      expect(response.status).toBe(503);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('TEMPORARILY_UNAVAILABLE');
      expect(harness.count('auth_flows')).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('resolveCookieSettings не выдаёт dev-настройки для публичного HTTP', () => {
    expect(() => resolveCookieSettings('http://taskboard.example')).toThrow();
    expect(() => resolveCookieSettings('http://192.168.1.10:8787')).toThrow();
    expect(resolveCookieSettings('http://localhost:8787').secure).toBe(false);
    expect(resolveCookieSettings('http://127.0.0.1:8787').secure).toBe(false);
    expect(resolveCookieSettings('http://[::1]:8787').secure).toBe(false);
    expect(resolveCookieSettings('https://taskboard.example').secure).toBe(true);
  });

  it('локальные адреса распознаются, публичные — нет', () => {
    expect(isLocalDevelopmentOrigin('http://localhost:8787')).toBe(true);
    expect(isLocalDevelopmentOrigin('http://app.localhost:8787')).toBe(true);
    expect(isLocalDevelopmentOrigin('http://127.0.0.1:8787')).toBe(true);
    expect(isLocalDevelopmentOrigin('http://[::1]:8787')).toBe(true);
    expect(isLocalDevelopmentOrigin('http://taskboard.example')).toBe(false);
    expect(isLocalDevelopmentOrigin('https://localhost')).toBe(false);
  });

  it('HTTPS на localhost остаётся строгим __Host- cookie', async () => {
    const harness = createHarness({ appOrigin: 'https://localhost' });
    try {
      const login = await harness.login();
      const cookie = readSetCookies(login.response).find((value) =>
        value.startsWith('__Host-taskboard='),
      );
      expect(cookie).toBeDefined();
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).not.toContain('Domain=');
    } finally {
      harness.close();
    }
  });
});
