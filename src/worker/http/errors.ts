import type { MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Context } from 'hono';
import type { Env } from '../env';
import type { AppVariables } from '../types';

/** Единый формат ошибок API.md §3; без SQL, stack trace, токенов и PII. */

export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_REQUEST'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'PHONE_LINK_REQUIRED'
  | 'CSRF_FAILED'
  | 'NOT_FOUND'
  | 'IDENTITY_CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'TEMPORARILY_UNAVAILABLE';

export type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

export function jsonError(
  c: AppContext,
  status: ContentfulStatusCode,
  code: ApiErrorCode,
  message: string,
): Response {
  return c.json({ error: { code, message } }, status);
}

export type AppMiddleware = MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}>;
