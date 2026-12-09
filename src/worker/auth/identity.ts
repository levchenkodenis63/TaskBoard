/**
 * Идентификация пользователя по проверенным OIDC claims (ARCHITECTURE.md §3).
 * Связь строится по паре `oidc_sub` + `telegram_id`; телефон не является ключом
 * авторизации и сам по себе никогда не объединяет учётные записи.
 */

export interface VerifiedIdentity {
  readonly oidcSub: string;
  readonly telegramId: string;
  readonly phone: string;
}

export type IdentityClaimsReason =
  | 'missing_sub'
  | 'missing_telegram_id'
  | 'missing_phone'
  | 'phone_not_verified';

export type IdentityClaimsResult =
  | { readonly ok: true; readonly identity: VerifiedIdentity }
  | { readonly ok: false; readonly reason: IdentityClaimsReason };

const PHONE_SHAPE = /^\+?[0-9][0-9 ()-]{2,31}$/;

function readTelegramId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    return value;
  }
  return undefined;
}

export function extractVerifiedIdentity(
  claims: Readonly<Record<string, unknown>>,
): IdentityClaimsResult {
  const rawSub = claims['sub'];
  if (typeof rawSub !== 'string' || rawSub.length === 0 || rawSub.length > 255) {
    return { ok: false, reason: 'missing_sub' };
  }

  const telegramId = readTelegramId(claims['id']);
  if (!telegramId) {
    return { ok: false, reason: 'missing_telegram_id' };
  }

  const phone = claims['phone_number'];
  if (typeof phone !== 'string' || !PHONE_SHAPE.test(phone)) {
    return { ok: false, reason: 'missing_phone' };
  }
  if (claims['phone_number_verified'] !== true) {
    return { ok: false, reason: 'phone_not_verified' };
  }

  return { ok: true, identity: { oidcSub: rawSub, telegramId, phone } };
}

interface UserRow {
  readonly id: string;
  readonly oidcSub: string;
  readonly telegramId: string;
  readonly phone: string;
}

export type LinkResult =
  | { readonly ok: true; readonly userId: string; readonly created: boolean }
  | { readonly ok: false; readonly reason: 'identity_conflict' };

const SELECT_LINK =
  'SELECT id, oidc_sub AS oidcSub, telegram_id AS telegramId, phone FROM users ' +
  'WHERE oidc_sub = ? OR telegram_id = ? LIMIT 3';

const IDENTITY_CONFLICT: LinkResult = { ok: false, reason: 'identity_conflict' };

function matchesIdentity(row: UserRow, identity: VerifiedIdentity): boolean {
  return row.oidcSub === identity.oidcSub && row.telegramId === identity.telegramId;
}

async function selectLinkRows(db: D1Database, identity: VerifiedIdentity): Promise<UserRow[]> {
  const result = await db
    .prepare(SELECT_LINK)
    .bind(identity.oidcSub, identity.telegramId)
    .all<UserRow>();
  return result.results ?? [];
}

/**
 * Идемпотентная привязка: создаёт пользователя только при отсутствии обеих связей,
 * при расхождении sub/telegram_id отказывает и ничего не объединяет.
 */
export async function resolveLinkedUser(
  db: D1Database,
  identity: VerifiedIdentity,
  nowIso: string,
): Promise<LinkResult> {
  const rows = await selectLinkRows(db, identity);

  if (rows.length > 1) {
    return IDENTITY_CONFLICT;
  }

  const existing = rows[0];
  if (existing) {
    if (!matchesIdentity(existing, identity)) {
      return IDENTITY_CONFLICT;
    }
    if (existing.phone !== identity.phone) {
      // Телефон может измениться у того же ID: это обновление профиля,
      // а не привязка другого аккаунта.
      await db
        .prepare('UPDATE users SET phone = ?, updated_at = ? WHERE id = ? AND oidc_sub = ?')
        .bind(identity.phone, nowIso, existing.id, identity.oidcSub)
        .run();
    }
    return { ok: true, userId: existing.id, created: false };
  }

  const userId = crypto.randomUUID();
  const insert = await db
    .prepare(
      `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at, next_task_no)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT DO NOTHING`,
    )
    .bind(userId, identity.telegramId, identity.oidcSub, identity.phone, nowIso, nowIso)
    .run();

  if (insert.meta.changes > 0) {
    return { ok: true, userId, created: true };
  }

  // Параллельный вход создал связь между SELECT и INSERT: используем её,
  // если она совпадает полностью, иначе это конфликт идентификаторов.
  const afterInsert = await selectLinkRows(db, identity);
  const raced = afterInsert.length === 1 ? afterInsert[0] : undefined;
  if (raced && matchesIdentity(raced, identity)) {
    return { ok: true, userId: raced.id, created: false };
  }
  return IDENTITY_CONFLICT;
}

/** Поиск ранее привязанного пользователя для Mini App (только telegram_id). */
export async function findUserByTelegramId(
  db: D1Database,
  telegramId: string,
): Promise<{ readonly id: string } | undefined> {
  const row = await db
    .prepare('SELECT id FROM users WHERE telegram_id = ? LIMIT 1')
    .bind(telegramId)
    .first<{ id: string }>();
  return row ?? undefined;
}
