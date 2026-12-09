import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createHarness, cookieHeader, cookieValue, readSetCookies, type Harness } from './support/harness';
import { createFailingDatabase } from './support/d1';
import { buildInitData } from './support/init-data';

/**
 * AC-03/AC-04: обмен подписанного Mini App initData на сессию ранее
 * привязанного пользователя, HMAC, давность и одноразовость.
 */

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function postMiniApp(
  harness: Harness,
  body: unknown,
  headers: Record<string, string> = {},
  env = harness.env,
): Promise<Response> {
  return harness.app.request(
    `${harness.origin}/api/v1/auth/miniapp`,
    {
      method: 'POST',
      headers: {
        origin: harness.origin,
        'content-type': 'application/json',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
    env,
  );
}

async function linkedHarness(): Promise<{ harness: Harness; userId: string }> {
  const harness = createHarness();
  const login = await harness.login();
  expect(login.response.status).toBe(302);
  const user = harness.sql<{ id: string }>('SELECT id FROM users')[0];
  if (!user) {
    throw new Error('user was not created');
  }
  return { harness, userId: user.id };
}

describe('POST /api/v1/auth/miniapp — положительные сценарии', () => {
  it('выдаёт сессию ранее привязанному пользователю', async () => {
    const { harness, userId } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const response = await postMiniApp(harness, { initData });

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ user: { id: userId } });

      const token = cookieValue(readSetCookies(response), harness.cookies.sessionName);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const sessionCookie = readSetCookies(response).find((cookie) =>
        cookie.startsWith('__Host-taskboard='),
      );
      expect(sessionCookie).toContain('Secure');
      expect(sessionCookie).toContain('HttpOnly');
      expect(sessionCookie).toContain('SameSite=Lax');
      expect(sessionCookie).not.toContain('Domain=');

      const sessions = harness.sql<{ token_hash: string; user_id: string }>(
        'SELECT token_hash, user_id FROM sessions ORDER BY created_at',
      );
      expect(sessions).toHaveLength(2);
      expect(sessions[1]?.user_id).toBe(userId);
      expect(sessions[1]?.token_hash).toBe(sha256Hex(token ?? ''));
      expect(sessions[1]?.token_hash).not.toBe(token);
    } finally {
      harness.close();
    }
  });

  it('свежий initData даёт отдельную сессию устройства тому же пользователю', async () => {
    const { harness, userId } = await linkedHarness();
    try {
      const first = await postMiniApp(harness, {
        initData: buildInitData({ botToken: harness.botToken, now: harness.now }),
      });
      harness.now += 1;
      const second = await postMiniApp(harness, {
        initData: buildInitData({ botToken: harness.botToken, now: harness.now, queryId: 'AAsecond' }),
      });

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const firstToken = cookieValue(readSetCookies(first), harness.cookies.sessionName);
      const secondToken = cookieValue(readSetCookies(second), harness.cookies.sessionName);
      expect(firstToken).not.toBe(secondToken);
      expect(harness.count('sessions')).toBe(3);
      expect(harness.count('users')).toBe(1);
      await expect(second.json()).resolves.toEqual({ user: { id: userId } });
    } finally {
      harness.close();
    }
  });
});

