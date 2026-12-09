import { describe, expect, it } from 'vitest';
import { createApp } from '../src/worker/app';
import { createHarness, readSetCookies, type Harness } from './support/harness';
import { buildInitData } from './support/init-data';

/**
 * Конкурентные и «переживающие перезапуск» сценарии одноразовых операций:
 * state OIDC и initData Mini App. Погашение хранится в D1, а не в памяти.
 */

async function postMiniApp(harness: Harness, initData: string, app = harness.app): Promise<Response> {
  return app.request(
    `${harness.origin}/api/v1/auth/miniapp`,
    {
      method: 'POST',
      headers: { origin: harness.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ initData }),
    },
    harness.env,
  );
}

describe('конкурентный OIDC callback', () => {
  it('из параллельных callback с одним state проходит ровно один', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      const responses = await Promise.all([
        harness.callback({ state: started.state, code: started.code, flowCookie: started.flowCookie }),
        harness.callback({ state: started.state, code: started.code, flowCookie: started.flowCookie }),
        harness.callback({ state: started.state, code: started.code, flowCookie: started.flowCookie }),
      ]);

      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([302, 403, 403]);
      expect(harness.count('users')).toBe(1);
      expect(harness.count('sessions')).toBe(1);
      const sessionCookies = responses.flatMap((response) =>
        readSetCookies(response).filter((cookie) =>
          cookie.startsWith(`${harness.cookies.sessionName}=`),
        ),
      );
      expect(sessionCookies).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  it('параллельный первый вход одного ID создаёт одного пользователя', async () => {
    const harness = createHarness();
    try {
      // Два браузера: разные state/nonce/PKCE, один и тот же аккаунт Telegram.
      const first = await harness.start();
      const second = await harness.start();

      const responses = await Promise.all([
        harness.callback({
          state: first.state,
          code: first.code,
          flowCookie: first.flowCookie,
        }),
        harness.callback({
          state: second.state,
          code: second.code,
          flowCookie: second.flowCookie,
        }),
      ]);

      expect(responses.map((response) => response.status)).toEqual([302, 302]);
      expect(harness.count('users')).toBe(1);
      expect(harness.count('sessions')).toBe(2);
    } finally {
      harness.close();
    }
  });
});

describe('конкурентный обмен initData', () => {
  it('из параллельных обменов одного initData сессию получает ровно один', async () => {
    const harness = createHarness();
    try {
      await harness.login();
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });

      const responses = await Promise.all(
        Array.from({ length: 5 }, () => postMiniApp(harness, initData)),
      );
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([200, 403, 403, 403, 403]);
      expect(harness.count('sessions')).toBe(2);
      expect(harness.count('used_init_data')).toBe(1);
    } finally {
      harness.close();
    }
  });
});

describe('перезапуск Worker', () => {
  it('погашенный initData отклоняется и после пересоздания приложения', async () => {
    const harness = createHarness();
    try {
      await harness.login();
      const initData = buildInitData({ botToken: harness.botToken, now: harness.now });
      const first = await postMiniApp(harness, initData);
      expect(first.status).toBe(200);

      const restarted = createApp({
        nowSeconds: () => harness.now,
        fetch: harness.provider.fetch,
      });
      const replay = await postMiniApp(harness, initData, restarted);
      expect(replay.status).toBe(403);
      expect(harness.count('sessions')).toBe(2);
    } finally {
      harness.close();
    }
  });

  it('погашенный state отклоняется и после пересоздания приложения', async () => {
    const harness = createHarness();
    try {
      const started = await harness.start();
      const first = await harness.callback({
        state: started.state,
        code: started.code,
        flowCookie: started.flowCookie,
      });
      expect(first.status).toBe(302);

      const restarted = createApp({
        nowSeconds: () => harness.now,
        fetch: harness.provider.fetch,
      });
      const query = new URLSearchParams({ code: started.code, state: started.state });
      const replay = await restarted.request(
        `${harness.origin}/auth/telegram/callback?${query.toString()}`,
        { headers: { cookie: `${harness.cookies.flowName}=${started.flowCookie ?? ''}` } },
        harness.env,
      );
      expect(replay.status).toBe(403);
      expect(harness.count('sessions')).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('сессия, выданная до перезапуска, продолжает работать', async () => {
    const harness = createHarness();
    try {
      const login = await harness.login();
      const restarted = createApp({
        nowSeconds: () => harness.now,
        fetch: harness.provider.fetch,
      });
      const me = await restarted.request(
        `${harness.origin}/api/v1/me`,
        { headers: { cookie: login.sessionCookie ?? '' } },
        harness.env,
      );
      expect(me.status).toBe(200);
    } finally {
      harness.close();
    }
  });
});
