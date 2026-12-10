import { sha256Hex } from '../auth/crypto';
import type { WriteCondition } from '../services/tasks';

/**
 * Ограничение частоты записей на actor (TASK.md «Границы безопасности»).
 * Учёт квоты входит в тот же `D1.batch()`, что дедупликация Update и мутация:
 * повторная доставка падает на UNIQUE `bot_updates` и откатывает инкремент,
 * поэтому дубль не расходует квоту; а запись применяется только если инкремент
 * в этой же транзакции остался в пределах лимита. Предварительного SELECT нет.
 */

export const BOT_WRITE_WINDOW_SECONDS = 60;
export const BOT_WRITE_MAX_ATTEMPTS = 20;

export interface BotWriteGate {
  /** Инкремент квоты: RETURNING даёт строку только в пределах лимита. */
  readonly statement: D1PreparedStatement;
  /** Условие записи, проверяемое в той же транзакции. */
  readonly condition: WriteCondition;
  readonly limit: number;
  readonly windowSeconds: number;
}

export async function createWriteGate(
  db: D1Database,
  actorId: string,
  nowSeconds: number,
  maxAttempts: number = BOT_WRITE_MAX_ATTEMPTS,
): Promise<BotWriteGate> {
  const keyHash = await sha256Hex(`bot-write:${actorId}`);
  const windowStart = Math.floor(nowSeconds / BOT_WRITE_WINDOW_SECONDS) * BOT_WRITE_WINDOW_SECONDS;

  return {
    limit: maxAttempts,
    windowSeconds: BOT_WRITE_WINDOW_SECONDS,
    statement: db
      .prepare(
        `INSERT INTO auth_rate_limits (key_hash, window_start, count)
         VALUES (?, ?, 1)
         ON CONFLICT (key_hash, window_start) DO UPDATE SET count = count + 1
         RETURNING count`,
      )
      .bind(keyHash, windowStart),
    condition: {
      sql: '(SELECT count FROM auth_rate_limits WHERE key_hash = ? AND window_start = ?) <= ?',
      params: [keyHash, windowStart, maxAttempts],
    },
  };
}

/**
 * Разрешена ли запись: счётчик из этого же batch не превысил лимит. Дубль до
 * этой точки не доходит — он откатывает batch на UNIQUE `bot_updates`, поэтому
 * квота не расходуется. Превысившие лимит попытки счётчик увеличивают, но
 * мутация в той же транзакции не применяется.
 */
export function isWriteAllowed(
  results: readonly D1Result[],
  index: number,
  limit: number,
): boolean {
  const rows = (results[index]?.results ?? []) as Array<{ count?: number }>;
  const count = rows[0]?.count;
  return typeof count === 'number' && count <= limit;
}

/** Малое удаление старых окон: счётчики живут ограниченное время. */
export function rateLimitCleanupStatement(
  db: D1Database,
  nowSeconds: number,
): D1PreparedStatement {
  return db
    .prepare('DELETE FROM auth_rate_limits WHERE window_start < ?')
    .bind(nowSeconds - BOT_WRITE_WINDOW_SECONDS * 60);
}
