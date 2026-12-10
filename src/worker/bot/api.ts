import type { FetchLike } from '../auth/oidc';

/**
 * Исходящие вызовы Telegram Bot API (API.md §4).
 * Адрес фиксирован HTTPS Bot API, redirects не выполняются, секреты и текст
 * задач не логируются. Любая ошибка или `429` — best effort: вызывающая
 * сторона уже зафиксировала изменение в D1 и повтор записи не делает.
 */

export const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
export const MAX_MESSAGE_TEXT_LENGTH = 4096;
const MAX_CALLS_PER_UPDATE = 3;
const DEFAULT_TIMEOUT_MS = 4000;

export interface InlineKeyboardButton {
  readonly text: string;
  readonly url?: string;
  readonly callback_data?: string;
}

export interface InlineKeyboardMarkup {
  readonly inline_keyboard: InlineKeyboardButton[][];
}

export interface ReplyKeyboardMarkup {
  readonly keyboard: Array<Array<{ readonly text: string }>>;
  readonly resize_keyboard: boolean;
  readonly is_persistent: boolean;
}

export type ReplyMarkup = InlineKeyboardMarkup | ReplyKeyboardMarkup;

export interface TelegramApiOptions {
  readonly fetch: FetchLike;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly maxCalls?: number;
}

function requestSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal === 'undefined') return undefined;
  const withTimeout = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
  return typeof withTimeout.timeout === 'function' ? withTimeout.timeout(timeoutMs) : undefined;
}

export class TelegramApi {
  readonly #options: TelegramApiOptions;
  #calls = 0;

  constructor(options: TelegramApiOptions) {
    this.#options = options;
  }

  get calls(): number {
    return this.#calls;
  }

  async sendMessage(chatId: number, text: string, markup?: ReplyMarkup): Promise<boolean> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      // plain text: parse_mode не задаётся, разметка не интерпретируется.
    };
    if (markup) payload['reply_markup'] = markup;
    return this.#call('sendMessage', payload);
  }

  async answerCallbackQuery(callbackId: string, text?: string): Promise<boolean> {
    const payload: Record<string, unknown> = { callback_query_id: callbackId };
    if (text) payload['text'] = text;
    return this.#call('answerCallbackQuery', payload);
  }

  async #call(method: string, payload: Record<string, unknown>): Promise<boolean> {
    const maxCalls = this.#options.maxCalls ?? MAX_CALLS_PER_UPDATE;
    if (this.#calls >= maxCalls) return false;
    this.#calls += 1;

    const url = `${TELEGRAM_API_ORIGIN}/bot${this.#options.token}/${method}`;
    try {
      const response = await this.#options.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        // Do not follow redirects on runtimes that lack fetch_redirect_error.
        redirect: 'manual',
        signal: requestSignal(this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      return response.ok;
    } catch {
      // Сеть, таймаут, 429 и прочие сбои: без повтора, логов и утечек.
      return false;
    }
  }
}
