/**
 * Ошибки клиента API (API.md §3). Web-слой различает сетевой сбой,
 * истёкшую сессию, конфликт версии/имени и остальные ответы сервера.
 */

export type ApiErrorKind =
  | 'network'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'validation'
  | 'rate_limited'
  | 'server'
  | 'unknown';

export interface ApiErrorOptions {
  readonly status?: number;
  readonly code?: string;
  readonly message?: string;
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number | null;
  readonly code: string | null;

  constructor(kind: ApiErrorKind, options: ApiErrorOptions = {}) {
    super(options.message ?? defaultMessage(kind));
    this.name = 'ApiError';
    this.kind = kind;
    this.status = options.status ?? null;
    this.code = options.code ?? null;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

function defaultMessage(kind: ApiErrorKind): string {
  switch (kind) {
    case 'network':
      return 'Нет соединения с сервером';
    case 'unauthorized':
      return 'Сессия истекла, войдите снова';
    case 'forbidden':
      return 'Действие запрещено';
    case 'not_found':
      return 'Объект не найден';
    case 'conflict':
      return 'Данные устарели';
    case 'validation':
      return 'Сервер отклонил данные';
    case 'rate_limited':
      return 'Слишком много запросов, повторите позже';
    case 'server':
      return 'Сервер временно недоступен';
    default:
      return 'Неизвестная ошибка';
  }
}

/** Код доменной ошибки (VERSION_CONFLICT, PROJECT_NAME_CONFLICT, ...). */
export function errorCode(error: unknown): string | null {
  return isApiError(error) ? error.code : null;
}

/** Текст ошибки для пользователя. */
export function errorMessage(error: unknown): string {
  return isApiError(error) ? error.message : 'Неизвестная ошибка';
}
