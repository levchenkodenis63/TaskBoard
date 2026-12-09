import type { Hono } from 'hono';
import type { Env } from '../env';
import type { AppVariables } from '../types';
import type { AppDependencies } from '../deps';
import {
  AuthConfigError,
  loadBaseAuthConfig,
  loadBotToken,
  loadOidcAuthConfig,
} from '../auth/config';
import {
  type CookieSettings,
  readCookie,
  serializeCookie,
  serializeDeletionCookie,
} from '../auth/cookies';
import {
  AUTH_FLOW_TTL_SECONDS,
  consumeAuthFlow,
  createAuthFlow,
  sanitizeReturnPath,
} from '../auth/flows';
import { extractVerifiedIdentity, findUserByTelegramId, resolveLinkedUser } from '../auth/identity';
import { exchangeInitDataForSession, InitDataError, validateInitData } from '../auth/init-data';
import { checkRateLimit } from '../auth/rate-limit';
import {
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  IdTokenError,
  loadProviderMetadata,
  OidcProviderError,
  verifyIdTokenWithProvider,
} from '../auth/oidc';
import {
  findActiveSession,
  issueSession,
  readSessionToken,
  revokeSession,
  sessionCookie,
} from '../auth/session';
import { type AppContext, jsonError } from '../http/errors';
import { readJsonBody } from '../http/request';
import { createRequireAuth } from '../middleware/auth';

/**
 * Маршруты авторизации API.md §2: вход через Telegram OIDC, обмен Mini App
 * initData, текущий пользователь и выход.
 */

const MAX_INIT_DATA_LENGTH = 8192;

function appendCookie(c: AppContext, value: string): void {
  c.header('Set-Cookie', value, { append: true });
}

function flowCookie(settings: CookieSettings, binding: string): string {
  return serializeCookie(settings.flowName, binding, {
    maxAgeSeconds: AUTH_FLOW_TTL_SECONDS,
    secure: settings.secure,
  });
}

function badConfig(c: AppContext): Response {
  return jsonError(c, 503, 'TEMPORARILY_UNAVAILABLE', 'Авторизация временно недоступна');
}

/** Лимит попыток входа проверяется до записи state в D1. */
async function enforceStartRateLimit(
  c: AppContext,
  nowSeconds: number,
): Promise<Response | undefined> {
  const decision = await checkRateLimit({
    db: c.env.DB,
    request: c.req.raw,
    nowSeconds,
    scope: 'auth-start',
  });
  if (decision.ok) {
    return undefined;
  }
  c.header('Retry-After', String(decision.retryAfterSeconds));
  return jsonError(c, 429, 'RATE_LIMITED', 'Слишком много попыток входа, повторите позже');
}

