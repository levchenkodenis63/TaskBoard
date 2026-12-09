import { randomToken, sha256Hex } from './crypto.ts';

export const SESSION_COOKIE_NAME = '__Host-taskboard';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

interface SessionRecord {
  userId: string;
  expiresAt: number;
}

export interface IssuedSession {
  token: string;
  setCookie: string;
}

export interface AuthenticatedSession {
  userId: string;
  expiresAt: number;
}

export function serializeSessionCookie(token: string, maxAgeSeconds = SESSION_TTL_SECONDS): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('invalid session token format');
  }
  return [
    `${SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}

export function readSessionToken(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name === SESSION_COOKIE_NAME) {
      return value;
    }
  }
  return undefined;
}

export class SessionStore {
  readonly #sessions = new Map<string, SessionRecord>();

  issue(
    userId: string,
    nowSeconds: number,
    ttlSeconds = SESSION_TTL_SECONDS,
  ): IssuedSession {
    if (!userId) {
      throw new Error('userId is required');
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new Error('session TTL must be a positive integer');
    }
    const token = randomToken(32);
    this.#sessions.set(sha256Hex(token), {
      userId,
      expiresAt: nowSeconds + ttlSeconds,
    });
    return { token, setCookie: serializeSessionCookie(token, ttlSeconds) };
  }

  authenticate(
    cookieHeader: string | undefined,
    nowSeconds: number,
  ): AuthenticatedSession | undefined {
    const token = readSessionToken(cookieHeader);
    if (!token) {
      return undefined;
    }
    const tokenHash = sha256Hex(token);
    const record = this.#sessions.get(tokenHash);
    if (!record) {
      return undefined;
    }
    if (nowSeconds >= record.expiresAt) {
      this.#sessions.delete(tokenHash);
      return undefined;
    }
    return { userId: record.userId, expiresAt: record.expiresAt };
  }

  revoke(cookieHeader: string | undefined, nowSeconds: number): void {
    const token = readSessionToken(cookieHeader);
    if (!token) {
      return;
    }
    const tokenHash = sha256Hex(token);
    const record = this.#sessions.get(tokenHash);
    if (!record) {
      return;
    }
    if (nowSeconds >= record.expiresAt) {
      this.#sessions.delete(tokenHash);
      return;
    }
    this.#sessions.delete(tokenHash);
  }
}
