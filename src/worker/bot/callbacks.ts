import type { Priority, Status } from '../../shared/enums';
import type { Period } from '../services/tasks';
import { base64UrlDecode, base64UrlEncode } from '../auth/crypto';

/**
 * `callback_data` Telegram ограничен 64 байтами, поэтому действия кодируются
 * короткими ASCII-кодами, а контекст владельца в payload отсутствует: владелец
 * всегда определяется сервером по проверенному `from.id`.
 *
 * Действия с проектами ссылаются на исходную задачу, ожидаемую версию и срок
 * через серверный токен (TSK-008, BOT-04): кнопка из старого меню задачи A не
 * меняет задачу B и истекает через 10 минут. Продолжение списка тоже
 * адресуется токеном, поэтому жёсткого предела смещения нет.
 */

export const MAX_CALLBACK_BYTES = 64;

/**
 * Токен серверного контекста (продолжение списка, кнопка проекта): 16 случайных
 * байт в base64url. В `callback_data` уходит только он, поэтому лимит 64 байта
 * не зависит от длины фильтров и идентификаторов.
 */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** 16 байт UUID → 22 символа base64url без padding. */
export const COMPACT_ID_LENGTH = 22;

const STATUS_CODE: Readonly<Record<Status, string>> = {
  BACKLOG: 'B',
  IN_PROGRESS: 'P',
  DONE: 'D',
};

const PRIORITY_CODE: Readonly<Record<Priority, string>> = {
  BLOCKER: 'B',
  CRITICAL: 'C',
  MAJOR: 'M',
  NORMAL: 'N',
  LOW: 'L',
};

const PERIOD_CODE: Readonly<Record<Period, string>> = {
  today: 't',
  '7d': '7',
  '30d': '3',
  all: 'a',
};

const FIELD_CODE = { summary: 's', description: 'd' } as const;

export type CallbackField = keyof typeof FIELD_CODE;

export type BotCallback =
  | { readonly kind: 'menu'; readonly action: 'new' | 'list' | 'wip' | 'back' }
  | { readonly kind: 'list'; readonly status: Status; readonly period: Period }
  | { readonly kind: 'next'; readonly token: string }
  | { readonly kind: 'card'; readonly taskId: string }
  | { readonly kind: 'status'; readonly taskId: string; readonly status: Status; readonly version: number }
  | { readonly kind: 'priority'; readonly taskId: string; readonly priority: Priority; readonly version: number }
  | { readonly kind: 'priorityMenu'; readonly taskId: string; readonly version: number }
  | { readonly kind: 'editMenu'; readonly taskId: string }
  | { readonly kind: 'editField'; readonly taskId: string; readonly field: CallbackField }
  | { readonly kind: 'projectMenu'; readonly taskId: string; readonly offset: number }
  | { readonly kind: 'assign'; readonly token: string }
  | { readonly kind: 'clearProject'; readonly token: string }
  | { readonly kind: 'newProject'; readonly token: string };

const MENU_CODE: Readonly<Record<'new' | 'list' | 'wip' | 'back', string>> = {
  new: 'n',
  list: 'l',
  wip: 'w',
  back: 'b',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** UUID → 22 символа base64url; вход уже проверен моделью/БД. */
export function compactId(uuid: string): string {
  const hex = uuid.replaceAll('-', '').toLowerCase();
  if (!UUID_RE.test(uuid) || hex.length !== 32) {
    throw new Error('invalid uuid');
  }
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return base64UrlEncode(bytes);
}

/** 22 символа base64url → канонический UUID либо undefined. */
export function expandId(value: string): string | undefined {
  if (value.length !== COMPACT_ID_LENGTH) return undefined;
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(value);
  } catch {
    return undefined;
  }
  if (bytes.byteLength !== 16) return undefined;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  // Только каноническая форма: иначе одно значение имело бы много написаний.
  return compactId(uuid) === value ? uuid : undefined;
}

/** Максимум смещения страницы: любое безопасное целое из генератора. */
export const MAX_PAGE_OFFSET = Number.MAX_SAFE_INTEGER;

/**
 * Смещение страницы меню проектов: генератор выдаёт только значения меньше
 * фактического размера списка, поэтому декодер принимает любое безопасное
 * целое — «Дальше» никогда не превращается в недопустимую кнопку.
 */
export function canEncodePageOffset(offset: number): boolean {
  return Number.isSafeInteger(offset) && offset >= 0 && offset <= MAX_PAGE_OFFSET;
}

function readOffset(value: string | undefined): number | undefined {
  if (typeof value !== 'string' || !/^[0-9]{1,16}$/.test(value)) return undefined;
  const offset = Number(value);
  return canEncodePageOffset(offset) ? offset : undefined;
}

function reverse<T extends string>(record: Readonly<Record<T, string>>, code: string): T | undefined {
  for (const key of Object.keys(record) as T[]) {
    if (record[key] === code) return key;
  }
  return undefined;
}

