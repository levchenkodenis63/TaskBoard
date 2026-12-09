import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createHarness, cookieValue, readSetCookies, type Harness } from './support/harness';
import { createFailingDatabase } from './support/d1';

/**
 * AC-03/AC-04: OIDC Authorization Code + PKCE S256, state/nonce, проверка
 * id_token и привязка пользователя по (oidc_sub, telegram_id).
 */

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sessionRows(harness: Harness): Array<{ token_hash: string; user_id: string }> {
  return harness.sql<{ token_hash: string; user_id: string }>(
    'SELECT token_hash, user_id FROM sessions',
  );
}

describe('GET /auth/telegram/start', () => {
  it('редиректит в OIDC с PKCE S256, state, nonce и привязкой к браузеру', async () => {
    const harness = createHarness();
    try {
      const { response, authorization, flowCookie } = await harness.start();

      expect(response.status).toBe(302);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(authorization.origin).toBe(harness.provider.issuer);
      expect(authorization.pathname).toBe('/authorize');
      expect(authorization.searchParams.get('response_type')).toBe('code');
      expect(authorization.searchParams.get('client_id')).toBe('test-client-id');
      expect(authorization.searchParams.get('redirect_uri')).toBe(
        'https://taskboard.example/auth/telegram/callback',
      );
      expect(authorization.searchParams.get('scope')).toBe('openid profile phone');
      expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorization.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(authorization.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(authorization.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(authorization.toString()).not.toContain('client-secret');
      expect(authorization.toString()).not.toContain('test-client-secret');

      const setCookie = readSetCookies(response).find((cookie) =>
        cookie.startsWith('__Host-taskboard-auth='),
      );
      expect(setCookie).toBeDefined();
      expect(setCookie).toContain('Secure');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('Path=/');
      expect(setCookie).not.toContain('Domain=');
      expect(flowCookie).toBeDefined();

      // В БД лежит только хэш state и хэш привязки, не сами значения.
      const flows = harness.sql<{ state_hash: string; binding_hash: string }>(
        'SELECT state_hash, binding_hash FROM auth_flows',
      );
      expect(flows).toHaveLength(1);
      expect(flows[0]?.state_hash).toBe(sha256Hex(authorization.searchParams.get('state') ?? ''));
      expect(flows[0]?.binding_hash).toBe(sha256Hex(flowCookie ?? ''));
    } finally {
      harness.close();
    }
  });

  it('разрешает только относительный return path', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      const response = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/');

      const unsafe = await harness.start({ returnPath: '//evil.example/phish' });
      const unsafeResponse = await harness.callback({
        state: unsafe.state,
        flowCookie: unsafe.flowCookie,
      });
      expect(unsafeResponse.headers.get('location')).toBe('/');

      const absolute = await harness.start({ returnPath: 'https://evil.example/' });
      const absoluteResponse = await harness.callback({
        state: absolute.state,
        flowCookie: absolute.flowCookie,
      });
      expect(absoluteResponse.headers.get('location')).toBe('/');
    } finally {
      harness.close();
    }
  });

  it('без конфигурации отвечает 503 без деталей', async () => {
    const harness = createHarness({ withoutSecrets: true });
    try {
      const response = await harness.request('/auth/telegram/start');
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('TEMPORARILY_UNAVAILABLE');
    } finally {
      harness.close();
    }
  });

  it('ошибка очистки истёкших flow не отменяет redirect и cookie привязки', async () => {
    const harness = createHarness();
    try {
      const failingDb = createFailingDatabase(harness.env.DB, 'DELETE FROM auth_flows');
      const response = await harness.app.request(
        `${harness.origin}/auth/telegram/start`,
        {},
        { ...harness.env, DB: failingDb },
      );

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toContain('/authorize');
      const flowCookie = cookieValue(readSetCookies(response), harness.cookies.flowName);
      expect(flowCookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // state записан, поэтому вход можно продолжить.
      expect(harness.count('auth_flows')).toBe(1);
    } finally {
      harness.close();
    }
  });
});

describe('GET /auth/telegram/callback — успешный вход', () => {
  it('ошибка очистки истёкших сессий не мешает выдаче cookie', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      // Вставка сессии проходит, падает только уборка истёкших записей.
      const failingDb = createFailingDatabase(harness.env.DB, 'DELETE FROM sessions');
      const response = await harness.callback({
        state: started.state,
        code: started.code,
        flowCookie: started.flowCookie,
        env: { ...harness.env, DB: failingDb },
      });

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/');
      const token = cookieValue(readSetCookies(response), harness.cookies.sessionName);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(harness.count('users')).toBe(1);
      expect(harness.count('sessions')).toBe(1);

      // Выданная cookie рабочая, клиенту не нужно повторять вход.
      const me = await harness.request('/api/v1/me', {
        headers: { cookie: `${harness.cookies.sessionName}=${token ?? ''}` },
      });
      expect(me.status).toBe(200);
    } finally {
      harness.close();
    }
  });

  it('создаёт пользователя и сессию, возвращает cookie и redirect', async () => {
    const harness = createHarness();
    try {
      const { response, sessionToken } = await harness.login({ returnPath: '/board' });

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/board');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const cookies = readSetCookies(response);
      const sessionCookie = cookies.find((cookie) => cookie.startsWith('__Host-taskboard='));
      expect(sessionCookie).toBeDefined();
      expect(sessionCookie).toContain('Secure');
      expect(sessionCookie).toContain('HttpOnly');
      expect(sessionCookie).toContain('SameSite=Lax');
      expect(sessionCookie).toContain('Path=/');
      expect(sessionCookie).not.toContain('Domain=');
      expect(sessionCookie).toContain('Max-Age=2592000');
      // Cookie привязки браузера гасится после завершения flow.
      const clearedFlow = cookies.find((cookie) => cookie.startsWith('__Host-taskboard-auth=;'));
      expect(clearedFlow).toBeDefined();

      const users = harness.sql<{ id: string; telegram_id: string; oidc_sub: string; phone: string }>(
        'SELECT id, telegram_id, oidc_sub, phone FROM users',
      );
      expect(users).toHaveLength(1);
      expect(users[0]?.telegram_id).toBe('100500');
      expect(users[0]?.oidc_sub).toBe('sub-100500');
      expect(users[0]?.phone).toBe('+10000000000');

      const sessions = sessionRows(harness);
      expect(sessions).toHaveLength(1);
      // В D1 только SHA-256 токена.
      expect(sessions[0]?.token_hash).toBe(sha256Hex(sessionToken ?? ''));
      expect(sessions[0]?.token_hash).not.toBe(sessionToken);
      expect(JSON.stringify(harness.sql('SELECT * FROM sessions'))).not.toContain(sessionToken ?? 'x');
      expect(JSON.stringify(harness.sql('SELECT * FROM auth_flows'))).not.toContain(
        sessionToken ?? 'x',
      );
    } finally {
      harness.close();
    }
  });

  it('повторный вход того же ID переиспользует пользователя и создаёт отдельную сессию', async () => {
    const harness = createHarness();
    try {
      const first = await harness.login();
      const second = await harness.login();

      expect(first.response.status).toBe(302);
      expect(second.response.status).toBe(302);
      expect(harness.count('users')).toBe(1);
      expect(harness.count('sessions')).toBe(2);
      expect(first.sessionToken).not.toBe(second.sessionToken);
    } finally {
      harness.close();
    }
  });

  it('смена телефона у того же ID не создаёт второй аккаунт', async () => {
    const harness = createHarness();
    try {
      await harness.login();

      harness.provider.claimsOverrides = { phone_number: '+10000000001' };
      const second = await harness.login();
      expect(second.response.status).toBe(302);

      const users = harness.sql<{ id: string; phone: string }>('SELECT id, phone FROM users');
      expect(users).toHaveLength(1);
      expect(users[0]?.phone).toBe('+10000000001');
      expect(harness.count('sessions')).toBe(2);
    } finally {
      harness.close();
    }
  });

  it('одинаковый телефон у разных sub/telegram_id не объединяет аккаунты', async () => {
    const harness = createHarness();
    try {
      await harness.login();

      harness.provider.claimsOverrides = { sub: 'sub-other', id: 200600 };
      const second = await harness.login();
      expect(second.response.status).toBe(302);

      const users = harness.sql<{ id: string; telegram_id: string; oidc_sub: string }>(
        'SELECT id, telegram_id, oidc_sub FROM users ORDER BY telegram_id',
      );
      expect(users).toHaveLength(2);
      expect(users.map((user) => user.telegram_id)).toEqual(['100500', '200600']);
      expect(new Set(users.map((user) => user.id)).size).toBe(2);
    } finally {
      harness.close();
    }
  });
});

