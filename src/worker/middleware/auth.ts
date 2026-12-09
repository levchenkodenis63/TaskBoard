import { loadBaseAuthConfig } from '../auth/config';
import { serializeDeletionCookie } from '../auth/cookies';
import { findActiveSession, readSessionToken } from '../auth/session';
import { type AppMiddleware, jsonError } from '../http/errors';

/**
 * Аутентификация по cookie-сессии для защищённых маршрутов.
 * Срок и валидность сессии проверяются на сервере; фронтенду не доверяем.
 */
export function createRequireAuth(nowSeconds: () => number): AppMiddleware {
  return async (c, next) => {
    let config;
    try {
      config = loadBaseAuthConfig(c.env);
    } catch {
      return jsonError(c, 503, 'TEMPORARILY_UNAVAILABLE', 'Сервис временно недоступен');
    }

    const token = readSessionToken(c.req.header('cookie'), config.cookies);
    if (!token) {
      return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');
    }

    const session = await findActiveSession(c.env.DB, token, nowSeconds());
    if (!session) {
      c.header(
        'Set-Cookie',
        serializeDeletionCookie(config.cookies.sessionName, config.cookies.secure),
      );
      return jsonError(c, 401, 'UNAUTHENTICATED', 'Сессия недействительна');
    }

    c.set('auth', {
      userId: session.userId,
      tokenHash: session.tokenHash,
      expiresAt: session.expiresAt,
    });
    await next();
    return undefined;
  };
}
