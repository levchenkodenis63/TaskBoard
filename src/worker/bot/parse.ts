/**
 * Разбор входящего Telegram Update (API.md §4, TASK.md «Идентичность»).
 * Проверяются типы и безопасные целые, чат только private, а владелец
 * определяется исключительно проверенным `from.id` — username, phone,
 * `oidc_sub` и payload кнопок владельца не задают.
 */

export interface TelegramChat {
  readonly id: number;
  readonly type: string;
}

export interface TelegramUser {
  readonly id: number;
  readonly is_bot?: boolean;
  readonly username?: string;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly from?: TelegramUser;
  readonly chat: TelegramChat;
  readonly date?: number;
  readonly text?: string;
  readonly caption?: string;
}

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from: TelegramUser;
  readonly message?: TelegramMessage;
  readonly data?: string;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage;
  readonly callback_query?: TelegramCallbackQuery;
}

export interface ParsedMessage {
  readonly kind: 'message';
  readonly updateId: string;
  readonly actorId: string;
  readonly chatId: number;
  /** Текст сообщения либо null, если пришло медиа или caption без текста. */
  readonly text: string | null;
  readonly hasMedia: boolean;
}

export interface ParsedCallback {
  readonly kind: 'callback';
  readonly updateId: string;
  readonly actorId: string;
  readonly chatId: number;
  readonly callbackId: string;
  readonly data: string;
}

export type ParsedUpdate =
  | ParsedMessage
  | ParsedCallback
  /** Валидный, но неподдержанный Update или запрещённый чат: безопасно игнорируем. */
  | { readonly kind: 'ignored' }
  /** Повреждённый Update: 400 без обращения к D1 и Telegram. */
  | { readonly kind: 'invalid' };

/** Telegram отдаёт числовые идентификаторы в JSON без 32-битного сужения. */
export function readPositiveInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readUser(value: unknown): TelegramUser | undefined {
  if (!isRecord(value)) return undefined;
  const id = readPositiveInteger(value['id']);
  if (id === undefined) return undefined;
  if (value['is_bot'] === true) return undefined;
  return { id, is_bot: false };
}

function readPrivateChat(value: unknown): TelegramChat | undefined {
  if (!isRecord(value)) return undefined;
  const id = readPositiveInteger(value['id']);
  if (id === undefined) return undefined;
  if (value['type'] !== 'private') return undefined;
  return { id, type: 'private' };
}

function readMessage(value: unknown): TelegramMessage | undefined {
  if (!isRecord(value)) return undefined;
  const messageId = readPositiveInteger(value['message_id']);
  const chat = readPrivateChat(value['chat']);
  if (messageId === undefined || !chat) return undefined;
  const from = readUser(value['from']);
  return {
    message_id: messageId,
    chat,
    ...(from ? { from } : {}),
    ...(typeof value['text'] === 'string' ? { text: value['text'] } : {}),
    ...(typeof value['caption'] === 'string' ? { caption: value['caption'] } : {}),
  };
}

const MEDIA_FIELDS = [
  'photo',
  'document',
  'video',
  'audio',
  'voice',
  'video_note',
  'animation',
  'sticker',
  'location',
  'contact',
  'poll',
  'dice',
] as const;

function hasAnyMedia(raw: Record<string, unknown>): boolean {
  return MEDIA_FIELDS.some((field) => field in raw);
}

export function parseUpdate(value: unknown): ParsedUpdate {
  if (!isRecord(value)) return { kind: 'invalid' };

  const updateId = readPositiveInteger(value['update_id']);
  if (updateId === undefined) return { kind: 'invalid' };
  const dedupeKey = String(updateId);

  if ('message' in value) {
    const rawMessage = value['message'];
    if (!isRecord(rawMessage)) return { kind: 'invalid' };
    const message = readMessage(rawMessage);
    const text = typeof rawMessage['text'] === 'string' ? rawMessage['text'] : null;
    const hasMedia = hasAnyMedia(rawMessage) || typeof rawMessage['caption'] === 'string';

    if (!message || !message.from) {
      // Запрещённый чат, отсутствующий отправитель или служебное сообщение:
      // безопасно игнорируем, ничего не записывая и не отправляя.
      if (!readPrivateChat(rawMessage['chat'])) return { kind: 'ignored' };
      return { kind: 'ignored' };
    }
    return {
      kind: 'message',
      updateId: dedupeKey,
      actorId: String(message.from.id),
      chatId: message.chat.id,
      text,
      hasMedia,
    };
  }

  if ('callback_query' in value) {
    const rawCallback = value['callback_query'];
    if (!isRecord(rawCallback)) return { kind: 'invalid' };
    const callbackId = rawCallback['id'];
    if (typeof callbackId !== 'string' || callbackId.length === 0 || callbackId.length > 128) {
      return { kind: 'invalid' };
    }
    const from = readUser(rawCallback['from']);
    const message = readMessage(rawCallback['message']);
    if (!from) return { kind: 'ignored' };
    if (!message) return { kind: 'ignored' };
    const data = rawCallback['data'];
    if (typeof data !== 'string' || data.length === 0) return { kind: 'ignored' };
    if (new TextEncoder().encode(data).byteLength > 64) return { kind: 'ignored' };
    return {
      kind: 'callback',
      updateId: dedupeKey,
      actorId: String(from.id),
      chatId: message.chat.id,
      callbackId,
      data,
    };
  }

  // Боты, каналы, edited_message, my_chat_member и прочие типы: без побочных
  // эффектов и без ответа.
  return { kind: 'ignored' };
}