describe('GET /auth/telegram/callback — отклонение id_token', () => {
  const cases: Array<{
    name: string;
    prepare: (harness: Harness) => void;
  }> = [
    {
      name: 'подпись чужим ключом',
      prepare: (harness) => {
        harness.provider.signing = 'foreign-key';
      },
    },
    {
      name: 'неизвестный kid',
      prepare: (harness) => {
        harness.provider.signing = 'unknown-kid';
      },
    },
    {
      name: 'неподдерживаемый alg',
      prepare: (harness) => {
        harness.provider.algorithm = 'HS256';
      },
    },
    {
      name: 'неверный issuer',
      prepare: (harness) => {
        harness.provider.claimsOverrides = { iss: 'https://evil.example' };
      },
    },
    {
      name: 'неверный audience',
      prepare: (harness) => {
        harness.provider.claimsOverrides = { aud: 'other-client' };
      },
    },
    {
      name: 'audience содержит лишнего получателя',
      prepare: (harness) => {
        harness.provider.claimsOverrides = { aud: ['test-client-id', 'other-client'] };
      },
    },
    {
      name: 'истёк exp',
      prepare: (harness) => {
        harness.provider.claimsOverrides = { exp: harness.now - 1 };
      },
    },
    {
      name: 'iat в будущем',
      prepare: (harness) => {
        harness.provider.claimsOverrides = { iat: harness.now + 3600 };
      },
    },
    {
      name: 'отсутствует iat',
      prepare: (harness) => {
        harness.provider.claimsOverrides = { iat: undefined };
      },
    },
    {
      name: 'отсутствует nonce',
      prepare: (harness) => {
        harness.provider.includeNonce = false;
      },
    },
    {
      name: 'чужой nonce',
      prepare: (harness) => {
        harness.provider.claimsOverrides = { nonce: 'x'.repeat(43) };
      },
    },
  ];

  for (const testCase of cases) {
    it(`отклоняет: ${testCase.name}`, async () => {
      const harness = createHarness();
      try {
        const started = await harness.start();
        testCase.prepare(harness);
        const response = await harness.callback({
          state: started.state,
          flowCookie: started.flowCookie,
        });

        expect(response.status).toBe(401);
        expect(harness.count('users')).toBe(0);
        expect(harness.count('sessions')).toBe(0);
        expect(readSetCookies(response).some((cookie) => cookie.startsWith('__Host-taskboard='))).toBe(
          false,
        );
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe('UNAUTHENTICATED');
      } finally {
        harness.close();
      }
    });
  }
});