describe('POST /api/v1/auth/miniapp — отрицательные сценарии', () => {
  it('подделанный initData отклоняется без сессии', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({
        botToken: harness.botToken,
        now: harness.now,
        tamper: { field: 'user', value: JSON.stringify({ id: 100500, first_name: 'Admin' }) },
      });
      const response = await postMiniApp(harness, { initData });

      expect(response.status).toBe(401);
      expect(harness.count('sessions')).toBe(1);
      expect(readSetCookies(response)).toHaveLength(0);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('UNAUTHENTICATED');
    } finally {
      harness.close();
    }
  });

  it('initData без hash отклоняется', async () => {
    const { harness } = await linkedHarness();
    try {
      const response = await postMiniApp(harness, {
        initData: `auth_date=${harness.now}&user=${encodeURIComponent('{"id":100500}')}`,
      });
      expect(response.status).toBe(401);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('устаревший auth_date отклоняется', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({
        botToken: harness.botToken,
        now: harness.now,
        authDate: harness.now - 301,
      });
      const response = await postMiniApp(harness, { initData });
      expect(response.status).toBe(401);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('auth_date из будущего отклоняется', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({
        botToken: harness.botToken,
        now: harness.now,
        authDate: harness.now + 60,
      });
      const response = await postMiniApp(harness, { initData });
      expect(response.status).toBe(401);
    } finally {
      harness.close();
    }
  });

  it('непривязанный Telegram ID получает 403 без создания пользователя', async () => {
    const harness = createHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const response = await postMiniApp(harness, { initData });

      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('PHONE_LINK_REQUIRED');
      expect(harness.count('users')).toBe(0);
      expect(harness.count('sessions')).toBe(0);
      expect(readSetCookies(response)).toHaveLength(0);
    } finally {
      harness.close();
    }
  });

  it('повторный обмен того же initData отклоняется', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const first = await postMiniApp(harness, { initData });
      const replay = await postMiniApp(harness, { initData });

      expect(first.status).toBe(200);
      expect(replay.status).toBe(403);
      expect(harness.count('sessions')).toBe(2);
      const body = (await replay.json()) as { error: { code: string } };
      expect(body.error.code).toBe('FORBIDDEN');
    } finally {
      harness.close();
    }
  });

  it('неверный набор полей и размеры отклоняются с 400', async () => {
    const { harness } = await linkedHarness();
    try {
      const cases: unknown[] = [
        {},
        { initData: '' },
        { initData: 'x'.repeat(9000) },
        { initData: 'abc', extra: 'field' },
        { initData: 42 },
        [],
        'not-a-json-body',
      ];
      for (const body of cases) {
        const response = await postMiniApp(harness, body);
        expect(response.status).toBe(400);
        expect(harness.count('sessions')).toBe(1);
      }
    } finally {
      harness.close();
    }
  });

  it('без TELEGRAM_BOT_TOKEN отвечает 503 и не пишет сессию', async () => {
    const harness = createHarness({ withoutSecrets: true });
    try {
      const response = await postMiniApp(harness, {
        initData: buildInitData({ botToken: harness.botToken, now: harness.now }),
      });
      expect(response.status).toBe(503);
      expect(harness.count('sessions')).toBe(0);
    } finally {
      harness.close();
    }
  });
});

describe('POST /api/v1/auth/miniapp — CSRF и кэш', () => {
  it('чужой Origin отклоняется до проверки initData', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const response = await postMiniApp(harness, { initData }, { origin: 'https://evil.example' });

      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('CSRF_FAILED');
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('без заголовка Origin отклоняется', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const response = await harness.request('/api/v1/auth/miniapp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ initData }),
      });
      expect(response.status).toBe(403);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('не-JSON content type отклоняется', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const response = await postMiniApp(harness, { initData }, {
        'content-type': 'text/plain',
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('INVALID_REQUEST');
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });
});

describe('POST /api/v1/auth/miniapp — MIME-тип и размер тела', () => {
  it('принимает application/json с charset=UTF-8', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const response = await postMiniApp(harness, { initData }, {
        'content-type': 'application/json; charset=UTF-8',
      });
      expect(response.status).toBe(200);
      expect(harness.count('sessions')).toBe(2);
    } finally {
      harness.close();
    }
  });

  it('отклоняет неподдерживаемый подтип application/json-patch+json', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      for (const contentType of [
        'application/json-patch+json',
        'application/ld+json',
        'text/json',
        'application/',
      ]) {
        const response = await postMiniApp(harness, { initData }, { 'content-type': contentType });
        expect(response.status).toBe(400);
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe('INVALID_REQUEST');
      }
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('отклоняет application/json с неподдерживаемым charset', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const response = await postMiniApp(harness, { initData }, {
        'content-type': 'application/json; charset=iso-8859-1',
      });
      expect(response.status).toBe(400);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('отклоняет тело больше лимита по Content-Length', async () => {
    const { harness } = await linkedHarness();
    try {
      const response = await postMiniApp(harness, { initData: 'x'.repeat(20_000) });
      expect(response.status).toBe(413);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('ограничивает потоковое тело без Content-Length', async () => {
    const { harness } = await linkedHarness();
    try {
      const chunks = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('{"initData":"'));
          for (let index = 0; index < 8; index += 1) {
            controller.enqueue(encoder.encode('y'.repeat(4096)));
          }
          controller.enqueue(encoder.encode('"}'));
          controller.close();
        },
      });
      const request = new Request(`${harness.origin}/api/v1/auth/miniapp`, {
        method: 'POST',
        headers: { origin: harness.origin, 'content-type': 'application/json' },
        body: chunks,
        duplex: 'half',
      } as RequestInit);
      expect(request.headers.get('content-length')).toBeNull();

      const response = await harness.app.request(request, undefined, harness.env);
      expect(response.status).toBe(413);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('принимает потоковое тело в пределах лимита', async () => {
    const { harness } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const payload = new TextEncoder().encode(JSON.stringify({ initData }));
      const chunks = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload);
          controller.close();
        },
      });
      const request = new Request(`${harness.origin}/api/v1/auth/miniapp`, {
        method: 'POST',
        headers: { origin: harness.origin, 'content-type': 'application/json' },
        body: chunks,
        duplex: 'half',
      } as RequestInit);
      expect(request.headers.get('content-length')).toBeNull();

      const response = await harness.app.request(request, undefined, harness.env);
      expect(response.status).toBe(200);
      expect(harness.count('sessions')).toBe(2);
    } finally {
      harness.close();
    }
  });
});

