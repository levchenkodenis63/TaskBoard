import { bestEffortCleanup } from './best-effort';
import { randomToken, sha256Hex } from './crypto';
import { type CookieSettings, readCookie, serializeCookie } from './cookies';

/**
 * Локальные сессии устройств (ARCHITECTURE.md §3): случайный токен >= 256 бит,
 * в D1 хранится только SHA-256, срок 30 дней, logout отзывает текущую сессию.
 */

export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export interface IssuedSession {
  readonly token: string;
  readonly tokenHash: string;
  readonly expiresAt: string;
  readonly cookie: string;
}

export interface ActiveSession {
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: string;
}

export function sessionCookie(token: string, settings: CookieSettings): string {
  return serializeCookie(settings.sessionName, token, {
    maxAgeSeconds: SESSION_TTL_SECONDS,
    secure: settings.secure,
  });
}

export function readSessionToken(
  cookieHeader: string | undefined,
  settings: CookieSettings,
): string | undefined {
  const token = readCookie(cookieHeader, settings.sessionName);
  return token !== undefined && TOKEN_SHAPE.test(token) ? token : undefined;
}

export interface SessionRecord {
  readonly token: string;
  readonly tokenHash: string;
  readonly userId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** Материал новой сессии: токен возвращается клиенту, в БД идёт только хэш. */
export async function createSessionRecord(
  userId: string,
  nowSeconds: number,
): Promise<SessionRecord> {
  const token = randomToken(32);
  return {
    token,
    tokenHash: await sha256Hex(token),
    userId,
    createdAt: new Date(nowSeconds * 1000).toISOString(),
    expiresAt: new Date((nowSeconds + SESSION_TTL_SECONDS) * 1000).toISOString(),
  };
}

export async function insertSessionRecord(
  db: D1Database,
  record: SessionRecord,
): Promise<void> {
  await db
    .prepare(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    )
    .bind(record.tokenHash, record.userId, record.createdAt, record.expiresAt)
    .run();
}

export async function cleanupExpiredSessions(db: D1Database, nowIso: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(nowIso).run();
}

export async function issueSession(
  db: D1Database,
  userId: string,
  nowSeconds: number,
  settings: CookieSettings,
): Promise<IssuedSession> {
  const record = await createSessionRecord(userId, nowSeconds);
  await insertSessionRecord(db, record);
  // Сессия уже записана: сбой уборки не должен приводить к 500 без cookie.
  await bestEffortCleanup(() => cleanupExpiredSessions(db, record.createdAt));

  return {
    token: record.token,
    tokenHash: record.tokenHash,
    expiresAt: record.expiresAt,
    cookie: sessionCookie(record.token, settings),
  };
}

export async function findActiveSession(
  db: D1Database,
  token: string,
  nowSeconds: number,
): Promise<ActiveSession | undefined> {
  if (!TOKEN_SHAPE.test(token)) {
    return undefined;
  }
  const tokenHash = await sha256Hex(token);
  const nowIso = new Date(nowSeconds * 1000).toISOString();

  const row = await db
    .prepare(
      `SELECT s.user_id AS userId, s.expires_at AS expiresAt
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?
       LIMIT 1`,
    )
    .bind(tokenHash, nowIso)
    .first<{ userId: string; expiresAt: string }>();

  return row ? { userId: row.userId, tokenHash, expiresAt: row.expiresAt } : undefined;
}

export async function revokeSession(db: D1Database, tokenHash: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}
