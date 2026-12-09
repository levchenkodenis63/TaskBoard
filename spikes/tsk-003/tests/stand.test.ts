import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { sha256Base64Url } from '../src/crypto.ts';
import { createStandServer } from '../src/server.ts';
import type { StandConfig } from '../src/stand.ts';

const NOW = 1_800_000_000;
const USER_ID = 424242;
const ISSUER = 'https://provider.test';
const CLIENT_ID = 'synthetic-client';
const CLIENT_SECRET = 'synthetic-client-secret';
const BOT_TOKEN = 'synthetic-bot-token';
const WEBHOOK_SECRET = 'synthetic-webhook-secret';
const OIDC_SUB = 'synthetic-oidc-subject';
const PHONE = '+10000000000';

const config: StandConfig = {
  publicOrigin: 'https://stand.test',
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  botToken: BOT_TOKEN,
  webhookSecret: WEBHOOK_SECRET,
  discoveryUrl: `${ISSUER}/.well-known/openid-configuration`,
};

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const exportedPublicJwk = publicKey.export({ format: 'jwk' }) as {
  kty: 'RSA';
  n: string;
  e: string;
};
const jwk = {
  ...exportedPublicJwk,
  kid: 'e2e-key',
  alg: 'RS256',
  use: 'sig',
};

