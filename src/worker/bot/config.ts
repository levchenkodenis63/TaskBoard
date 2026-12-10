import { loadBaseAuthConfig } from '../auth/config';
import { sha256Hex, timingSafeEqualHex } from '../auth/crypto';
import type { Env } from '../env';

/**
 * Конфигурация webhook (API.md §2, §4; TASK.md «Приём webhook»).
 * Секрет webhook отдельный от bot token и никогда не попадает в ответы,
 * логи или отчёты. Формат заголовка Telegram: 1–256 символов A–Z, a–z, 0–9,
 * `_` и `-`, поэтому неверная конфигурация закрывает маршрут нейтральным 503
 * ещё до чтения тела, D1 и исходящих вызовов.
 */

export const WEBHOOK_SECRET_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
export const WEBHOOK_SECRET_HEADER = 'X-Telegram-Bot-Api-Secret-Token';

export interface BotConfig {
  readonly secret: string;
  readonly botToken: string;
  readonly appOrigin: string;
}

export type BotConfigResult =
  | { readonly ok: true; readonly config: BotConfig }
  | { readonly ok: false; readonly reason: 'unavailable' };

export function loadBotConfig(env: Env): BotConfigResult {
  const secret = typeof env.TELEGRAM_WEBHOOK_SECRET === 'string' ? env.TELEGRAM_WEBHOOK_SECRET : '';
  const token = typeof env.TELEGRAM_BOT_TOKEN === 'string' ? env.TELEGRAM_BOT_TOKEN.trim() : '';

  if (!WEBHOOK_SECRET_PATTERN.test(secret)) {
    return { ok: false, reason: 'unavailable' };
  }
  // Bot token — `<digits>:<base64url-подобная часть>`; формат проверяется
  // консервативно: без пробелов и управляющих символов, разумной длины.
  if (token.length < 5 || token.length > 512 || !/^[0-9]+:[A-Za-z0-9_-]+$/.test(token)) {
    return { ok: false, reason: 'unavailable' };
  }

  try {
    const base = loadBaseAuthConfig(env);
    return { ok: true, config: { secret, botToken: token, appOrigin: base.appOrigin } };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

/**
 * Сравнение секрета без зависимости времени от совпавшего префикса:
 * обе стороны хэшируются, затем сравниваются байты одинаковой длины.
 */
export async function secretMatches(expected: string, provided: string | null): Promise<boolean> {
  if (typeof provided !== 'string' || provided.length === 0) {
    return false;
  }
  const [left, right] = await Promise.all([sha256Hex(expected), sha256Hex(provided)]);
  return timingSafeEqualHex(left, right);
}