export function registerAuthRoutes(
  app: Hono<{ Bindings: Env; Variables: AppVariables }>,
  deps: AppDependencies,
): void {
  const requireAuth = createRequireAuth(deps.nowSeconds);

  // GET /auth/telegram/start — 302 в Telegram OIDC.
  app.get('/auth/telegram/start', async (c) => {
    let config;
    try {
      config = loadOidcAuthConfig(c.env);
    } catch (error) {
      if (error instanceof AuthConfigError) {
        return badConfig(c);
      }
      throw error;
    }

    // Лимит проверяется до обращения к провайдеру и до записи state в D1.
    const rateLimited = await enforceStartRateLimit(c, deps.nowSeconds());
    if (rateLimited) {
      return rateLimited;
    }

    let metadata;
    try {
      metadata = await loadProviderMetadata(deps.fetch, config.issuer, deps.nowSeconds());
    } catch (error) {
      if (error instanceof OidcProviderError) {
        return jsonError(c, 503, 'TEMPORARILY_UNAVAILABLE', 'Провайдер входа недоступен');
      }
      throw error;
    }

    const returnPath = sanitizeReturnPath(c.req.query('return')) ?? '/';
    const flow = await createAuthFlow(c.env.DB, {
      redirectUri: config.redirectUri,
      returnPath,
      nowSeconds: deps.nowSeconds(),
    });

    appendCookie(c, flowCookie(config.cookies, flow.binding));

    const authorizationUrl = buildAuthorizationUrl({
      authorizationEndpoint: metadata.authorizationEndpoint,
      clientId: config.clientId,
      redirectUri: config.redirectUri,
      state: flow.state,
      nonce: flow.nonce,
      codeChallenge: flow.codeChallenge,
    });
    return c.redirect(authorizationUrl, 302);
  });

  // GET /auth/telegram/callback — проверка state/nonce, обмен code, cookie, redirect.
  app.get('/auth/telegram/callback', async (c) => {
    if (c.req.query('error')) {
      return jsonError(c, 400, 'INVALID_REQUEST', 'Провайдер входа вернул ошибку');
    }
    const code = c.req.query('code');
    const state = c.req.query('state');
    if (!code || !state) {
      return jsonError(c, 400, 'INVALID_REQUEST', 'Отсутствуют code или state');
    }

    let config;
    try {
      config = loadOidcAuthConfig(c.env);
    } catch (error) {
      if (error instanceof AuthConfigError) {
        return badConfig(c);
      }
      throw error;
    }

    const binding = readCookie(c.req.header('cookie'), config.cookies.flowName);
    if (!binding) {
      return jsonError(c, 403, 'CSRF_FAILED', 'Проверка state не пройдена');
    }

    const consumed = await consumeAuthFlow(c.env.DB, {
      state,
      binding,
      nowSeconds: deps.nowSeconds(),
    });
    if (!consumed.ok) {
      return jsonError(c, 403, 'CSRF_FAILED', 'Проверка state не пройдена');
    }

    let idToken: string;
    let verified;
    try {
      const metadata = await loadProviderMetadata(deps.fetch, config.issuer, deps.nowSeconds());
      idToken = await exchangeAuthorizationCode(deps.fetch, metadata, {
        code,
        redirectUri: consumed.flow.redirectUri,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        codeVerifier: consumed.flow.codeVerifier,
      });
      verified = await verifyIdTokenWithProvider({
        fetch: deps.fetch,
        metadata,
        token: idToken,
        audience: config.clientId,
        nowSeconds: deps.nowSeconds(),
        expectedNonce: consumed.flow.nonce,
      });
    } catch (error) {
      if (error instanceof OidcProviderError) {
        return jsonError(c, 503, 'TEMPORARILY_UNAVAILABLE', 'Провайдер входа недоступен');
      }
      if (error instanceof IdTokenError) {
        return jsonError(c, 401, 'UNAUTHENTICATED', 'Не удалось подтвердить вход');
      }
      throw error;
    }

    const claims = extractVerifiedIdentity(verified.claims);
    if (!claims.ok) {
      if (claims.reason === 'missing_phone' || claims.reason === 'phone_not_verified') {
        return jsonError(
          c,
          403,
          'PHONE_LINK_REQUIRED',
          'Для входа нужен подтверждённый номер телефона. Повторите вход и разрешите передачу телефона.',
        );
      }
      return jsonError(c, 401, 'UNAUTHENTICATED', 'Не удалось подтвердить вход');
    }

    const nowIso = new Date(deps.nowSeconds() * 1000).toISOString();
    const linked = await resolveLinkedUser(c.env.DB, claims.identity, nowIso);
    if (!linked.ok) {
      return jsonError(
        c,
        409,
        'IDENTITY_CONFLICT',
        'Идентификаторы Telegram не совпадают с сохранённой учётной записью',
      );
    }

    const session = await issueSession(c.env.DB, linked.userId, deps.nowSeconds(), config.cookies);
    appendCookie(c, session.cookie);
    appendCookie(c, serializeDeletionCookie(config.cookies.flowName, config.cookies.secure));
    return c.redirect(consumed.flow.returnPath, 302);
  });

  // POST /api/v1/auth/miniapp — обмен подписанного initData на сессию.
  app.post('/api/v1/auth/miniapp', async (c) => {
    const body = await readJsonBody(c.req.raw);
    if (!body.ok) {
      if (body.reason === 'too_large') {
        return jsonError(c, 413, 'PAYLOAD_TOO_LARGE', 'Тело запроса слишком большое');
      }
      return jsonError(c, 400, 'VALIDATION_ERROR', 'Ожидается JSON-объект');
    }
    if (typeof body.value !== 'object' || body.value === null || Array.isArray(body.value)) {
      return jsonError(c, 400, 'VALIDATION_ERROR', 'Ожидается JSON-объект');
    }
    const fields = Object.keys(body.value);
    if (fields.length !== 1 || fields[0] !== 'initData') {
      return jsonError(c, 400, 'VALIDATION_ERROR', 'Ожидается единственное поле initData');
    }
    const initData = (body.value as Record<string, unknown>)['initData'];
    if (typeof initData !== 'string' || initData.length === 0 || initData.length > MAX_INIT_DATA_LENGTH) {
      return jsonError(c, 400, 'VALIDATION_ERROR', 'initData отсутствует или слишком длинный');
    }

    let base;
    let botToken: string;
    try {
      base = loadBaseAuthConfig(c.env);
      botToken = loadBotToken(c.env);
    } catch (error) {
      if (error instanceof AuthConfigError) {
        return badConfig(c);
      }
      throw error;
    }

    let validated;
    try {
      validated = await validateInitData(initData, {
        botToken,
        nowSeconds: deps.nowSeconds(),
      });
    } catch (error) {
      if (error instanceof InitDataError) {
        return jsonError(c, 401, 'UNAUTHENTICATED', 'initData отклонён');
      }
      throw error;
    }

    // Сначала проверяем привязку: отказ непривязанному аккаунту не расходует
    // initData, поэтому обмен возможен после привязки, пока данные действительны.
    const user = await findUserByTelegramId(c.env.DB, validated.telegramId);
    if (!user) {
      return jsonError(
        c,
        403,
        'PHONE_LINK_REQUIRED',
        'Сначала войдите через Telegram на сайте, чтобы привязать подтверждённый телефон',
      );
    }

    // Погашение initData и создание сессии — одна атомарная операция D1.
    const exchange = await exchangeInitDataForSession(c.env.DB, {
      data: validated,
      userId: user.id,
      nowSeconds: deps.nowSeconds(),
    });
    if (exchange.outcome !== 'exchanged') {
      return jsonError(c, 403, 'FORBIDDEN', 'initData уже был использован');
    }

    appendCookie(c, sessionCookie(exchange.session.token, base.cookies));
    return c.json({ user: { id: user.id } }, 200);
  });

  // GET /api/v1/me — текущий пользователь или 401.
  app.get('/api/v1/me', requireAuth, (c) => {
    const auth = c.get('auth');
    if (!auth) {
      return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');
    }
    return c.json({ user: { id: auth.userId } }, 200);
  });

  // POST /api/v1/auth/logout — отзыв текущей сессии, 204.
  app.post('/api/v1/auth/logout', async (c) => {
    let config;
    try {
      config = loadBaseAuthConfig(c.env);
    } catch (error) {
      if (error instanceof AuthConfigError) {
        return badConfig(c);
      }
      throw error;
    }

    const cookieHeader = c.req.header('cookie');
    const token = readSessionToken(cookieHeader, config.cookies);
    if (token) {
      const session = await findActiveSession(c.env.DB, token, deps.nowSeconds());
      if (session) {
        await revokeSession(c.env.DB, session.tokenHash);
      }
    }

    appendCookie(c, serializeDeletionCookie(config.cookies.sessionName, config.cookies.secure));
    return c.body(null, 204);
  });
}
