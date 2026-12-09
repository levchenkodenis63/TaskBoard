import { createHmac } from 'node:crypto';

/** Синтетический подписанный initData Mini App: Bot API HMAC, без реальных данных. */

export interface InitDataOptions {
  readonly botToken: string;
  readonly now: number;
  readonly authDate?: number;
  readonly telegramId?: number;
  readonly queryId?: string;
  /** Подменить подписанное поле уже после вычисления hash. */
  readonly tamper?: { readonly field: string; readonly value: string };
  readonly extra?: Readonly<Record<string, string>>;
}

function hmac(key: Buffer | string, message: string): Buffer {
  return createHmac('sha256', key).update(message).digest();
}

export function buildInitData(options: InitDataOptions): string {
  const fields: Record<string, string> = {
    query_id: options.queryId ?? 'AAHdF6IQAAAAAN0Xoha',
    user: JSON.stringify({
      id: options.telegramId ?? 100500,
      first_name: 'Test',
      username: 'test_user',
    }),
    auth_date: String(options.authDate ?? options.now),
    ...options.extra,
  };

  const dataCheckString = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join('\n');
  const secretKey = hmac('WebAppData', options.botToken);
  const hash = hmac(secretKey, dataCheckString).toString('hex');

  const output = new URLSearchParams(fields);
  if (options.tamper) {
    output.set(options.tamper.field, options.tamper.value);
  }
  output.set('hash', hash);
  return output.toString();
}
