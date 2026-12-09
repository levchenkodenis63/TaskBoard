import { bestEffortCleanup } from './best-effort';
import { sha256Hex } from './crypto';

/**
 * Минимальное ограничение частоты попыток входа (ARCHITECTURE.md §3).
 * Fixed-window счётчик в D1, ключ — только хэш IP: адрес не хранится.
 * Применяется до записи state в D1, чтобы не создавать строки для спама.
 */

export const AUTH_RATE_LIMIT_WINDOW_SECONDS = 60;
export const AUTH_RATE_LIMIT_MAX_ATTEMPTS = 10;

/** Retention счётчиков: окна старше этого значения удаляются по ходу работы. */
const RATE_LIMIT_RETENTION_SECONDS = 300;

export interface RateLimitInput {
  readonly db: D1Database;
  readonly request: Request;
  readonly nowSeconds: number;
  readonly scope: string;
  readonly maxAttempts?: number;
  readonly windowSeconds?: number;
}

export type RateLimitDecision =
  | { readonly ok: true; readonly remaining: number }
  | { readonly ok: false; readonly retryAfterSeconds: number };

/**
 * Клиентский IP берётся из `CF-Connecting-IP`, который выставляет Cloudflare.
 * Без этого заголовка (локальная разработка, синтетические тесты) лимит
 * не применяется: доверять подставному X-Forwarded-For нельзя.
 */
function clientKey(request: Request): string | undefined {
  const value = request.headers.get('cf-connecting-ip')?.trim();
  if (!value || value.length === 0 || value.length > 64) {
    return undefined;
  }
  return value;
}

export async function checkRateLimit(input: RateLimitInput): Promise<RateLimitDecision> {
  const maxAttempts = input.maxAttempts ?? AUTH_RATE_LIMIT_MAX_ATTEMPTS;
  const windowSeconds = input.windowSeconds ?? AUTH_RATE_LIMIT_WINDOW_SECONDS;
  const key = clientKey(input.request);
  if (!key) {
    return { ok: true, remaining: maxAttempts };
  }

  const keyHash = await sha256Hex(`${input.scope}:${key}`);
  const windowStart = Math.floor(input.nowSeconds / windowSeconds) * windowSeconds;

  await input.db
    .prepare(
      `INSERT INTO auth_rate_limits (key_hash, window_start, count)
       VALUES (?, ?, 1)
       ON CONFLICT (key_hash, window_start) DO UPDATE SET count = count + 1`,
    )
    .bind(keyHash, windowStart)
    .run();

  const row = await input.db
    .prepare('SELECT count FROM auth_rate_limits WHERE key_hash = ? AND window_start = ?')
    .bind(keyHash, windowStart)
    .first<{ count: number }>();

  // Уборка старых окон не должна влиять на решение по лимиту.
  await bestEffortCleanup(() =>
    input.db
      .prepare('DELETE FROM auth_rate_limits WHERE window_start < ?')
      .bind(windowStart - RATE_LIMIT_RETENTION_SECONDS)
      .run(),
  );

  const used = row?.count ?? 0;
  if (used > maxAttempts) {
    return {
      ok: false,
      retryAfterSeconds: Math.max(1, windowStart + windowSeconds - input.nowSeconds),
    };
  }
  return { ok: true, remaining: maxAttempts - used };
}
