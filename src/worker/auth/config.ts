import type { Env } from '../env';
import { type CookieSettings, isLocalDevelopmentOrigin, resolveCookieSettings } from './cookies';

/**
 * Конфигурация авторизации из env (ARCHITECTURE.md §5).
 * Секреты читаются только на сервере и не попадают в ответы/логи.
 */

export const DEFAULT_OIDC_ISSUER = 'https://oauth.telegram.org';

export class AuthConfigError extends Error {
  override readonly name = 'AuthConfigError';
}

export interface BaseAuthConfig {
  readonly appOrigin: string;
  readonly cookies: CookieSettings;
}

export interface OidcAuthConfig extends BaseAuthConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
}

function readSetting(env: Env, name: keyof Env): string {
  const value = env[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AuthConfigError(`missing setting: ${String(name)}`);
  }
  return value.trim();
}

function parseOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AuthConfigError('invalid APP_ORIGIN');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AuthConfigError('invalid APP_ORIGIN protocol');
  }
  // Небезопасный HTTP допустим только для локальной разработки.
  if (url.protocol === 'http:' && !isLocalDevelopmentOrigin(url.origin)) {
    throw new AuthConfigError('APP_ORIGIN must be HTTPS outside local development');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new AuthConfigError('invalid APP_ORIGIN');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new AuthConfigError('invalid APP_ORIGIN path');
  }
  return url.origin;
}

function parseHttpsUrl(value: string, label: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AuthConfigError(`invalid ${label}`);
  }
  if (url.protocol !== 'https:') {
    throw new AuthConfigError(`invalid ${label} protocol`);
  }
  return url.toString().replace(/\/$/, '');
}

export function loadBaseAuthConfig(env: Env): BaseAuthConfig {
  const appOrigin = parseOrigin(readSetting(env, 'APP_ORIGIN'));
  return { appOrigin, cookies: resolveCookieSettings(appOrigin) };
}

export function loadOidcAuthConfig(env: Env): OidcAuthConfig {
  const base = loadBaseAuthConfig(env);
  const issuer = parseHttpsUrl(
    typeof env.OIDC_ISSUER === 'string' && env.OIDC_ISSUER.trim().length > 0
      ? env.OIDC_ISSUER
      : DEFAULT_OIDC_ISSUER,
    'OIDC_ISSUER',
  );
  return {
    ...base,
    issuer,
    clientId: readSetting(env, 'OIDC_CLIENT_ID'),
    clientSecret: readSetting(env, 'OIDC_CLIENT_SECRET'),
    redirectUri: `${base.appOrigin}/auth/telegram/callback`,
  };
}

export function loadBotToken(env: Env): string {
  return readSetting(env, 'TELEGRAM_BOT_TOKEN');
}