interface FakeProvider {
  fetchImpl: typeof fetch;
  expectedChallenge: string;
  nonce: string;
  includeNonce: boolean;
  identity: { sub: string; id: number | undefined };
  phone: string | undefined;
  phoneVerified: boolean | undefined;
  audience: unknown;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function encodeJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signIdToken(provider: FakeProvider): string {
  const header = { alg: 'RS256', typ: 'JWT', kid: 'e2e-key' };
  const claims: Record<string, unknown> = {
    iss: ISSUER,
    aud: provider.audience,
    sub: provider.identity.sub,
    exp: NOW + 300,
    iat: NOW,
  };
  if (provider.identity.id !== undefined) {
    claims['id'] = provider.identity.id;
  }
  if (provider.phone !== undefined) {
    claims['phone_number'] = provider.phone;
  }
  if (provider.phoneVerified !== undefined) {
    claims['phone_number_verified'] = provider.phoneVerified;
  }
  if (provider.includeNonce) {
    claims['nonce'] = provider.nonce;
  }
  const unsigned = `${encodeJson(header)}.${encodeJson(claims)}`;
  const signature = sign('RSA-SHA256', Buffer.from(unsigned), privateKey);
  return `${unsigned}.${signature.toString('base64url')}`;
}

function createFakeProvider(): FakeProvider {
  const provider: FakeProvider = {
    expectedChallenge: '',
    nonce: '',
    includeNonce: true,
    identity: { sub: OIDC_SUB, id: USER_ID },
    phone: PHONE,
    phoneVerified: true,
    audience: CLIENT_ID,
    fetchImpl: async (input, init) => {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (rawUrl === config.discoveryUrl) {
        return jsonResponse({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks`,
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        });
      }
      if (rawUrl === `${ISSUER}/jwks`) {
        return jsonResponse({ keys: [jwk] });
      }
      if (rawUrl === `${ISSUER}/token`) {
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        const form = new URLSearchParams(rawBody);
        if (form.get('code') !== 'one-time-code') {
          return jsonResponse({ error: 'invalid_grant' }, 400);
        }
        if (form.get('client_id') !== CLIENT_ID) {
          return jsonResponse({ error: 'invalid_client' }, 401);
        }
        if (form.get('client_secret') !== CLIENT_SECRET) {
          return jsonResponse({ error: 'invalid_client' }, 401);
        }
        const verifier = form.get('code_verifier') ?? '';
        if (sha256Base64Url(verifier) !== provider.expectedChallenge) {
          return jsonResponse({ error: 'invalid_grant' }, 400);
        }
        return jsonResponse({
          id_token: signIdToken(provider),
        });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    },
  };
  return provider;
}

interface OidcAttempt {
  state: string;
  binding: string;
  authorizationUrl: URL;
}

function configureAttempt(
  provider: FakeProvider,
  start: Response,
): OidcAttempt {
  const location = start.headers.get('location');
  const authorizationUrl = new URL(location ?? '');
  provider.expectedChallenge =
    authorizationUrl.searchParams.get('code_challenge') ?? '';
  provider.nonce = authorizationUrl.searchParams.get('nonce') ?? '';
  const state = authorizationUrl.searchParams.get('state');
  const binding = setCookie(start, '__Host-tb_oidc_binding');
  if (!state || !binding) {
    throw new Error('authorization request is incomplete');
  }
  return { state, binding, authorizationUrl };
}

async function completeAttempt(
  baseUrl: string,
  state: string,
  binding: string,
): Promise<Response> {
  return call(
    baseUrl,
    `/auth/callback?code=${encodeURIComponent('one-time-code')}&state=${encodeURIComponent(state)}`,
    { headers: { cookie: binding } },
  );
}

async function reportText(
  baseUrl: string,
  callback: Response,
): Promise<string> {
  const reportCookie = setCookie(callback, '__Host-tb_oidc_report');
  expect(reportCookie).toBeTruthy();
  if (!reportCookie) {
    throw new Error('OIDC report cookie is missing');
  }
  const report = await call(baseUrl, '/auth/result', {
    headers: { cookie: reportCookie },
  });
  expect(report.status).toBe(200);
  return report.text();
}

async function postInitData(
  baseUrl: string,
  initData: string,
): Promise<Response> {
  return call(baseUrl, '/api/miniapp/session', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: config.publicOrigin,
    },
    body: JSON.stringify({ initData }),
  });
}

async function postPrivateWebhook(
  baseUrl: string,
  userId: number,
  updateId: number,
): Promise<Response> {
  return call(baseUrl, '/telegram/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
    },
    body: JSON.stringify({
      update_id: updateId,
      message: {
        message_id: updateId,
        chat: { id: userId, type: 'private' },
        from: { id: userId, first_name: 'Synthetic' },
        text: '/start',
      },
    }),
  });
}

function buildInitData(options: {
  userId: number;
  authDate: number;
  queryId: string;
}): string {
  const fields: Record<string, string> = {
    auth_date: String(options.authDate),
    query_id: options.queryId,
    user: JSON.stringify({ id: options.userId, first_name: 'Synthetic' }),
  };
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const hash = createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

async function startStand(provider: FakeProvider): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = createStandServer(config, {
    fetchImpl: provider.fetchImpl,
    now: () => NOW,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server);
    throw new Error('stand did not bind to a TCP port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function call(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { redirect: 'manual', ...init });
}

function setCookie(response: Response, name: string): string | undefined {
  const values = response.headers.getSetCookie();
  for (const value of values) {
    const pair = value.split(';')[0];
    if (pair?.startsWith(`${name}=`)) {
      return pair;
    }
  }
  return undefined;
}

async function jsonBody(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe('TSK-003 runnable stand: сквозной сценарий с подставным провайдером', () => {
  it('OIDC → cookie → report → webhook → initData → compare, без вывода значений', async () => {
    const provider = createFakeProvider();
    const { baseUrl, close } = await startStand(provider);
    try {
      const start = await call(baseUrl, '/auth/start');
      expect(start.status).toBe(302);
      const attempt = configureAttempt(provider, start);
      expect(attempt.authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(attempt.authorizationUrl.searchParams.get('scope')).toBe('openid profile phone');
      expect(attempt.authorizationUrl.searchParams.has('nonce')).toBe(true);
      expect(attempt.authorizationUrl.searchParams.has('code_verifier')).toBe(false);

      const callback = await completeAttempt(baseUrl, attempt.state, attempt.binding);
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toBe('/auth/result');
      const session = setCookie(callback, '__Host-taskboard');
      expect(session).toBeTruthy();
      if (!session) {
        throw new Error('session cookie is missing');
      }

      const report = await reportText(baseUrl, callback);
      expect(report).toContain('name="viewport" content="width=device-width');
      expect(report).toContain('prefers-color-scheme: dark');
      expect(report).toContain('color-scheme: light dark');
      expect(report).toContain('font: 17px/1.55');
      expect(report).toContain('white-space: pre-wrap');
      expect(report).toContain('&quot;sessionIssued&quot;: true');
      expect(report).toContain('&quot;id&quot;');
      expect(report).toContain('&quot;type&quot;: &quot;number&quot;');
      expect(report).toContain('&quot;nonce&quot;');
      expect(report).not.toContain(String(USER_ID));
      expect(report).not.toContain(PHONE);
      expect(report).not.toContain(OIDC_SUB);

      const me = await call(baseUrl, '/me', { headers: { cookie: session } });
      expect(me.status).toBe(200);
      expect(await jsonBody(me)).toEqual({ authenticated: true });

      const webhook = await postPrivateWebhook(baseUrl, USER_ID, 1);
      expect(webhook.status).toBe(200);
      expect(await jsonBody(webhook)).toEqual({ ok: true });

      const compareOidcAndBot = await call(baseUrl, '/api/identity/compare', {
        headers: { cookie: session },
      });
      expect(compareOidcAndBot.status).toBe(200);
      expect(await jsonBody(compareOidcAndBot)).toEqual({
        oidcPresent: true,
        botApiPresent: true,
        miniAppPresent: false,
        oidcEqualsBotApi: true,
        oidcEqualsMiniApp: false,
        botApiEqualsMiniApp: false,
        allMatch: false,
      });

      const initData = buildInitData({
        userId: USER_ID,
        authDate: NOW,
        queryId: 'synthetic-e2e-query',
      });
      const miniApp = await postInitData(baseUrl, initData);
      expect(miniApp.status).toBe(200);
      expect(await jsonBody(miniApp)).toEqual({ authenticated: true });
      const miniSession = setCookie(miniApp, '__Host-taskboard');
      expect(miniSession).toBeTruthy();
      if (!miniSession) {
        throw new Error('Mini App session cookie is missing');
      }

      const compareAll = await call(baseUrl, '/api/identity/compare', {
        headers: { cookie: miniSession },
      });
      expect(compareAll.status).toBe(200);
      const compareBody = await jsonBody(compareAll);
      expect(compareBody).toEqual({
        oidcPresent: true,
        botApiPresent: true,
        miniAppPresent: true,
        oidcEqualsBotApi: true,
        oidcEqualsMiniApp: true,
        botApiEqualsMiniApp: true,
        allMatch: true,
      });
      expect(JSON.stringify(compareBody)).not.toContain(String(USER_ID));

      const replay = await postInitData(baseUrl, initData);
      expect(replay.status).toBe(409);
      expect(await jsonBody(replay)).toEqual({ error: 'replayed_init_data' });

      const reloaded = await call(baseUrl, '/me', {
        headers: { cookie: miniSession },
      });
      expect(reloaded.status).toBe(200);
      expect(await jsonBody(reloaded)).toEqual({ authenticated: true });

      const miniAppPage = await call(baseUrl, '/miniapp');
      expect(miniAppPage.status).toBe(200);
      const miniAppHtml = await miniAppPage.text();
      expect(miniAppHtml).toContain('name="viewport" content="width=device-width');
      expect(miniAppHtml).toContain('prefers-color-scheme: dark');
      expect(miniAppHtml).toContain('min-height: 52px');
      expect(miniAppHtml).toContain('checkSession');
      expect(miniAppHtml).toContain("fetch('/me'");
      expect(miniAppHtml).toContain('window.location.assign');

      const homePage = await call(baseUrl, '/');
      expect(homePage.status).toBe(200);
      const homeHtml = await homePage.text();
      expect(homeHtml).toContain('name="viewport" content="width=device-width');
      expect(homeHtml).toContain('prefers-color-scheme: dark');
      expect(homeHtml).toContain('font: 17px/1.55');
    } finally {
      await close();
    }
  });

  it('показывает неполные claims без выдачи сессии', async () => {
    const provider = createFakeProvider();
    provider.phone = undefined;
    provider.phoneVerified = undefined;
    const { baseUrl, close } = await startStand(provider);
    try {
      const firstStart = await call(baseUrl, '/auth/start');
      const firstAttempt = configureAttempt(provider, firstStart);
      const firstCallback = await completeAttempt(
        baseUrl,
        firstAttempt.state,
        firstAttempt.binding,
      );
      expect(firstCallback.status).toBe(302);
      expect(setCookie(firstCallback, '__Host-taskboard')).toBeUndefined();
      const firstReport = await reportText(baseUrl, firstCallback);
      expect(firstReport).toContain('&quot;phoneNumber&quot;');
      expect(firstReport).toContain('&quot;present&quot;: false');
      expect(firstReport).toContain('&quot;type&quot;: &quot;absent&quot;');
      expect(firstReport).toContain('&quot;sessionIssued&quot;: false');
      expect(firstReport).toContain('missing_phone');

      provider.phone = PHONE;
      provider.phoneVerified = false;
      const secondStart = await call(baseUrl, '/auth/start');
      const secondAttempt = configureAttempt(provider, secondStart);
      const secondCallback = await completeAttempt(
        baseUrl,
        secondAttempt.state,
        secondAttempt.binding,
      );
      expect(setCookie(secondCallback, '__Host-taskboard')).toBeUndefined();
      const secondReport = await reportText(baseUrl, secondCallback);
      expect(secondReport).toContain('&quot;phoneNumberVerified&quot;');
      expect(secondReport).toContain('&quot;verified&quot;: false');
      expect(secondReport).toContain('phone_not_verified');
      expect(secondReport).not.toContain(PHONE);
      expect(secondReport).not.toContain(String(USER_ID));
    } finally {
      await close();
    }
  });

  it('отклоняет callback без nonce и сохраняет отчёт без сессии', async () => {
    const provider = createFakeProvider();
    provider.includeNonce = false;
    const { baseUrl, close } = await startStand(provider);
    try {
      const start = await call(baseUrl, '/auth/start');
      const attempt = configureAttempt(provider, start);
      const callback = await completeAttempt(baseUrl, attempt.state, attempt.binding);
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toBe('/auth/result');
      expect(setCookie(callback, '__Host-taskboard')).toBeUndefined();
      const report = await reportText(baseUrl, callback);
      expect(report).toContain('&quot;nonce&quot;');
      expect(report).toContain('&quot;checked&quot;: true');
      expect(report).toContain('&quot;verified&quot;: false');
      expect(report).toContain('id_token_nonce');
      expect(report).toContain('&quot;sessionIssued&quot;: false');
    } finally {
      await close();
    }
  });

  it('ведёт непривязанного пользователя через OIDC и возвращает в Mini App', async () => {
    const provider = createFakeProvider();
    provider.identity = { sub: 'synthetic-new-user-sub', id: USER_ID + 1 };
    const { baseUrl, close } = await startStand(provider);
    try {
      const firstInitData = buildInitData({
        userId: USER_ID + 1,
        authDate: NOW,
        queryId: 'synthetic-first-entry-query',
      });
      const rejected = await postInitData(baseUrl, firstInitData);
      expect(rejected.status).toBe(403);
      const rejectedBody = await jsonBody(rejected);
      expect(rejectedBody).toEqual({
        error: 'telegram_account_not_linked',
        loginUrl: '/auth/start?returnTo=%2Fminiapp',
      });
      expect(setCookie(rejected, '__Host-taskboard')).toBeUndefined();

      const start = await call(baseUrl, '/auth/start?returnTo=%2Fminiapp');
      const attempt = configureAttempt(provider, start);
      const callback = await completeAttempt(baseUrl, attempt.state, attempt.binding);
      expect(callback.status).toBe(302);
      const session = setCookie(callback, '__Host-taskboard');
      expect(session).toBeTruthy();
      const report = await reportText(baseUrl, callback);
      expect(report).toContain('Вернуться в Mini App');
      expect(report).toContain('href="/miniapp"');

      const freshInitData = buildInitData({
        userId: USER_ID + 1,
        authDate: NOW,
        queryId: 'synthetic-fresh-query',
      });
      const accepted = await postInitData(baseUrl, freshInitData);
      expect(accepted.status).toBe(200);
      expect(await jsonBody(accepted)).toEqual({ authenticated: true });
      expect(setCookie(accepted, '__Host-taskboard')).toBeTruthy();
    } finally {
      await close();
    }
  });

  it('изолирует сравнение ID двух аккаунтов', async () => {
    const provider = createFakeProvider();
    const { baseUrl, close } = await startStand(provider);
    try {
      const accountA = USER_ID;
      const accountB = USER_ID + 10;

      provider.identity = { sub: 'sub-account-a', id: accountA };
      const startA = await call(baseUrl, '/auth/start');
      const attemptA = configureAttempt(provider, startA);
      const callbackA = await completeAttempt(baseUrl, attemptA.state, attemptA.binding);
      const sessionA = setCookie(callbackA, '__Host-taskboard');
      if (!sessionA) {
        throw new Error('session A is missing');
      }

      provider.identity = { sub: 'sub-account-b', id: accountB };
      const startB = await call(baseUrl, '/auth/start');
      const attemptB = configureAttempt(provider, startB);
      const callbackB = await completeAttempt(baseUrl, attemptB.state, attemptB.binding);
      const sessionB = setCookie(callbackB, '__Host-taskboard');
      if (!sessionB) {
        throw new Error('session B is missing');
      }

      expect((await postPrivateWebhook(baseUrl, accountB, 2)).status).toBe(200);
      const miniB = await postInitData(
        baseUrl,
        buildInitData({
          userId: accountB,
          authDate: NOW,
          queryId: 'synthetic-account-b',
        }),
      );
      expect(miniB.status).toBe(200);

      const compareB = await call(baseUrl, '/api/identity/compare', {
        headers: { cookie: sessionB },
      });
      expect(await jsonBody(compareB)).toEqual({
        oidcPresent: true,
        botApiPresent: true,
        miniAppPresent: true,
        oidcEqualsBotApi: true,
        oidcEqualsMiniApp: true,
        botApiEqualsMiniApp: true,
        allMatch: true,
      });

      const compareAWithoutOwnEvents = await call(baseUrl, '/api/identity/compare', {
        headers: { cookie: sessionA },
      });
      expect(await jsonBody(compareAWithoutOwnEvents)).toEqual({
        oidcPresent: true,
        botApiPresent: false,
        miniAppPresent: false,
        oidcEqualsBotApi: false,
        oidcEqualsMiniApp: false,
        botApiEqualsMiniApp: false,
        allMatch: false,
      });

      expect((await postPrivateWebhook(baseUrl, accountA, 3)).status).toBe(200);
      const miniA = await postInitData(
        baseUrl,
        buildInitData({
          userId: accountA,
          authDate: NOW,
          queryId: 'synthetic-account-a',
        }),
      );
      expect(miniA.status).toBe(200);

      const compareA = await call(baseUrl, '/api/identity/compare', {
        headers: { cookie: sessionA },
      });
      expect(await jsonBody(compareA)).toMatchObject({ allMatch: true });
      const compareBAfterA = await call(baseUrl, '/api/identity/compare', {
        headers: { cookie: sessionB },
      });
      expect(await jsonBody(compareBAfterA)).toMatchObject({ allMatch: true });
    } finally {
      await close();
    }
  });
});