describe('POST /api/v1/auth/miniapp — атомарность обмена', () => {
  it('отказ непривязанному аккаунту не расходует initData', async () => {
    const harness = createHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const rejected = await postMiniApp(harness, { initData });
      expect(rejected.status).toBe(403);
      expect(harness.count('used_init_data')).toBe(0);

      // Привязка тем же Telegram ID через OIDC, затем повтор того же initData.
      await harness.login();
      const exchanged = await postMiniApp(harness, { initData });
      expect(exchanged.status).toBe(200);
      expect(harness.count('sessions')).toBe(2);
      expect(harness.count('used_init_data')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('сбой вставки сессии откатывает погашение initData', async () => {
    const { harness, userId } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const failingDb = createFailingDatabase(harness.env.DB, 'INSERT INTO sessions');

      const failed = await postMiniApp(harness, { initData }, {}, { ...harness.env, DB: failingDb });
      expect(failed.status).toBe(500);
      // Погашение откатилось вместе со вставкой сессии.
      expect(harness.count('used_init_data')).toBe(0);
      expect(harness.count('sessions')).toBe(1);

      const retry = await postMiniApp(harness, { initData });
      expect(retry.status).toBe(200);
      await expect(retry.json()).resolves.toEqual({ user: { id: userId } });
      expect(harness.count('sessions')).toBe(2);
      expect(harness.count('used_init_data')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('ошибка очистки после успешного обмена не мешает выдаче сессии', async () => {
    const { harness, userId } = await linkedHarness();
    try {
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      // Обмен (маркер + сессия) проходит, падает только уборка истёкших записей.
      const failingDb = createFailingDatabase(harness.env.DB, 'DELETE FROM used_init_data');

      const response = await postMiniApp(harness, { initData }, {}, { ...harness.env, DB: failingDb });

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const token = cookieValue(readSetCookies(response), harness.cookies.sessionName);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      await expect(response.json()).resolves.toEqual({ user: { id: userId } });

      // Обмен зафиксирован: маркер и сессия на месте.
      expect(harness.count('used_init_data')).toBe(1);
      expect(harness.count('sessions')).toBe(2);

      // Выданная cookie работает, повторный обмен отклоняется как replay.
      const me = await harness.request('/api/v1/me', {
        headers: { cookie: cookieHeader(harness.cookies.sessionName, token ?? '') },
      });
      expect(me.status).toBe(200);
      const replay = await postMiniApp(harness, { initData });
      expect(replay.status).toBe(403);
      expect(harness.count('sessions')).toBe(2);
    } finally {
      harness.close();
    }
  });
});