function readVersion(value: string | undefined): number | undefined {
  if (typeof value !== 'string' || !/^[0-9]{1,9}$/.test(value)) return undefined;
  const version = Number(value);
  return version >= 1 ? version : undefined;
}

export function encodeCallback(callback: BotCallback): string {
  switch (callback.kind) {
    case 'menu':
      return `m:${MENU_CODE[callback.action]}`;
    case 'list':
      return `l:${STATUS_CODE[callback.status]}${PERIOD_CODE[callback.period]}`;
    case 'next':
      return `n:${callback.token}`;
    case 'card':
      return `c:${callback.taskId}`;
    case 'status':
      return `s:${STATUS_CODE[callback.status]}:${callback.taskId}:${callback.version}`;
    case 'priority':
      return `r:${PRIORITY_CODE[callback.priority]}:${callback.taskId}:${callback.version}`;
    case 'priorityMenu':
      return `p:${callback.taskId}:${callback.version}`;
    case 'editMenu':
      return `e:${callback.taskId}`;
    case 'editField':
      return `f:${FIELD_CODE[callback.field]}:${callback.taskId}`;
    case 'projectMenu':
      return `j:${compactId(callback.taskId)}:${callback.offset}`;
    case 'assign':
      return `a:${callback.token}`;
    case 'clearProject':
      return `x:${callback.token}`;
    case 'newProject':
      return `y:${callback.token}`;
  }
}

export function decodeCallback(data: string): BotCallback | undefined {
  if (new TextEncoder().encode(data).byteLength > MAX_CALLBACK_BYTES) return undefined;
  const parts = data.split(':');
  const [prefix, first, second, third] = parts;

  switch (prefix) {
    case 'm': {
      if (parts.length !== 2 || first === undefined) return undefined;
      const action = reverse(MENU_CODE, first);
      return action ? { kind: 'menu', action } : undefined;
    }
    case 'l': {
      if (parts.length !== 2 || first === undefined || first.length !== 2) return undefined;
      const status = reverse(STATUS_CODE, first.slice(0, 1));
      const period = reverse(PERIOD_CODE, first.slice(1, 2));
      return status && period ? { kind: 'list', status, period } : undefined;
    }
    case 'n': {
      if (parts.length !== 2 || first === undefined || !TOKEN_PATTERN.test(first)) return undefined;
      return { kind: 'next', token: first };
    }
    case 'c': {
      if (parts.length !== 2 || first === undefined || !isUuid(first)) return undefined;
      return { kind: 'card', taskId: first };
    }
    case 's': {
      const version = readVersion(third);
      if (parts.length !== 4 || first === undefined || second === undefined || version === undefined) {
        return undefined;
      }
      if (!isUuid(second)) return undefined;
      const status = reverse(STATUS_CODE, first);
      return status ? { kind: 'status', taskId: second, status, version } : undefined;
    }
    case 'r': {
      const version = readVersion(third);
      if (parts.length !== 4 || first === undefined || second === undefined || version === undefined) {
        return undefined;
      }
      if (!isUuid(second)) return undefined;
      const priority = reverse(PRIORITY_CODE, first);
      return priority ? { kind: 'priority', taskId: second, priority, version } : undefined;
    }
    case 'p': {
      const version = readVersion(second);
      if (parts.length !== 3 || first === undefined || version === undefined) return undefined;
      if (!isUuid(first)) return undefined;
      return { kind: 'priorityMenu', taskId: first, version };
    }
    case 'e': {
      if (parts.length !== 2 || first === undefined || !isUuid(first)) return undefined;
      return { kind: 'editMenu', taskId: first };
    }
    case 'f': {
      if (parts.length !== 3 || first === undefined || second === undefined) return undefined;
      if (!isUuid(second)) return undefined;
      const field = reverse(FIELD_CODE, first);
      return field ? { kind: 'editField', taskId: second, field } : undefined;
    }
    case 'j': {
      if (parts.length !== 3 || first === undefined || second === undefined) return undefined;
      const taskId = expandId(first);
      const offset = readOffset(second);
      if (!taskId || offset === undefined) return undefined;
      return { kind: 'projectMenu', taskId, offset };
    }
    case 'a': {
      if (parts.length !== 2 || first === undefined || !TOKEN_PATTERN.test(first)) return undefined;
      return { kind: 'assign', token: first };
    }
    case 'x': {
      if (parts.length !== 2 || first === undefined || !TOKEN_PATTERN.test(first)) return undefined;
      return { kind: 'clearProject', token: first };
    }
    case 'y': {
      if (parts.length !== 2 || first === undefined || !TOKEN_PATTERN.test(first)) return undefined;
      return { kind: 'newProject', token: first };
    }
    default:
      return undefined;
  }
}
