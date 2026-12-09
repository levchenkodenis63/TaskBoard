import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  InitDataError,
  InitDataExchangeStore,
  validateTelegramInitData,
  type InitDataErrorCode,
} from '../src/telegram';

const BOT_TOKEN = 'synthetic-test-bot-token-not-a-secret';
const NOW = 1_800_000_000;
const USER_ID = 424242;

interface InitDataOptions {
  authDate?: number;
  userId?: number;
  botToken?: string;
  queryId?: string;
  includeUser?: boolean;
  userRaw?: string;
}

function buildInitData(options: InitDataOptions = {}): string {
  const fields: Record<string, string> = {
    auth_date: String(options.authDate ?? NOW),
    query_id: options.queryId ?? 'synthetic-query-id',
  };
  if (options.includeUser !== false) {
    fields['user'] =
      options.userRaw ??
      JSON.stringify({
        id: options.userId ?? USER_ID,
        first_name: 'Synthetic',
        language_code: 'ru',
      });
  }
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData')
    .update(options.botToken ?? BOT_TOKEN)
    .digest();
  const hash = createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

function expectInitDataError(
  action: () => unknown,
  code: InitDataErrorCode,
): void {
  try {
    action();
    throw new Error('expected initData rejection');
  } catch (error) {
    expect(error).toBeInstanceOf(InitDataError);
    expect((error as InitDataError).code).toBe(code);
  }
}

function validate(rawInitData: string, nowSeconds = NOW) {
  return validateTelegramInitData(rawInitData, {
    botToken: BOT_TOKEN,
    nowSeconds,
    maxAgeSeconds: 5 * 60,
  });
}

describe('Telegram initData: положительный сценарий', () => {
  it('проверяет HMAC и свежесть auth_date, не доверяя данным без подписи', () => {
    const result = validate(buildInitData());
    expect(result.userId).toBe(String(USER_ID));
    expect(result.authDate).toBe(NOW);
    expect(result.dataHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('Telegram initData: негативные сценарии', () => {
  it('отклоняет неверную подпись бота', () => {
    const raw = buildInitData();
    expectInitDataError(
      () =>
        validateTelegramInitData(raw, {
          botToken: 'different-synthetic-bot-token',
          nowSeconds: NOW,
        }),
      'invalid_signature',
    );
  });

  it('отклоняет подмену user после подписи', () => {
    const url = new URLSearchParams(buildInitData());
    url.set(
      'user',
      JSON.stringify({ id: USER_ID + 1, first_name: 'Synthetic' }),
    );
    expectInitDataError(() => validate(url.toString()), 'invalid_signature');
  });

  it('отклоняет просроченный auth_date (старше 5 минут)', () => {
    expectInitDataError(
      () => validate(buildInitData({ authDate: NOW - 301 })),
      'stale_auth_date',
    );
  });

  it('отклоняет auth_date из будущего сверх допуска', () => {
    expectInitDataError(
      () => validate(buildInitData({ authDate: NOW + 31 })),
      'future_auth_date',
    );
  });

  it('отклоняет отсутствие hash', () => {
    const url = new URLSearchParams(buildInitData());
    url.delete('hash');
    expectInitDataError(() => validate(url.toString()), 'missing_hash');
  });

  it('отклоняет hash неверного формата', () => {
    const url = new URLSearchParams(buildInitData());
    url.set('hash', 'not-hex');
    expectInitDataError(() => validate(url.toString()), 'invalid_hash');
  });

  it('отклоняет отсутствие user даже при валидной подписи', () => {
    expectInitDataError(
      () => validate(buildInitData({ includeUser: false })),
      'missing_user',
    );
  });

  it('отклоняет user без числового id', () => {
    expectInitDataError(
      () =>
        validate(
          buildInitData({
            userRaw: JSON.stringify({
              id: 'not-a-number',
              first_name: 'Synthetic',
            }),
          }),
        ),
      'invalid_user',
    );
  });

  it('отклоняет дубли field', () => {
    const raw = `${buildInitData()}&auth_date=${NOW}`;
    expectInitDataError(() => validate(raw), 'duplicate_field');
  });
});

describe('Telegram initData: защита от повторного обмена', () => {
  it('принимает initData один раз и отклоняет повторный обмен', () => {
    const store = new InitDataExchangeStore(5 * 60);
    const raw = buildInitData();
    expect(store.exchange(raw, BOT_TOKEN, NOW).userId).toBe(String(USER_ID));
    expectInitDataError(
      () => store.exchange(raw, BOT_TOKEN, NOW + 1),
      'replayed_init_data',
    );
  });

  it('отклоняет повторный обмен при перестановке query-полей', () => {
    const store = new InitDataExchangeStore(5 * 60);
    const raw = buildInitData();
    const reordered = new URLSearchParams(
      [...new URLSearchParams(raw).entries()].reverse(),
    ).toString();

    expect(reordered).not.toBe(raw);
    expect(store.exchange(raw, BOT_TOKEN, NOW).userId).toBe(String(USER_ID));
    expectInitDataError(
      () => store.exchange(reordered, BOT_TOKEN, NOW + 1),
      'replayed_init_data',
    );
  });

  it('разрешает другой подписанный initData с новым query_id', () => {
    const store = new InitDataExchangeStore(5 * 60);
    expect(store.exchange(buildInitData(), BOT_TOKEN, NOW).userId).toBe(
      String(USER_ID),
    );
    expect(
      store.exchange(
        buildInitData({ queryId: 'another-synthetic-query-id' }),
        BOT_TOKEN,
        NOW + 1,
      ).userId,
    ).toBe(String(USER_ID));
  });

  it('не записывает повтор до проверки подписи', () => {
    const store = new InitDataExchangeStore(5 * 60);
    expectInitDataError(
      () => store.exchange(buildInitData(), 'wrong-synthetic-token', NOW),
      'invalid_signature',
    );
    expect(store.exchange(buildInitData(), BOT_TOKEN, NOW).userId).toBe(
      String(USER_ID),
    );
  });
});
