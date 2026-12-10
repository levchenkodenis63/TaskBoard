import { bestEffortCleanup } from '../auth/best-effort';
import { rateLimitCleanupStatement } from './rate-limit';

/**
 * Техническое состояние бота в D1 (migrations/0006_bot_state.sql).
 *
 * Дедупликация Update и изменение задачи входят в один транзакционный
 * `D1.batch()`: уникальная строка `bot_updates` — первая запись batch, поэтому
 * повтор доставки падает на её UNIQUE-ограничении и атомарно откатывает все
 * изменения. Отдельная отметка «обработано» до или после мутации оставляла бы
 * окно потери/дублирования.
 */

/** Рекомендуемый срок дедупликации: с запасом к 24 часам хранения Update. */
export const BOT_UPDATE_RETENTION_SECONDS = 72 * 60 * 60;
/** Режим редактирования завершается сам через 10 минут (API.md §4). */
export const BOT_STATE_TTL_SECONDS = 10 * 60;
const CLEANUP_LIMIT = 100;

/**
 * Только текстовые режимы: выбор проекта привязан не к состоянию пользователя,
 * а к задаче и версии в самой кнопке (BOT-04).
 */
export type BotStateAction = 'edit_summary' | 'edit_description' | 'new_project';

export interface BotState {
  readonly action: BotStateAction;
  readonly taskId: string;
  /** Ожидаемая версия задачи на момент входа в режим. */
  readonly version: number | null;
  readonly expiresAt: string;
}

export function isoFromSeconds(nowSeconds: number): string {
  return new Date(nowSeconds * 1000).toISOString();
}

export function dedupeStatement(
  db: D1Database,
  updateId: string,
  nowSeconds: number,
): D1PreparedStatement {
  return db
    .prepare('INSERT INTO bot_updates (update_id, processed_at) VALUES (?, ?)')
    .bind(updateId, isoFromSeconds(nowSeconds));
}

/**
 * Ошибка UNIQUE именно по `bot_updates.update_id` означает повтор Update.
 * Любая другая ошибка D1 дублем не считается: вызывающая сторона отдаёт 500,
 * чтобы Telegram повторил доставку.
 */
export function isDuplicateUpdateError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique constraint failed:\s*bot_updates\.update_id/i.test(message);
}

export type DedupedBatchResult =
  | { readonly ok: true; readonly results: readonly D1Result[] }
  | { readonly ok: false; readonly duplicate: true };

export async function runDedupedBatch(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<DedupedBatchResult> {
  try {
    return { ok: true, results: await db.batch(statements) };
  } catch (error) {
    if (isDuplicateUpdateError(error)) return { ok: false, duplicate: true };
    throw error;
  }
}

export function botStateStatement(
  db: D1Database,
  userId: string,
  state: { action: BotStateAction; taskId: string; version: number | null },
  nowSeconds: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO bot_state (user_id, action, task_id, expires_at, version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         action = excluded.action,
         task_id = excluded.task_id,
         expires_at = excluded.expires_at,
         version = excluded.version,
         updated_at = excluded.updated_at`,
    )
    .bind(
      userId,
      state.action,
      state.taskId,
      isoFromSeconds(nowSeconds + BOT_STATE_TTL_SECONDS),
      state.version,
      isoFromSeconds(nowSeconds),
    );
}

/**
 * Закрытие режима. Необязательное условие позволяет связать его с записью,
 * которая проверяет квоту в той же транзакции: при исчерпанном лимите режим
 * остаётся, чтобы пользователь мог повторить ввод после окна.
 */
export function botStateClearStatement(
  db: D1Database,
  userId: string,
  condition?: { readonly sql: string; readonly params: readonly unknown[] },
): D1PreparedStatement {
  const gate = condition ? ` AND (${condition.sql})` : '';
  return db
    .prepare(`DELETE FROM bot_state WHERE user_id = ?${gate}`)
    .bind(userId, ...(condition?.params ?? []));
}

interface BotStateRow {
  action: string | null;
  taskId: string | null;
  version: number | null;
  expiresAt: string | null;
}

const STATE_ACTIONS: readonly BotStateAction[] = [
  'edit_summary',
  'edit_description',
  'new_project',
];

/**
 * Читает активный режим. Истёкшее состояние не применяется: следующий обычный
 * текст снова создаёт задачу.
 */
export async function readBotState(
  db: D1Database,
  userId: string,
  nowSeconds: number,
): Promise<BotState | undefined> {
  const row = await db
    .prepare(
      `SELECT action, task_id AS taskId, version, expires_at AS expiresAt
       FROM bot_state WHERE user_id = ? LIMIT 1`,
    )
    .bind(userId)
    .first<BotStateRow>();
  if (!row) return undefined;
  if (typeof row.action !== 'string' || !STATE_ACTIONS.includes(row.action as BotStateAction)) {
    return undefined;
  }
  if (typeof row.taskId !== 'string' || row.taskId.length === 0) return undefined;
  if (typeof row.expiresAt !== 'string' || row.expiresAt <= isoFromSeconds(nowSeconds)) {
    return undefined;
  }
  return {
    action: row.action as BotStateAction,
    taskId: row.taskId,
    version: typeof row.version === 'number' ? row.version : null,
    expiresAt: row.expiresAt,
  };
}

/**
 * Малое удаление истёкших технических записей: старые отметки дедупликации,
 * истёкшие режимы, кнопки проектов и продолжения списков. Ошибка уборки не
 * отменяет уже зафиксированный результат.
 */
export async function cleanupBotData(db: D1Database, nowSeconds: number): Promise<void> {
  const cutoff = isoFromSeconds(nowSeconds - BOT_UPDATE_RETENTION_SECONDS);
  const now = isoFromSeconds(nowSeconds);
  await bestEffortCleanup(() =>
    db.batch([
      db
        .prepare(
          `DELETE FROM bot_updates WHERE update_id IN (
             SELECT update_id FROM bot_updates WHERE processed_at < ? ORDER BY processed_at LIMIT ?
           )`,
        )
        .bind(cutoff, CLEANUP_LIMIT),
      db
        .prepare(
          `DELETE FROM bot_state WHERE user_id IN (
             SELECT user_id FROM bot_state WHERE expires_at <= ? LIMIT ?
           )`,
        )
        .bind(now, CLEANUP_LIMIT),
      db
        .prepare(
          `DELETE FROM bot_project_actions WHERE token IN (
             SELECT token FROM bot_project_actions WHERE expires_at <= ? LIMIT ?
           )`,
        )
        .bind(now, CLEANUP_LIMIT),
      db
        .prepare(
          `DELETE FROM bot_list_cursors WHERE token IN (
             SELECT token FROM bot_list_cursors WHERE expires_at <= ? LIMIT ?
           )`,
        )
        .bind(now, CLEANUP_LIMIT),
      rateLimitCleanupStatement(db, nowSeconds),
    ]),
  );
}
