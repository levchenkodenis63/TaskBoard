import { loadBaseAuthConfig } from '../auth/config';
import { serializeDeletionCookie } from '../auth/cookies';
import { findActiveSession, readSessionToken } from '../auth/session';
import { type AppMiddleware, jsonError } from '../http/errors';

/**
 * Необязательная привязка запроса к ожидаемому пользователю (TSK-010).
 * Новая оболочка присылает его вместе с cookie-сессией, чтобы поздний ответ
 * на запрос прежнего пользователя не применился после смены cookie в соседней
 * вкладке. Cookie и серверный owner остаются единственным источником
 * полномочий: заголовок лишь сверяется с уже проверенной сессией, старым
 * клиентам он не нужен.
 */
export const EXPECTED_USER_HEADER = 'x-taskboard-expected-user';

function readExpectedUser(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;
  return trimmed;
}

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

    const expectedUser = readExpectedUser(c.req.header(EXPECTED_USER_HEADER));
    if (expectedUser !== null && expectedUser !== session.userId) {
      // Cookie уже принадлежит другому пользователю: данные не отдаются,
      // сессия нового владельца при этом сохраняется. Код ответа прежний,
      // поэтому существующие клиенты обрабатывают его как обычный 401.
      return jsonError(c, 401, 'UNAUTHENTICATED', 'Сессия изменилась, обновите приложение');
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
