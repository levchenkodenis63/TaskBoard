/**
 * Cookie сессии и auth-flow. Production — префикс `__Host-` с Secure,
 * Path=/, без Domain; локальный http получает отдельные dev-имена без Secure
 * (ARCHITECTURE.md §3).
 */

const COOKIE_NAME = /^[A-Za-z0-9_.-]+$/;
const COOKIE_VALUE = /^[A-Za-z0-9._~-]*$/;

export interface CookieSettings {
  readonly secure: boolean;
  readonly sessionName: string;
  readonly flowName: string;
}

export interface CookieSerializeOptions {
  readonly maxAgeSeconds: number;
  readonly secure: boolean;
  readonly httpOnly?: boolean;
}

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Небезопасные dev-cookie допустимы только для локального HTTP.
 * Публичный http origin считается ошибкой конфигурации.
 */
export function isLocalDevelopmentOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') {
    return false;
  }
  return LOCAL_HTTP_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');
}

export function resolveCookieSettings(origin: string): CookieSettings {
  const { protocol } = new URL(origin);
  if (protocol === 'https:') {
    return { secure: true, sessionName: '__Host-taskboard', flowName: '__Host-taskboard-auth' };
  }
  if (protocol === 'http:' && isLocalDevelopmentOrigin(origin)) {
    return { secure: false, sessionName: 'taskboard_dev', flowName: 'taskboard_auth_dev' };
  }
  throw new Error('cookie origin must be HTTPS or local HTTP');
}

export function serializeCookie(
  name: string,
  value: string,
  options: CookieSerializeOptions,
): string {
  if (!COOKIE_NAME.test(name)) {
    throw new Error('invalid cookie name');
  }
  if (!COOKIE_VALUE.test(value)) {
    throw new Error('invalid cookie value');
  }
  if (!Number.isInteger(options.maxAgeSeconds) || options.maxAgeSeconds < 0) {
    throw new Error('invalid cookie max-age');
  }
  const parts = [
    `${name}=${value}`,
    'Path=/',
    `Max-Age=${options.maxAgeSeconds}`,
    'SameSite=Lax',
  ];
  if (options.httpOnly !== false) {
    parts.push('HttpOnly');
  }
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function serializeDeletionCookie(name: string, secure: boolean): string {
  return serializeCookie(name, '', { maxAgeSeconds: 0, secure });
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name.length === 0 || cookies.has(name)) {
      continue;
    }
    cookies.set(name, value);
  }
  return cookies;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  const value = parseCookies(header).get(name);
  return value === undefined || value.length === 0 ? undefined : value;
}