describe('GET /auth/telegram/callback — телефон и идентификаторы', () => {
  it('без phone_number не создаёт неполную учётную запись', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      harness.provider.claimsOverrides = { phone_number: undefined };
      const response = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });

      expect(response.status).toBe(403);
      expect(harness.count('users')).toBe(0);
      expect(harness.count('sessions')).toBe(0);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('PHONE_LINK_REQUIRED');
    } finally {
      harness.close();
    }
  });

  it('без подтверждённого телефона отказывает и не пишет пользователя', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      harness.provider.claimsOverrides = { phone_number_verified: false };
      const response = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });

      expect(response.status).toBe(403);
      expect(harness.count('users')).toBe(0);
      expect(harness.count('sessions')).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('без Telegram id отказывает и не пишет пользователя', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      harness.provider.claimsOverrides = { id: undefined };
      const response = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });

      expect(response.status).toBe(401);
      expect(harness.count('users')).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('конфликт sub/telegram_id даёт 409 без объединения аккаунтов', async () => {
    const harness = createHarness();
    try {
      await harness.login();
      // Тот же oidc_sub, другой Telegram ID: это не тот же человек.
      harness.provider.claimsOverrides = { id: 999999 };
      const conflict = await harness.login();

      expect(conflict.response.status).toBe(409);
      const body = (await conflict.response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('IDENTITY_CONFLICT');
      expect(harness.count('users')).toBe(1);
      expect(harness.count('sessions')).toBe(1);
      expect(
        harness.sql<{ telegram_id: string }>('SELECT telegram_id FROM users')[0]?.telegram_id,
      ).toBe('100500');
    } finally {
      harness.close();
    }
  });

  it('конфликт telegram_id с другим sub даёт 409 без объединения аккаунтов', async () => {
    const harness = createHarness();
    try {
      await harness.login();
      harness.provider.claimsOverrides = { sub: 'sub-impostor' };
      const conflict = await harness.login();

      expect(conflict.response.status).toBe(409);
      expect(harness.count('users')).toBe(1);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });
});

