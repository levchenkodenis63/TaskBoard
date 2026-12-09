import { type AppMiddleware, jsonError } from '../http/errors';
import { isJsonContentType } from '../http/request';

/**
 * CSRF-защита unsafe-методов: same-origin Origin и JSON content type
 * (ARCHITECTURE.md §3). Ожидаемый origin — origin самого запроса, поэтому
 * подмена заголовка с чужого сайта отклоняется.
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function sameOrigin(origin: string, expected: string): boolean {
  try {
    return new URL(origin).origin === expected;
  } catch {
    return false;
  }
}

export const csrfProtection: AppMiddleware = async (c, next) => {
  if (SAFE_METHODS.has(c.req.method.toUpperCase())) {
    await next();
    return undefined;
  }

  const expectedOrigin = new URL(c.req.url).origin;
  const origin = c.req.header('origin');
  if (!origin || !sameOrigin(origin, expectedOrigin)) {
    return jsonError(c, 403, 'CSRF_FAILED', 'Запрос отклонён проверкой origin');
  }

  // Только точный MIME-тип application/json (с допустимыми параметрами):
  // суффиксы вида `application/*+json` не принимаются.
  if (!isJsonContentType(c.req.header('content-type'))) {
    return jsonError(c, 400, 'INVALID_REQUEST', 'Ожидается application/json');
  }

  await next();
  return undefined;
};
