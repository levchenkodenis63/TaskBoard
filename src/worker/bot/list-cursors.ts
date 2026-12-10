import type { Priority, Status } from '../../shared/enums';
import type { Period, StatusPageBounds, StatusPageCursor } from '../services/tasks';
import { isoFromSeconds } from './store';

/**
 * Продолжение списка задач в боте (TSK-008, BOT-03). `callback_data` несёт
 * только короткий токен, а фильтр статуса, период DONE с моментом расчёта,
 * приоритет, время сортировки и номер последней строки хранятся на сервере.
 * Так «Дальше» не зависит от предела смещения: страница продолжается по
 * последней строке сортировки и принадлежит владельцу.
 */

export const LIST_CURSOR_TTL_SECONDS = 30 * 60;

export interface ListCursorContext {
  readonly status: Status;
  readonly period: Period;
  readonly cursor: StatusPageCursor;
  readonly bounds: StatusPageBounds;
}

const STATUSES: readonly Status[] = ['BACKLOG', 'IN_PROGRESS', 'DONE'];
const PERIODS: readonly Period[] = ['today', '7d', '30d', 'all'];
const PRIORITIES: readonly Priority[] = ['BLOCKER', 'CRITICAL', 'MAJOR', 'NORMAL', 'LOW'];
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function listCursorStatement(
  db: D1Database,
  token: string,
  userId: string,
  context: ListCursorContext,
  nowSeconds: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO bot_list_cursors
         (token, user_id, status, period, priority, sort_at, task_no,
          lower_bound, upper_bound, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      token,
      userId,
      context.status,
      context.period,
      context.cursor.priority,
      context.cursor.sortAt,
      context.cursor.taskNo,
      context.bounds.lower,
      context.bounds.upper,
      isoFromSeconds(nowSeconds),
      isoFromSeconds(nowSeconds + LIST_CURSOR_TTL_SECONDS),
    );
}

interface ListCursorRow {
  status: string | null;
  period: string | null;
  priority: string | null;
  sortAt: string | null;
  taskNo: number | null;
  lowerBound: string | null;
  upperBound: string | null;
  expiresAt: string | null;
}

/** Читает продолжение по токену и владельцу; истёкшее — отказ. */
export async function readListCursor(
  db: D1Database,
  token: string,
  userId: string,
  nowSeconds: number,
): Promise<ListCursorContext | undefined> {
  const row = await db
    .prepare(
      `SELECT status, period, priority, sort_at AS sortAt, task_no AS taskNo,
              lower_bound AS lowerBound, upper_bound AS upperBound, expires_at AS expiresAt
       FROM bot_list_cursors WHERE token = ? AND user_id = ? LIMIT 1`,
    )
    .bind(token, userId)
    .first<ListCursorRow>();
  if (!row) return undefined;
  if (typeof row.expiresAt !== 'string' || !ISO_RE.test(row.expiresAt)) return undefined;
  if (row.expiresAt <= isoFromSeconds(nowSeconds)) return undefined;
  if (typeof row.status !== 'string' || !STATUSES.includes(row.status as Status)) return undefined;
  if (typeof row.period !== 'string' || !PERIODS.includes(row.period as Period)) return undefined;
  if (typeof row.priority !== 'string' || !PRIORITIES.includes(row.priority as Priority)) {
    return undefined;
  }
  // NULL допустим: строка сортировки без даты, продолжение идёт по task_no.
  if (row.sortAt !== null && (typeof row.sortAt !== 'string' || !ISO_RE.test(row.sortAt))) {
    return undefined;
  }
  if (row.taskNo === null || !Number.isSafeInteger(row.taskNo) || row.taskNo < 1) return undefined;
  const bound = (value: string | null): string | null | undefined =>
    value === null ? null : ISO_RE.test(value) ? value : undefined;
  const lower = bound(row.lowerBound);
  const upper = bound(row.upperBound);
  if (lower === undefined || upper === undefined) return undefined;
  if ((lower === null) !== (upper === null)) return undefined;

  return {
    status: row.status as Status,
    period: row.period as Period,
    cursor: {
      priority: row.priority as Priority,
      sortAt: row.sortAt,
      taskNo: row.taskNo,
    },
    bounds: { lower, upper },
  };
}