describe('GET /auth/telegram/callback — state и ошибки провайдера', () => {
  it('без cookie привязки браузера отказывает', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      const response = await harness.callback({ state: started.state });

      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('CSRF_FAILED');
      expect(harness.count('users')).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('чужая cookie привязки не гасит легитимный flow', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      const foreign = await harness.callback({
        state: started.state,
        flowCookie: 'A'.repeat(43),
      });
      expect(foreign.status).toBe(403);
      expect(harness.count('users')).toBe(0);

      const legit = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });
      expect(legit.status).toBe(302);
      expect(harness.count('users')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('повторный callback с тем же state отклоняется', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      const first = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });
      expect(first.status).toBe(302);

      const replay = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });
      expect(replay.status).toBe(403);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('просроченный state отклоняется', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      harness.now += 11 * 60;
      const response = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });
      expect(response.status).toBe(403);
      expect(harness.count('users')).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('неизвестный state отклоняется без запросов к провайдеру', async () => {
    const harness = createHarness();
    try {
      const response = await harness.callback({
        state: 'B'.repeat(43),
        code: 'unknown-code',
        flowCookie: 'C'.repeat(43),
      });
      expect(response.status).toBe(403);
      expect(harness.provider.counts.token).toBe(0);
      expect(harness.count('auth_flows')).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('сбой token endpoint даёт 503 и не выдаёт сессию', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      harness.provider.tokenBehavior = 'http-error';
      const response = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });

      expect(response.status).toBe(503);
      expect(harness.count('users')).toBe(0);
      expect(harness.count('sessions')).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('некорректный ответ token endpoint даёт 503', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      harness.provider.tokenBehavior = 'invalid-json';
      const response = await harness.callback({
        state: started.state,
        flowCookie: started.flowCookie,
      });
      expect(response.status).toBe(503);
      expect(harness.count('sessions')).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('callback без code/state отвечает 400', async () => {
    const harness = createHarness();
    try {
      const response = await harness.request(
        '/auth/telegram/callback?state=abc',
      );
      expect(response.status).toBe(400);
    } finally {
      harness.close();
    }
  });

  it('ошибка провайдера в callback отвечает 400 и не создаёт сессию', async () => {
    const harness = createHarness();
    try {
      const response = await harness.request(
        '/auth/telegram/callback?error=access_denied&state=abc',
      );
      expect(response.status).toBe(400);
      expect(harness.count('sessions')).toBe(0);
    } finally {
      harness.close();
    }
  });
});

describe('GET /auth/telegram/callback — ответы не кэшируются', () => {
  it('start, callback и ошибки помечены Cache-Control: no-store', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      expect(started.response.headers.get('cache-control')).toBe('no-store');

      const missing = await harness.request('/auth/telegram/callback');
      expect(missing.headers.get('cache-control')).toBe('no-store');

      const rejected = await harness.callback({ state: 'D'.repeat(43), flowCookie: 'E'.repeat(43) });
      expect(rejected.headers.get('cache-control')).toBe('no-store');
    } finally {
      harness.close();
    }
  });
});

// Проверяет, что cookieValue не путает cookies, и заодно фиксирует имя cookie.
describe('cookie helper', () => {
  it('находит значение по имени', () => {
    const cookies = ['__Host-taskboard-auth=abc; Path=/', 'other=1; Path=/'];
    expect(cookieValue(cookies, '__Host-taskboard-auth')).toBe('abc');
    expect(cookieValue(cookies, 'absent')).toBeUndefined();
  });
});
