import type { Hono } from 'hono';
import type { AppDependencies } from '../deps';
import type { Env } from '../env';
import type { AppVariables } from '../types';
import { loadBotConfig, secretMatches, WEBHOOK_SECRET_HEADER } from '../bot/config';
import { TelegramApi } from '../bot/api';
import { handleParsedUpdate } from '../bot/handler';
import { parseUpdate } from '../bot/parse';
import { jsonError } from '../http/errors';
import { isJsonContentType, readJsonBody } from '../http/request';

/**
 * POST /telegram/webhook (API.md §2, §4).
 * Порядок проверок: конфигурация → секретный заголовок → тип тела → размер и
 * разбор Update. Неверный секрет отклоняется до D1 и Telegram; `no-store`
 * ставится префиксным middleware приложения. Собственная проверка подлинности
 * webhook не ослабляет действующую защиту `/api/*`.
 */

/** Telegram Update с запасом по размеру; лимит тела — жёсткий бюджет входа. */
export const MAX_TELEGRAM_BODY_BYTES = 32 * 1024;

export function registerTelegramRoutes(
  app: Hono<{ Bindings: Env; Variables: AppVariables }>,
  deps: AppDependencies,
): void {
  app.post('/telegram/webhook', async (c) => {
    const loaded = loadBotConfig(c.env);
    if (!loaded.ok) {
      return jsonError(c, 503, 'TEMPORARILY_UNAVAILABLE', 'Обработка обновлений недоступна');
    }
    const { config } = loaded;

    if (!(await secretMatches(config.secret, c.req.header(WEBHOOK_SECRET_HEADER) ?? null))) {
      return jsonError(c, 403, 'FORBIDDEN', 'Запрос отклонён');
    }

    if (!isJsonContentType(c.req.header('content-type'))) {
      return jsonError(c, 415, 'INVALID_REQUEST', 'Ожидается application/json');
    }

    const body = await readJsonBody(c.req.raw, MAX_TELEGRAM_BODY_BYTES);
    if (!body.ok) {
      if (body.reason === 'too_large') {
        return jsonError(c, 413, 'PAYLOAD_TOO_LARGE', 'Тело запроса слишком большое');
      }
      return jsonError(c, 400, 'INVALID_REQUEST', 'Ожидается JSON-объект Update');
    }

    const parsed = parseUpdate(body.value);
    if (parsed.kind === 'invalid') {
      return jsonError(c, 400, 'INVALID_REQUEST', 'Повреждённый Update');
    }
    if (parsed.kind === 'ignored') {
      return c.json({ ok: true });
    }

    const api = new TelegramApi({ fetch: deps.fetch, token: config.botToken });
    await handleParsedUpdate(
      {
        db: c.env.DB,
        nowSeconds: deps.nowSeconds(),
        appOrigin: config.appOrigin,
        api,
      },
      parsed,
    );

    // 200 после commit: завершённая обработка и дубликат не требуют повтора.
    return c.json({ ok: true });
  });
}
