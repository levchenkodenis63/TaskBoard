import type { Priority, Status } from '../../shared/enums';
import type { Period } from '../services/tasks';

/**
 * `callback_data` Telegram ограничен 64 байтами, поэтому действия кодируются
 * короткими ASCII-кодами, а контекст владельца в payload отсутствует: владелец
 * всегда определяется сервером по проверенному `from.id`. Всё, что требует
 * дополнительного контекста (выбор проекта, ввод имени), хранится в bot_state
 * вместе с задачей и ожидаемой версией.
 */

export const MAX_CALLBACK_BYTES = 64;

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
  | { readonly kind: 'next'; readonly status: Status; readonly period: Period; readonly offset: number }
  | { readonly kind: 'card'; readonly taskId: string }
  | { readonly kind: 'status'; readonly taskId: string; readonly status: Status; readonly version: number }
  | { readonly kind: 'priority'; readonly taskId: string; readonly priority: Priority; readonly version: number }
  | { readonly kind: 'priorityMenu'; readonly taskId: string; readonly version: number }
  | { readonly kind: 'editMenu'; readonly taskId: string }
  | { readonly kind: 'editField'; readonly taskId: string; readonly field: CallbackField }
  | { readonly kind: 'projectMenu'; readonly taskId: string }
  | { readonly kind: 'assign'; readonly projectId: string }
  | { readonly kind: 'clearProject' }
  | { readonly kind: 'newProject' };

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
      return `n:${STATUS_CODE[callback.status]}${PERIOD_CODE[callback.period]}:${callback.offset}`;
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
      return `j:${callback.taskId}`;
    case 'assign':
      return `a:${callback.projectId}`;
    case 'clearProject':
      return 'x';
    case 'newProject':
      return 'y';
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
      if (parts.length !== 3 || first === undefined || second === undefined) return undefined;
      if (first.length !== 2 || !/^[0-9]{1,4}$/.test(second)) return undefined;
      const status = reverse(STATUS_CODE, first.slice(0, 1));
      const period = reverse(PERIOD_CODE, first.slice(1, 2));
      if (!status || !period) return undefined;
      return { kind: 'next', status, period, offset: Number(second) };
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
      if (parts.length !== 2 || first === undefined || !isUuid(first)) return undefined;
      return { kind: 'projectMenu', taskId: first };
    }
    case 'a': {
      if (parts.length !== 2 || first === undefined || !isUuid(first)) return undefined;
      return { kind: 'assign', projectId: first };
    }
    case 'x':
      return parts.length === 1 ? { kind: 'clearProject' } : undefined;
    case 'y':
      return parts.length === 1 ? { kind: 'newProject' } : undefined;
    default:
      return undefined;
  }
}
