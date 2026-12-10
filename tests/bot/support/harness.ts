import { createApp } from '../../../src/worker/app';
import { TELEGRAM_API_ORIGIN } from '../../../src/worker/bot/api';
import { WEBHOOK_SECRET_HEADER } from '../../../src/worker/bot/config';
import { createSessionRecord } from '../../../src/worker/auth/session';
import { resolveCookieSettings } from '../../../src/worker/auth/cookies';
import type { Env } from '../../../src/worker/env';
import { createTestDatabase, createTestEnv, type TestDatabase } from '../../support/d1';

/**
 * Изолированная среда бота: синтетическая D1 с реальными миграциями,
 * синтетические владельцы и mock Telegram Bot API. Реальные сетевые вызовы
 * запрещены: неизвестный адрес отклоняется, поэтому отсутствие outbound на
 * отклонённый webhook проверяется как факт.
 */

export const BOT_ORIGIN = 'https://taskboard.example';
export const BOT_TOKEN = '123456789:synthetic-bot-token';
export const WEBHOOK_SECRET = 'synthetic-webhook-secret_1';

export interface SentMessage {
  readonly chatId: number;
  readonly text: string;
  readonly markup: Record<string, unknown> | undefined;
}

export interface TelegramCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

export class TelegramApiMock {
  readonly calls: TelegramCall[] = [];
  /** Ответ Bot API: 200 по умолчанию, 429/500 проверяются как best effort. */
  status = 200;
  /** Имитация сетевого сбоя вместо HTTP-ответа. */
  offline = false;

  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (!input.startsWith(`${TELEGRAM_API_ORIGIN}/bot`)) {
      throw new Error(`unexpected outbound request: ${input}`);
    }
    const method = input.slice(input.lastIndexOf('/') + 1);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    this.calls.push({ method, body });
    if (this.offline) {
      throw new TypeError('network unreachable');
    }
    return new Response(JSON.stringify({ ok: this.status === 200 }), {
      status: this.status,
      headers: { 'content-type': 'application/json' },
    });
  };

  sent(): SentMessage[] {
    return this.calls
      .filter((call) => call.method === 'sendMessage')
      .map((call) => ({
        chatId: Number(call.body['chat_id']),
        text: String(call.body['text'] ?? ''),
        markup: call.body['reply_markup'] as Record<string, unknown> | undefined,
      }));
  }

  answers(): Array<string | undefined> {
    return this.calls
      .filter((call) => call.method === 'answerCallbackQuery')
      .map((call) => call.body['text'] as string | undefined);
  }

  reset(): void {
    this.calls.length = 0;
    this.status = 200;
    this.offline = false;
  }
}

export interface SyntheticUser {
  readonly id: string;
  readonly telegramId: string;
  readonly oidcSub: string;
  readonly phone: string;
}

export interface WebhookOptions {
  readonly secret?: string | null;
  readonly contentType?: string | null;
  readonly rawBody?: string;
}

let updateCounter = 0;

export function nextUpdateId(): number {
  updateCounter += 1;
  return 9_000_000 + updateCounter;
}

export function messageUpdate(options: {
  readonly updateId?: number;
  readonly telegramId: number;
  readonly text?: string;
  readonly chatType?: string;
  readonly chatId?: number;
  readonly media?: boolean;
  readonly caption?: string;
  readonly noFrom?: boolean;
}): unknown {
  const chatType = options.chatType ?? 'private';
  const chatId = options.chatId ?? options.telegramId;
  const message: Record<string, unknown> = {
    message_id: 1,
    date: 1_800_000_000,
    chat: { id: chatId, type: chatType },
    ...(options.noFrom
      ? {}
      : { from: { id: options.telegramId, is_bot: false, username: 'synthetic' } }),
  };
  if (options.text !== undefined) message['text'] = options.text;
  if (options.caption !== undefined) message['caption'] = options.caption;
  if (options.media) message['photo'] = [{ file_id: 'synthetic-file', file_unique_id: 'u' }];
  return { update_id: options.updateId ?? nextUpdateId(), message };
}

