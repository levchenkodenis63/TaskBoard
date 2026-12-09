import { bestEffortCleanup } from './best-effort';
import { hmacSha256, randomToken, sha256Hex, timingSafeEqualHex, toHex, utf8 } from './crypto';
import { createSessionRecord, type SessionRecord } from './session';

/**
 * Проверка подписанного Telegram Mini App initData по Bot API
 * (ARCHITECTURE.md §3, Mini App).
 */

const DEFAULT_MAX_AGE_SECONDS = 5 * 60;
const DEFAULT_FUTURE_SKEW_SECONDS = 30;
const RETENTION_EXTRA_SECONDS = 60;

export type InitDataErrorCode =
  | 'malformed'
  | 'duplicate_field'
  | 'missing_hash'
  | 'invalid_hash'
  | 'invalid_signature'
  | 'missing_auth_date'
  | 'invalid_auth_date'
  | 'stale_auth_date'
  | 'future_auth_date'
  | 'missing_user'
  | 'invalid_user';

export class InitDataError extends Error {
  override readonly name = 'InitDataError';

  constructor(readonly code: InitDataErrorCode) {
    super(`initData rejected: ${code}`);
  }
}

export interface ValidatedInitData {
  readonly telegramId: string;
  readonly authDate: number;
  /** Ключ одноразовости: SHA-256 от проверенной HMAC-подписи. */
  readonly dataHash: string;
}

export interface ValidateInitDataOptions {
  readonly botToken: string;
  readonly nowSeconds: number;
  readonly maxAgeSeconds?: number;
  readonly futureSkewSeconds?: number;
}

function parseUser(rawUser: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawUser);
  } catch {
    throw new InitDataError('invalid_user');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InitDataError('invalid_user');
  }
  const id = (parsed as Record<string, unknown>)['id'];
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new InitDataError('invalid_user');
  }
  return String(id);
}

async function computeSignature(params: URLSearchParams, botToken: string): Promise<string> {
  const pairs: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key !== 'hash') {
      pairs.push(`${key}=${value}`);
    }
  }
  pairs.sort();
  const secretKey = await hmacSha256(utf8('WebAppData'), utf8(botToken));
  const signature = await hmacSha256(secretKey, utf8(pairs.join('\n')));
  return toHex(signature);
}

export async function validateInitData(
  rawInitData: string,
  options: ValidateInitDataOptions,
): Promise<ValidatedInitData> {
  if (typeof rawInitData !== 'string' || rawInitData.length === 0) {
    throw new InitDataError('malformed');
  }
  if (options.botToken.length === 0) {
    throw new InitDataError('malformed');
  }

  const params = new URLSearchParams(rawInitData);
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) {
    throw new InitDataError('duplicate_field');
  }

  const providedHash = params.get('hash');
  if (!providedHash) {
    throw new InitDataError('missing_hash');
  }
  if (!/^[0-9a-f]{64}$/i.test(providedHash)) {
    throw new InitDataError('invalid_hash');
  }

  const expectedHash = await computeSignature(params, options.botToken);
  if (!timingSafeEqualHex(expectedHash, providedHash.toLowerCase())) {
    throw new InitDataError('invalid_signature');
  }

  const rawAuthDate = params.get('auth_date');
  if (!rawAuthDate) {
    throw new InitDataError('missing_auth_date');
  }
  if (!/^[0-9]{1,12}$/.test(rawAuthDate)) {
    throw new InitDataError('invalid_auth_date');
  }
  const authDate = Number(rawAuthDate);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    throw new InitDataError('invalid_auth_date');
  }

  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  const futureSkewSeconds = options.futureSkewSeconds ?? DEFAULT_FUTURE_SKEW_SECONDS;
  if (options.nowSeconds - authDate > maxAgeSeconds) {
    throw new InitDataError('stale_auth_date');
  }
  if (authDate - options.nowSeconds > futureSkewSeconds) {
    throw new InitDataError('future_auth_date');
  }

  const rawUser = params.get('user');
  if (!rawUser) {
    throw new InitDataError('missing_user');
  }

  return {
    telegramId: parseUser(rawUser),
    authDate,
    dataHash: await sha256Hex(expectedHash),
  };
}

export type InitDataExchange =
  | { readonly outcome: 'exchanged'; readonly session: SessionRecord }
  | { readonly outcome: 'replayed' };

/**
 * Атомарный обмен initData на сессию: погашение и вставка сессии выполняются
 * одним D1 batch (транзакция). Побеждает ровно один обмен, сбой вставки сессии
 * откатывает погашение, повторные данные не дают вторую сессию.
 */
export async function exchangeInitDataForSession(
  db: D1Database,
  input: {
    readonly data: ValidatedInitData;
    readonly userId: string;
    readonly nowSeconds: number;
    readonly maxAgeSeconds?: number;
  },
): Promise<InitDataExchange> {
  const maxAgeSeconds = input.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  const nowIso = new Date(input.nowSeconds * 1000).toISOString();
  const expiresAt = new Date(
    (input.nowSeconds + maxAgeSeconds + RETENTION_EXTRA_SECONDS) * 1000,
  ).toISOString();
  // Уникальный идентификатор обмена связывает погашение со вставкой сессии:
  // вставка сессии сработает только для строки, созданной этим запросом.
  const exchangeId = randomToken(16);
  const record = await createSessionRecord(input.userId, input.nowSeconds);

  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO used_init_data (data_hash, telegram_id, exchange_id, used_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .bind(input.data.dataHash, input.data.telegramId, exchangeId, nowIso, expiresAt),
    db
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
         SELECT ?, ?, ?, ?
         FROM used_init_data
         WHERE data_hash = ? AND exchange_id = ?`,
      )
      .bind(
        record.tokenHash,
        record.userId,
        record.createdAt,
        record.expiresAt,
        input.data.dataHash,
        exchangeId,
      ),
  ]);

  if ((results[1]?.meta.changes ?? 0) !== 1) {
    return { outcome: 'replayed' };
  }

  // Обмен уже зафиксирован: уборка истёкших записей не должна лишать клиента
  // выданной сессии (иначе повтор того же initData был бы отклонён как replay).
  await bestEffortCleanup(() =>
    db.prepare('DELETE FROM used_init_data WHERE expires_at <= ?').bind(nowIso).run(),
  );
  return { outcome: 'exchanged', session: record };
}
