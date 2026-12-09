import { createHmac, timingSafeEqual } from 'node:crypto';
import { sha256Hex } from './crypto.ts';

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
  | 'invalid_user'
  | 'replayed_init_data';

export class InitDataError extends Error {
  override readonly name = 'InitDataError';

  constructor(readonly code: InitDataErrorCode) {
    super(`initData rejected: ${code}`);
  }
}

export interface ValidatedInitData {
  userId: string;
  authDate: number;
  dataHash: string;
}

export interface ValidateInitDataOptions {
  botToken: string;
  nowSeconds: number;
  maxAgeSeconds?: number;
  futureSkewSeconds?: number;
}

const DEFAULT_MAX_AGE_SECONDS = 5 * 60;
const DEFAULT_FUTURE_SKEW_SECONDS = 30;

function parseTelegramUser(rawUser: string): string {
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

function computeInitDataHash(params: URLSearchParams, botToken: string): string {
  const pairs: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key !== 'hash') {
      pairs.push(`${key}=${value}`);
    }
  }
  pairs.sort();
  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  return createHmac('sha256', secretKey).update(pairs.join('\n')).digest('hex');
}

export function validateTelegramInitData(
  rawInitData: string,
  options: ValidateInitDataOptions,
): ValidatedInitData {
  if (typeof rawInitData !== 'string' || rawInitData.length === 0) {
    throw new InitDataError('malformed');
  }

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(rawInitData);
  } catch {
    throw new InitDataError('malformed');
  }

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

  const computedHash = computeInitDataHash(params, options.botToken);
  const providedBytes = Buffer.from(providedHash.toLowerCase(), 'hex');
  const computedBytes = Buffer.from(computedHash, 'hex');
  if (
    providedBytes.length !== computedBytes.length ||
    !timingSafeEqual(providedBytes, computedBytes)
  ) {
    throw new InitDataError('invalid_signature');
  }

  const rawAuthDate = params.get('auth_date');
  if (!rawAuthDate) {
    throw new InitDataError('missing_auth_date');
  }
  if (!/^\d+$/.test(rawAuthDate)) {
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
    userId: parseTelegramUser(rawUser),
    authDate,
    // Ключ replay-защиты — HMAC подписанного набора полей, а не порядок
    // query-параметров. Перестановка полей не должна обходить защиту.
    dataHash: sha256Hex(computedHash),
  };
}

export class InitDataExchangeStore {
  readonly #seen = new Map<string, number>();
  readonly #maxAgeSeconds: number;

  constructor(maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS) {
    if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds <= 0) {
      throw new Error('initData TTL must be a positive integer');
    }
    this.#maxAgeSeconds = maxAgeSeconds;
  }

  exchange(
    rawInitData: string,
    botToken: string,
    nowSeconds: number,
  ): ValidatedInitData {
    const validated = validateTelegramInitData(rawInitData, {
      botToken,
      nowSeconds,
      maxAgeSeconds: this.#maxAgeSeconds,
    });

    this.#prune(nowSeconds);
    if (this.#seen.has(validated.dataHash)) {
      throw new InitDataError('replayed_init_data');
    }

    this.#seen.set(validated.dataHash, nowSeconds + this.#maxAgeSeconds + 60);
    return validated;
  }

  #prune(nowSeconds: number): void {
    for (const [dataHash, expiresAt] of this.#seen) {
      if (nowSeconds >= expiresAt) {
        this.#seen.delete(dataHash);
      }
    }
  }
}