export function callbackUpdate(options: {
  readonly updateId?: number;
  readonly telegramId: number;
  readonly data: string;
  readonly chatType?: string;
  readonly callbackId?: string;
}): unknown {
  return {
    update_id: options.updateId ?? nextUpdateId(),
    callback_query: {
      id: options.callbackId ?? `cb${nextUpdateId()}`,
      from: { id: options.telegramId, is_bot: false, username: 'synthetic' },
      data: options.data,
      message: {
        message_id: 2,
        date: 1_800_000_000,
        chat: { id: options.telegramId, type: options.chatType ?? 'private' },
      },
    },
  };
}

export class BotHarness {
  readonly database: TestDatabase;
  readonly api = new TelegramApiMock();
  env: Env;
  now = 1_800_000_000;
  readonly app = createApp({ nowSeconds: () => this.now, fetch: this.api.fetch });
  readonly origin = BOT_ORIGIN;

  constructor(envOptions: { readonly withoutSecrets?: boolean } = {}) {
    this.database = createTestDatabase();
    this.env = createTestEnv(this.database.db, {
      appOrigin: BOT_ORIGIN,
      botToken: BOT_TOKEN,
      webhookSecret: WEBHOOK_SECRET,
      withoutSecrets: envOptions.withoutSecrets,
    });
  }

  /** Синтетический привязанный владелец: пользователь создаётся SQL, не ботом. */
  addUser(options: {
    readonly id: string;
    readonly telegramId: string;
    readonly oidcSub?: string;
    readonly phone?: string;
  }): SyntheticUser {
    const user: SyntheticUser = {
      id: options.id,
      telegramId: options.telegramId,
      oidcSub: options.oidcSub ?? `sub-${options.id}`,
      phone: options.phone ?? '+70000000000',
    };
    this.database.sqlite
      .prepare(
        `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at, next_task_no)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(user.id, user.telegramId, user.oidcSub, user.phone, '2026-01-01', '2026-01-01');
    return user;
  }

  /** Сессия Web для проверки, что бот и доска видят одни и те же задачи. */
  async webSession(userId: string): Promise<string> {
    const record = await createSessionRecord(userId, this.now);
    this.database.sqlite
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`,
      )
      .run(record.tokenHash, record.userId, record.createdAt, record.expiresAt);
    return `${resolveCookieSettings(this.origin).sessionName}=${record.token}`;
  }

  async webRequest(path: string, cookie?: string): Promise<Response> {
    const headers: Record<string, string> = cookie ? { cookie } : {};
    return this.app.request(`${this.origin}${path}`, { headers }, this.env);
  }

  async webhook(update: unknown, options: WebhookOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {};
    const secret = options.secret === undefined ? WEBHOOK_SECRET : options.secret;
    if (secret !== null) headers[WEBHOOK_SECRET_HEADER] = secret;
    const contentType = options.contentType === undefined ? 'application/json' : options.contentType;
    if (contentType !== null) headers['content-type'] = contentType;
    return this.app.request(
      `${this.origin}/telegram/webhook`,
      {
        method: 'POST',
        headers,
        body: options.rawBody ?? JSON.stringify(update),
      },
      this.env,
    );
  }

  sql<T = Record<string, unknown>>(query: string, ...params: unknown[]): T[] {
    return this.database.sqlite.prepare(query).all(...(params as never[])) as T[];
  }

  count(table: 'users' | 'tasks' | 'projects' | 'bot_updates' | 'bot_state' | 'sessions'): number {
    const row = this.database.sqlite
      .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
      .get() as { count: number };
    return row.count;
  }

  lastSent(): SentMessage | undefined {
    const sent = this.api.sent();
    return sent[sent.length - 1];
  }

  close(): void {
    this.database.close();
  }
}

export function createBotHarness(options: { readonly withoutSecrets?: boolean } = {}): BotHarness {
  return new BotHarness(options);
}
