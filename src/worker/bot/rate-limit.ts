import { sha256Hex } from '../auth/crypto';

/**
 * Ограничение частоты записей на actor (TASK.md «Границы безопасности»).
 * Применяется только после проверки секрета webhook и привязки пользователя,
 * поэтому легитимные доставки Telegram не упираются в общий IP-лимит.
 * Fixed-window счётчик хранится в служебной таблице счётчиков как хэш
 * `bot-write:<telegram id>`: сам идентификатор и текст задач не сохраняются.
 */

export const BOT_WRITE_WINDOW_SECONDS = 60;
export const BOT_WRITE_MAX_ATTEMPTS = 20;

export type BotWriteLimitDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfterSeconds: number };

export async function checkBotWriteLimit(
  db: D1Database,
  actorId: string,
  nowSeconds: number,
  maxAttempts: number = BOT_WRITE_MAX_ATTEMPTS,
): Promise<BotWriteLimitDecision> {
  const keyHash = await sha256Hex(`bot-write:${actorId}`);
  const windowStart = Math.floor(nowSeconds / BOT_WRITE_WINDOW_SECONDS) * BOT_WRITE_WINDOW_SECONDS;

  await db
    .prepare(
      `INSERT INTO auth_rate_limits (key_hash, window_start, count)
       VALUES (?, ?, 1)
       ON CONFLICT (key_hash, window_start) DO UPDATE SET count = count + 1`,
    )
    .bind(keyHash, windowStart)
    .run();

  const row = await db
    .prepare('SELECT count FROM auth_rate_limits WHERE key_hash = ? AND window_start = ?')
    .bind(keyHash, windowStart)
    .first<{ count: number }>();

  if ((row?.count ?? 0) > maxAttempts) {
    return {
      ok: false,
      retryAfterSeconds: Math.max(1, windowStart + BOT_WRITE_WINDOW_SECONDS - nowSeconds),
    };
  }
  return { ok: true };
}
