import type {
  Counts,
  CreateTaskInput,
  GroupCounts,
  Task,
  TaskSnapshot,
  UpdateTaskInput,
} from '../../shared/dto';
import { PRIORITIES, PRIORITY_ORDER, type Priority, type Status } from '../../shared/enums';
import { foldCase } from '../../shared/unicode-case-fold';
import { base64UrlDecode, base64UrlEncode } from '../auth/crypto';

/**
 * CRUD задач и серверная выдача доски/истории (API.md §2).
 * Владелец всегда берётся из сессии, projectId проверяется вместе с записью,
 * completed_at согласуется со status, версия проверяется атомарно в WHERE.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const STATUS_RANK: Record<Status, number> = { BACKLOG: 0, IN_PROGRESS: 1, DONE: 2 };

const PERIODS = ['today', '7d', '30d', 'all'] as const;
export type Period = (typeof PERIODS)[number];
type View = 'board' | 'history';

export interface TaskListQuery {
  projectId: string | 'none' | null;
  period: Period;
  tz: string;
  view: View;
  q: string | null;
  limit: number;
  lowerBound: string | null;
  upperBound: string | null;
}

interface CursorPayload {
  v: 2;
  userId: string;
  projectId: string | 'none' | null;
  period: Period;
  tz: string;
  view: View;
  q: string | null;
  limit: number;
  lowerBound: string | null;
  upperBound: string | null;
  /** Последняя позиция сортировки для доски, истории и поиска. */
  lastStatus?: Status;
  lastPriority?: Priority;
  lastSort?: string;
  lastTaskNo?: number;
}

interface TaskRow {
  id: string;
  taskNo: number;
  summary: string;
  description: string;
  status: Status;
  priority: Priority;
  projectId: string | null;
  completedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  projectName: string | null;
}

export type ParsedTaskList =
  | { ok: false; reason: string }
  | { ok: true; query: TaskListQuery; cursor?: CursorPayload };

export type TaskListResult =
  | { ok: true; snapshot: TaskSnapshot }
  | { ok: false; reason: string };

export type CreateTaskResult =
  | { ok: true; task: Task }
  | { ok: false; reason: 'project_not_found' };

export type UpdateTaskResult =
  | { ok: true; task: Task }
  | { ok: false; reason: 'not_found' | 'version_conflict' | 'project_not_found' };

export type DeleteTaskResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'version_conflict' };

/**
 * Дополнительное условие записи, которое вычисляется в той же транзакции, что и
 * сама запись: так вызывающая сторона (бот) связывает дедупликацию Update,
 * учёт квоты и допустимую мутацию атомарно, без предварительного SELECT.
 * `sql` подставляется как `AND (sql)` в WHERE записи.
 */
export interface WriteCondition {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * Операция записи, подготовленная для составного `D1.batch()`.
 * `statements` можно объединить с другими записями в одной транзакции (так
 * TSK-008 связывает дедупликацию Update с изменением задачи), а `resolve`
 * разбирает результаты именно своих statements.
 */
export interface BatchedOperation<T> {
  readonly statements: D1PreparedStatement[];
  readonly resolve: (results: readonly D1Result[]) => Promise<T>;
}

function iso(nowSeconds: number): string {
  return new Date(nowSeconds * 1000).toISOString();
}

export function taskKey(taskNo: number): string {
  return `TSK-${String(taskNo).padStart(3, '0')}`;
}

function foldText(value: string): string {
  return foldCase(value.normalize('NFKC')).normalize('NFC');
}

/** UTC ISO 8601 в миллисекунды; `Z` и `.000Z` считаются одним моментом. */
function instantMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function timeZoneOffsetMs(tz: string, utcMs: number): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = dtf.formatToParts(new Date(utcMs));
  const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - utcMs;
}

function zonedMidnightIso(nowSeconds: number, tz: string): string {
  const nowMs = nowSeconds * 1000;
  const localDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nowMs));
  const [year, month, day] = localDate.split('-').map(Number);
  const base = Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1);

  // Местная полночь — неподвижная точка `T = base - offset(T)`. Итерация
  // учитывает смену смещения в течение суток (DST), а не только смещение
  // в полночь UTC.
  let lower = base;
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const next = base - timeZoneOffsetMs(tz, lower);
    if (next === lower) break;
    lower = next;
  }
  return new Date(lower).toISOString();
}

function periodBounds(
  period: Period,
  tz: string,
  nowSeconds: number,
): { lower: string | null; upper: string | null } {
  if (period === 'all') return { lower: null, upper: null };
  if (period === 'today') {
    return { lower: zonedMidnightIso(nowSeconds, tz), upper: iso(nowSeconds) };
  }
  const days = period === '7d' ? 7 : 30;
  return {
    lower: iso(nowSeconds - days * 24 * 60 * 60),
    upper: iso(nowSeconds),
  };
}

function emptyCounts(): Counts {
  return { BACKLOG: 0, IN_PROGRESS: 0, DONE: 0 };
}

function emptyGroupCounts(): GroupCounts {
  const zero = { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, NORMAL: 0, LOW: 0 };
  return { BACKLOG: { ...zero }, IN_PROGRESS: { ...zero }, DONE: { ...zero } };
}

function encodeCursor(payload: CursorPayload): string {
  return base64UrlEncode(encoder.encode(JSON.stringify(payload)));
}

function decodeCursor(raw: string): CursorPayload | undefined {
  try {
    const text = decoder.decode(base64UrlDecode(raw));
    const value = JSON.parse(text) as CursorPayload;
    if (value.v !== 2 || typeof value.userId !== 'string') return undefined;
    return value;
  } catch {
    return undefined;
  }
}

const ISO_NORM_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isValidCursor(cursor: CursorPayload): boolean {
  if (
    !Array.isArray(PERIODS) ||
    !(PERIODS as readonly string[]).includes(cursor.period) ||
    (cursor.view !== 'board' && cursor.view !== 'history') ||
    !Number.isSafeInteger(cursor.limit) ||
    cursor.limit < 1 ||
    cursor.limit > 100
  ) {
    return false;
  }
  const boundValid = (value: string | null): boolean => value === null || ISO_NORM_RE.test(value);
  if (!boundValid(cursor.lowerBound) || !boundValid(cursor.upperBound)) {
    return false;
  }
  return (
    (cursor.lastStatus === 'BACKLOG' || cursor.lastStatus === 'IN_PROGRESS' || cursor.lastStatus === 'DONE') &&
    (cursor.lastPriority === 'BLOCKER' ||
      cursor.lastPriority === 'CRITICAL' ||
      cursor.lastPriority === 'MAJOR' ||
      cursor.lastPriority === 'NORMAL' ||
      cursor.lastPriority === 'LOW') &&
    typeof cursor.lastSort === 'string' &&
    ISO_NORM_RE.test(cursor.lastSort) &&
    typeof cursor.lastTaskNo === 'number' &&
    Number.isSafeInteger(cursor.lastTaskNo) &&
    cursor.lastTaskNo >= 1
  );
}

function mapTask(row: TaskRow): Task {
  return {
    id: row.id,
    key: taskKey(row.taskNo),
    summary: row.summary,
    description: row.description,
    status: row.status,
    priority: row.priority,
    projectId: row.projectId,
    completedAt: row.completedAt,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function compareTasks(left: TaskRow, right: TaskRow): number {
  const statusDiff = STATUS_RANK[left.status] - STATUS_RANK[right.status];
  if (statusDiff !== 0) return statusDiff;

  const priorityDiff = PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority];
  if (priorityDiff !== 0) return priorityDiff;

  if (left.status === 'DONE') {
    const leftDone = instantMs(left.completedAt) ?? Number.NEGATIVE_INFINITY;
    const rightDone = instantMs(right.completedAt) ?? Number.NEGATIVE_INFINITY;
    if (leftDone !== rightDone) return rightDone - leftDone;
  } else {
    const leftCreated = instantMs(left.createdAt) ?? Number.NEGATIVE_INFINITY;
    const rightCreated = instantMs(right.createdAt) ?? Number.NEGATIVE_INFINITY;
    if (leftCreated !== rightCreated) return rightCreated - leftCreated;
  }

  return (right.taskNo ?? 0) - (left.taskNo ?? 0);
}

const TASK_SELECT = `
  SELECT t.id, t.task_no AS taskNo, t.summary, t.description, t.status, t.priority,
         t.project_id AS projectId, t.completed_at AS completedAt, t.version,
         t.created_at AS createdAt, t.updated_at AS updatedAt,
         p.name AS projectName
  FROM tasks t
  LEFT JOIN projects p ON p.id = t.project_id AND p.user_id = t.user_id
`;

async function getTaskRow(
  db: D1Database,
  userId: string,
  taskId: string,
): Promise<TaskRow | undefined> {
  const row = await db
    .prepare(`${TASK_SELECT} WHERE t.id = ? AND t.user_id = ? LIMIT 1`)
    .bind(taskId, userId)
    .first<TaskRow>();
  return row ?? undefined;
}

export async function getTask(
  db: D1Database,
  userId: string,
  taskId: string,
): Promise<Task | undefined> {
  const row = await getTaskRow(db, userId, taskId);
  return row ? mapTask(row) : undefined;
}

export function parseTaskListQuery(
  searchParams: URLSearchParams,
  userId: string,
  nowSeconds: number,
): ParsedTaskList {
  const projectIdRaw = searchParams.get('projectId');
  let projectId: string | 'none' | null = null;
  if (projectIdRaw !== null && projectIdRaw !== 'none') {
    if (!isUuid(projectIdRaw)) return { ok: false, reason: 'invalid_project_id' };
    projectId = projectIdRaw;
  } else if (projectIdRaw === 'none') {
    projectId = 'none';
  }

  const periodRaw = searchParams.get('period') ?? '7d';
  if (!(PERIODS as readonly string[]).includes(periodRaw)) {
    return { ok: false, reason: 'invalid_period' };
  }
  const period = periodRaw as Period;

  const viewRaw = searchParams.get('view') ?? 'board';
  if (viewRaw !== 'board' && viewRaw !== 'history') {
    return { ok: false, reason: 'invalid_view' };
  }
  const view = viewRaw as View;

  const tz = searchParams.get('tz') ?? 'UTC';
  if (period === 'today' && !isValidTimeZone(tz)) {
    return { ok: false, reason: 'invalid_tz' };
  }

  const qRaw = searchParams.get('q');
  let q: string | null = null;
  if (qRaw !== null) {
    const trimmed = qRaw.trim();
    if (trimmed.length === 0) return { ok: false, reason: 'empty_q' };
    q = trimmed;
  }
  if (view === 'history' && q !== null) {
    return { ok: false, reason: 'q_history_conflict' };
  }

  const limitRaw = searchParams.get('limit') ?? '50';
  if (!/^[0-9]+$/.test(limitRaw)) return { ok: false, reason: 'invalid_limit' };
  const limit = Number(limitRaw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return { ok: false, reason: 'invalid_limit' };
  }

  const cursorRaw = searchParams.get('cursor');
  if (cursorRaw !== null) {
    const cursor = decodeCursor(cursorRaw);
    if (!cursor || cursor.userId !== userId || !isValidCursor(cursor)) {
      return { ok: false, reason: 'invalid_cursor' };
    }
    if (
      cursor.projectId !== projectId ||
      cursor.period !== period ||
      cursor.tz !== tz ||
      cursor.view !== view ||
      cursor.q !== q ||
      cursor.limit !== limit
    ) {
      return { ok: false, reason: 'invalid_cursor' };
    }
    return {
      ok: true,
      query: {
        projectId,
        period,
        tz,
        view,
        q,
        limit,
        lowerBound: cursor.lowerBound,
        upperBound: cursor.upperBound,
      },
      cursor,
    };
  }

  const bounds = periodBounds(period, tz, nowSeconds);
  return {
    ok: true,
    query: {
      projectId,
      period,
      tz,
      view,
      q,
      limit,
      lowerBound: bounds.lower,
      upperBound: bounds.upper,
    },
  };
}

const COMPLETED_NORM = "strftime('%Y-%m-%dT%H:%M:%fZ', t.completed_at)";
const CREATED_NORM = "strftime('%Y-%m-%dT%H:%M:%fZ', t.created_at)";
const STATUS_RANK_SQL =
  "CASE t.status WHEN 'BACKLOG' THEN 0 WHEN 'IN_PROGRESS' THEN 1 ELSE 2 END";
const PRIORITY_RANK_SQL =
  "CASE t.priority WHEN 'BLOCKER' THEN 0 WHEN 'CRITICAL' THEN 1 WHEN 'MAJOR' THEN 2 WHEN 'NORMAL' THEN 3 ELSE 4 END";
const SORT_NORM_SQL = `CASE WHEN t.status = 'DONE' THEN ${COMPLETED_NORM} ELSE ${CREATED_NORM} END`;

interface ScopeSql {
  readonly where: string;
  readonly params: unknown[];
}

interface AggregateRow {
  backlog: number;
  in_progress: number;
  done_period: number;
  done_all: number;
  matched: number;
  [key: string]: number;
}

function isoLiteral(value: string | null): string {
  if (value === null) return 'NULL';
  if (!ISO_NORM_RE.test(value)) throw new Error('invalid iso bound');
  return `'${value}'`;
}

function buildScopeSql(projectId: string | 'none' | null, userId: string): ScopeSql {
  const params: unknown[] = [userId];
  let projectSql = '';
  if (projectId === 'none') {
    projectSql = 'AND t.project_id IS NULL';
  } else if (typeof projectId === 'string') {
    projectSql = 'AND t.project_id = ?';
    params.push(projectId);
  }
  return { where: `t.user_id = ? ${projectSql}`, params };
}

function buildDonePeriodSql(query: TaskListQuery): string {
  if (query.period === 'all') return "t.status = 'DONE'";
  return `t.status = 'DONE' AND ${COMPLETED_NORM} >= ${isoLiteral(query.lowerBound)} AND ${COMPLETED_NORM} <= ${isoLiteral(query.upperBound)}`;
}

function buildCandidateSql(query: TaskListQuery): string {
  if (query.view === 'history') {
    if (query.period === 'all') return '0';
    return `t.status = 'DONE' AND ${COMPLETED_NORM} < ${isoLiteral(query.lowerBound)}`;
  }
  if (query.period === 'all') return '1';
  return `(t.status <> 'DONE' OR (t.status = 'DONE' AND ${COMPLETED_NORM} >= ${isoLiteral(query.lowerBound)} AND ${COMPLETED_NORM} <= ${isoLiteral(query.upperBound)}))`;
}

function buildAggregateSql(
  query: TaskListQuery,
  scope: ScopeSql,
  includeMatched: boolean,
): string {
  const donePeriodSql = buildDonePeriodSql(query);
  const selects = [
    "SUM(CASE WHEN t.status = 'BACKLOG' THEN 1 ELSE 0 END) AS backlog",
    "SUM(CASE WHEN t.status = 'IN_PROGRESS' THEN 1 ELSE 0 END) AS in_progress",
    `SUM(CASE WHEN ${donePeriodSql} THEN 1 ELSE 0 END) AS done_period`,
    "SUM(CASE WHEN t.status = 'DONE' THEN 1 ELSE 0 END) AS done_all",
  ];
  if (includeMatched) {
    selects.push(`SUM(CASE WHEN ${buildCandidateSql(query)} THEN 1 ELSE 0 END) AS matched`);
  }
  for (const status of ['BACKLOG', 'IN_PROGRESS'] as const) {
    for (const priority of PRIORITIES) {
      selects.push(
        `SUM(CASE WHEN t.status = '${status}' AND t.priority = '${priority}' THEN 1 ELSE 0 END) AS g_${status}_${priority}`,
      );
    }
  }
  for (const priority of PRIORITIES) {
    selects.push(
      `SUM(CASE WHEN ${donePeriodSql} AND t.priority = '${priority}' THEN 1 ELSE 0 END) AS g_DONE_${priority}`,
    );
  }
  return `SELECT ${selects.join(', ')} FROM tasks t WHERE ${scope.where}`;
}

function aggregateToSnapshotParts(row: AggregateRow): {
  counts: Counts;
  groupCounts: GroupCounts;
  hiddenDone: number;
  matched: number;
} {
  const counts = emptyCounts();
  counts.BACKLOG = row.backlog ?? 0;
  counts.IN_PROGRESS = row.in_progress ?? 0;
  counts.DONE = row.done_period ?? 0;
  const hiddenDone = (row.done_all ?? 0) - counts.DONE;
  const groupCounts = emptyGroupCounts();
  for (const status of ['BACKLOG', 'IN_PROGRESS'] as const) {
    for (const priority of PRIORITIES) {
      groupCounts[status][priority] = row[`g_${status}_${priority}`] ?? 0;
    }
  }
  for (const priority of PRIORITIES) {
    groupCounts.DONE[priority] = row[`g_DONE_${priority}`] ?? 0;
  }
  return { counts, groupCounts, hiddenDone, matched: row.matched ?? 0 };
}

function buildCursorSql(cursor: CursorPayload | undefined): string {
  if (!cursor || cursor.q !== null || cursor.lastStatus === undefined || cursor.lastPriority === undefined) {
    return '';
  }
  const statusRank = STATUS_RANK[cursor.lastStatus];
  const priorityRank = PRIORITY_ORDER[cursor.lastPriority];
  const sort = isoLiteral(cursor.lastSort ?? null);
  return `AND (
    ${STATUS_RANK_SQL} > ${statusRank}
    OR (${STATUS_RANK_SQL} = ${statusRank} AND ${PRIORITY_RANK_SQL} > ${priorityRank})
    OR (${STATUS_RANK_SQL} = ${statusRank} AND ${PRIORITY_RANK_SQL} = ${priorityRank} AND ${SORT_NORM_SQL} < ${sort})
    OR (${STATUS_RANK_SQL} = ${statusRank} AND ${PRIORITY_RANK_SQL} = ${priorityRank} AND ${SORT_NORM_SQL} = ${sort} AND t.task_no < ${cursor.lastTaskNo ?? 0})
  )`;
}

function sortTimeOf(row: TaskRow): string {
  const value = row.status === 'DONE' ? row.completedAt : row.createdAt;
  const parsed = instantMs(value);
  if (parsed === null) return new Date(0).toISOString();
  return new Date(parsed).toISOString();
}

function cursorToRow(cursor: CursorPayload): TaskRow | undefined {
  if (
    cursor.lastStatus === undefined ||
    cursor.lastPriority === undefined ||
    cursor.lastSort === undefined ||
    cursor.lastTaskNo === undefined
  ) {
    return undefined;
  }
  return {
    id: '',
    taskNo: cursor.lastTaskNo,
    summary: '',
    description: '',
    status: cursor.lastStatus,
    priority: cursor.lastPriority,
    projectId: null,
    completedAt: cursor.lastStatus === 'DONE' ? cursor.lastSort : null,
    version: 0,
    createdAt: cursor.lastStatus === 'DONE' ? new Date(0).toISOString() : cursor.lastSort,
    updatedAt: new Date(0).toISOString(),
    projectName: null,
  };
}

function keysetStartIndex(candidates: readonly TaskRow[], cursor: CursorPayload | undefined): number {
  if (!cursor) return 0;
  const cursorRow = cursorToRow(cursor);
  if (!cursorRow) return 0;
  const index = candidates.findIndex((row) => compareTasks(row, cursorRow) > 0);
  return index === -1 ? candidates.length : index;
}

const PAGE_SELECT = `
  SELECT t.id, t.task_no AS taskNo, t.summary, t.description, t.status, t.priority,
         t.project_id AS projectId, t.completed_at AS completedAt, t.version,
         t.created_at AS createdAt, t.updated_at AS updatedAt,
         p.name AS projectName
  FROM tasks t
  LEFT JOIN projects p ON p.id = t.project_id AND p.user_id = t.user_id
`;

export async function listTasks(
  db: D1Database,
  userId: string,
  parsed: ParsedTaskList,
): Promise<TaskListResult> {
  if (!parsed.ok) return parsed;
  const { query, cursor } = parsed;

  if (query.projectId !== null && query.projectId !== 'none') {
    const owned = await db
      .prepare('SELECT id FROM projects WHERE id = ? AND user_id = ? LIMIT 1')
      .bind(query.projectId, userId)
      .first<{ id: string }>();
    if (!owned) return { ok: false, reason: 'project_not_found' };
  }

  const scope = buildScopeSql(query.projectId, userId);

  if (query.q !== null) {
    // Полный Unicode case folding недоступен в SQLite без денормализованной
    // колонки, поэтому поиск фильтрует JS-проекцию. Агрегаты и проекция читаются
    // одним атомарным batch, а курсор продолжает страницу по последней позиции
    // сортировки (keyset), а не по offset.
    const aggregateSql = buildAggregateSql(query, scope, false);
    const scanSql = `${PAGE_SELECT} WHERE ${scope.where}`;
    const results = await db.batch([
      db.prepare(aggregateSql).bind(...scope.params),
      db.prepare(scanSql).bind(...scope.params),
    ]);

    const aggregate = (results[0]?.results as AggregateRow[] | undefined)?.[0];
    const rows = (results[1]?.results as TaskRow[] | undefined) ?? [];

    const needle = foldText(query.q);
    const candidates = rows.filter((row) =>
      [row.summary, row.description, taskKey(row.taskNo), row.projectName ?? ''].some((field) =>
        foldText(field).includes(needle),
      ),
    );
    candidates.sort(compareTasks);

    const matched = candidates.length;
    const start = keysetStartIndex(candidates, cursor);
    const end = Math.min(start + query.limit, matched);
    const page = candidates.slice(start, end);

    let nextCursor: string | null = null;
    if (end < matched) {
      const last = page[page.length - 1];
      if (last) {
        nextCursor = encodeCursor({
          v: 2,
          userId,
          projectId: query.projectId,
          period: query.period,
          tz: query.tz,
          view: query.view,
          q: query.q,
          limit: query.limit,
          lowerBound: query.lowerBound,
          upperBound: query.upperBound,
          lastStatus: last.status,
          lastPriority: last.priority,
          lastSort: sortTimeOf(last),
          lastTaskNo: last.taskNo,
        });
      }
    }

    const parts = aggregate ? aggregateToSnapshotParts(aggregate) : undefined;
    const snapshot: TaskSnapshot = {
      tasks: page.map(mapTask),
      counts: parts?.counts ?? emptyCounts(),
      groupCounts: parts?.groupCounts ?? emptyGroupCounts(),
      hiddenDone: parts?.hiddenDone ?? 0,
      matched,
      nextCursor,
    };
    return { ok: true, snapshot };
  }

  const aggregateSql = buildAggregateSql(query, scope, true);
  const cursorSql = buildCursorSql(cursor);
  const pageParams = [...scope.params, query.limit + 1];
  const pageSql = `${PAGE_SELECT} WHERE ${scope.where} AND ${buildCandidateSql(query)} ${cursorSql}
       ORDER BY ${STATUS_RANK_SQL} ASC, ${PRIORITY_RANK_SQL} ASC, ${SORT_NORM_SQL} DESC, t.task_no DESC
       LIMIT ?`;

  const results = await db.batch([
    db.prepare(aggregateSql).bind(...scope.params),
    db.prepare(pageSql).bind(...pageParams),
  ]);

  const aggregate = (results[0]?.results as AggregateRow[] | undefined)?.[0];
  const parts = aggregate ? aggregateToSnapshotParts(aggregate) : undefined;
  const matched = parts?.matched ?? 0;

  const rows = (results[1]?.results as TaskRow[] | undefined) ?? [];
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;

  let nextCursor: string | null = null;
  if (hasMore) {
    const last = page[page.length - 1];
    if (last) {
      nextCursor = encodeCursor({
        v: 2,
        userId,
        projectId: query.projectId,
        period: query.period,
        tz: query.tz,
        view: query.view,
        q: query.q,
        limit: query.limit,
        lowerBound: query.lowerBound,
        upperBound: query.upperBound,
        lastStatus: last.status,
        lastPriority: last.priority,
        lastSort: sortTimeOf(last),
        lastTaskNo: last.taskNo,
      });
    }
  }

  const snapshot: TaskSnapshot = {
    tasks: page.map(mapTask),
    counts: parts?.counts ?? emptyCounts(),
    groupCounts: parts?.groupCounts ?? emptyGroupCounts(),
    hiddenDone: parts?.hiddenDone ?? 0,
    matched,
    nextCursor,
  };
  return { ok: true, snapshot };
}

/**
 * Подготавливает создания задачи: INSERT с RETURNING task_no и инкремент
 * `users.next_task_no` в одном batch. `resolve` вызывается с результатами,
 * соответствующими возвращённым statements (в том же порядке).
 */
export function createTaskBatch(
  db: D1Database,
  userId: string,
  input: CreateTaskInput,
  nowSeconds: number,
  condition?: WriteCondition,
): BatchedOperation<CreateTaskResult> {
  const nowIso = iso(nowSeconds);
  const id = crypto.randomUUID();
  const completedAt = input.status === 'DONE' ? nowIso : null;

  const statements = [
    db
      .prepare(
        `INSERT INTO tasks
           (id, user_id, project_id, task_no, summary, description, status, priority,
            version, created_at, updated_at, completed_at)
         SELECT ?, ?, ?, u.next_task_no, ?, ?, ?, ?, 1, ?, ?, ?
         FROM users u
         WHERE u.id = ?
           AND (? IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id = ? AND p.user_id = ?))
           ${condition ? `AND (${condition.sql})` : ''}
         RETURNING task_no`,
      )
      .bind(
        id,
        userId,
        input.projectId,
        input.summary,
        input.description,
        input.status,
        input.priority,
        nowIso,
        nowIso,
        completedAt,
        userId,
        input.projectId,
        input.projectId,
        userId,
        ...(condition?.params ?? []),
      ),
    db
      .prepare(
        `UPDATE users SET next_task_no = next_task_no + 1
         WHERE id = ? AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND user_id = ?)`,
      )
      .bind(userId, id, userId),
  ];

  return {
    statements,
    resolve: async (results: readonly D1Result[]): Promise<CreateTaskResult> => {
      const inserted = (results[0]?.results ?? []) as Array<{ task_no?: number }>;
      const taskNo = inserted[0]?.task_no;
      if (typeof taskNo !== 'number') {
        return { ok: false, reason: 'project_not_found' };
      }
      return {
        ok: true,
        task: {
          id,
          key: taskKey(taskNo),
          summary: input.summary,
          description: input.description,
          status: input.status,
          priority: input.priority,
          projectId: input.projectId,
          completedAt,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      };
    },
  };
}

export async function createTask(
  db: D1Database,
  userId: string,
  input: CreateTaskInput,
  nowSeconds: number,
): Promise<CreateTaskResult> {
  const operation = createTaskBatch(db, userId, input, nowSeconds);
  return operation.resolve(await db.batch(operation.statements));
}

/**
 * Подготавливает PATCH задачи: одна проверка `owner/version` живёт прямо в
 * записи, поэтому операцию можно объединить с дедупликацией Update.
 */
export function updateTaskBatch(
  db: D1Database,
  userId: string,
  taskId: string,
  input: UpdateTaskInput,
  nowSeconds: number,
  condition?: WriteCondition,
): BatchedOperation<UpdateTaskResult> {
  const nowIso = iso(nowSeconds);
  const sets: string[] = [];
  const params: unknown[] = [];

  if (input.summary !== undefined) {
    sets.push('summary = ?');
    params.push(input.summary);
  }
  if (input.description !== undefined) {
    sets.push('description = ?');
    params.push(input.description);
  }
  if (input.priority !== undefined) {
    sets.push('priority = ?');
    params.push(input.priority);
  }
  if (input.status !== undefined) {
    sets.push('status = ?');
    params.push(input.status);
    sets.push(
      `completed_at = CASE
        WHEN ? = 'DONE' AND status = 'DONE' THEN completed_at
        WHEN ? = 'DONE' THEN ?
        ELSE NULL END`,
    );
    params.push(input.status, input.status, nowIso);
  }
  if (input.projectId !== undefined) {
    sets.push('project_id = ?');
    params.push(input.projectId);
  }
  sets.push('version = version + 1');
  sets.push('updated_at = ?');
  params.push(nowIso);

  let projectCheck = '';
  params.push(taskId, userId, input.version);
  if (typeof input.projectId === 'string') {
    projectCheck = 'AND EXISTS (SELECT 1 FROM projects p WHERE p.id = ? AND p.user_id = ?)';
    params.push(input.projectId, userId);
  }

  const statements = [
    db
      .prepare(
        `UPDATE tasks SET ${sets.join(', ')} WHERE id = ? AND user_id = ? AND version = ? ${projectCheck}
           ${condition ? `AND (${condition.sql})` : ''}
         RETURNING id, task_no AS taskNo, summary, description, status, priority,
                   project_id AS projectId, completed_at AS completedAt, version,
                   created_at AS createdAt, updated_at AS updatedAt`,
      )
      .bind(...params, ...(condition?.params ?? [])),
  ];

  return {
    statements,
    resolve: async (results: readonly D1Result[]): Promise<UpdateTaskResult> => {
      const rows = (results[0]?.results ?? []) as TaskRow[];
      const row = rows[0];
      if (row) return { ok: true, task: mapTask(row) };
      const existing = await db
        .prepare('SELECT version FROM tasks WHERE id = ? AND user_id = ? LIMIT 1')
        .bind(taskId, userId)
        .first<{ version: number }>();
      if (!existing) return { ok: false, reason: 'not_found' };
      if (existing.version !== input.version) return { ok: false, reason: 'version_conflict' };
      return { ok: false, reason: 'project_not_found' };
    },
  };
}

export async function updateTask(
  db: D1Database,
  userId: string,
  taskId: string,
  input: UpdateTaskInput,
  nowSeconds: number,
): Promise<UpdateTaskResult> {
  const operation = updateTaskBatch(db, userId, taskId, input, nowSeconds);
  return operation.resolve(await db.batch(operation.statements));
}

export async function deleteTask(
  db: D1Database,
  userId: string,
  taskId: string,
  version: number,
): Promise<DeleteTaskResult> {
  const result = await db
    .prepare('DELETE FROM tasks WHERE id = ? AND user_id = ? AND version = ?')
    .bind(taskId, userId, version)
    .run();

  if ((result.meta?.changes ?? 0) === 0) {
    const existing = await db
      .prepare('SELECT version FROM tasks WHERE id = ? AND user_id = ? LIMIT 1')
      .bind(taskId, userId)
      .first<{ version: number }>();
    if (!existing) return { ok: false, reason: 'not_found' };
    return { ok: false, reason: 'version_conflict' };
  }
  return { ok: true };
}

/**
 * Ограниченная порция задач одного статуса для списков Telegram-бота
 * (TSK-008, API.md §4). Порядок — как у доски: приоритет, затем время (для DONE —
 * completedAt) и task_no. Продолжение — по последней строке сортировки (keyset),
 * а не по смещению: жёсткого предела страниц нет, строки не повторяются и не
 * теряются при стабильных данных.
 */
export interface StatusPageCursor {
  readonly priority: Priority;
  /**
   * Нормализованное время сортировки последней показанной строки.
   * `null` — у строки нет даты (например, `created_at IS NULL`): такие строки
   * идут после датированных при `ORDER BY ... DESC`, и продолжение внутри их
   * группы идёт по `task_no`.
   */
  readonly sortAt: string | null;
  readonly taskNo: number;
}

/** Границы периода DONE фиксируются на первой странице (момент расчёта). */
export interface StatusPageBounds {
  readonly lower: string | null;
  readonly upper: string | null;
}

export interface StatusPageQuery {
  readonly status: Status;
  readonly period: Period;
  readonly limit: number;
  /** Продолжение после указанной строки; null/undefined — первая страница. */
  readonly cursor?: StatusPageCursor | null;
  /** Границы периода из первой страницы; без них считаются от текущего момента. */
  readonly bounds?: StatusPageBounds | null;
}

export interface StatusPage {
  readonly tasks: Task[];
  /** Задач в статусе с учётом периода (для DONE — за период). */
  readonly total: number;
  /** DONE вне выбранного периода: столько задач скрыто. */
  readonly hiddenDone: number;
  /** Границы периода, использованные для этой страницы. */
  readonly bounds: StatusPageBounds;
  /** Строка, после которой продолжается список, либо null в конце. */
  readonly nextCursor: StatusPageCursor | null;
}

export const STATUS_PAGE_DEFAULT_LIMIT = 10;

const STATUS_PAGE_ORDER = `${PRIORITY_RANK_SQL} ASC, ${SORT_NORM_SQL} DESC, t.task_no DESC`;

/**
 * Предикат продолжения согласован с SQL-сортировкой: `ORDER BY priority,
 * sort DESC, task_no DESC` в SQLite ставит строки без даты последними, поэтому
 * после датированной строки в ту же выборку входят и строки `sort IS NULL`,
 * а внутри группы NULL продолжение идёт по убыванию `task_no`.
 */
function keysetSql(cursor: StatusPageCursor | null | undefined): string {
  if (!cursor) return '';
  const rank = PRIORITY_ORDER[cursor.priority];
  if (cursor.sortAt === null) {
    return ` AND (
      ${PRIORITY_RANK_SQL} > ${rank}
      OR (${PRIORITY_RANK_SQL} = ${rank} AND ${SORT_NORM_SQL} IS NULL AND t.task_no < ?)
    )`;
  }
  return ` AND (
    ${PRIORITY_RANK_SQL} > ${rank}
    OR (${PRIORITY_RANK_SQL} = ${rank} AND (${SORT_NORM_SQL} < ? OR ${SORT_NORM_SQL} IS NULL))
    OR (${PRIORITY_RANK_SQL} = ${rank} AND ${SORT_NORM_SQL} = ? AND t.task_no < ?)
  )`;
}

function keysetParams(cursor: StatusPageCursor | null | undefined): unknown[] {
  if (!cursor) return [];
  if (cursor.sortAt === null) return [cursor.taskNo];
  return [cursor.sortAt, cursor.sortAt, cursor.taskNo];
}

/** Ключ сортировки строки: `null`, если даты нет (согласовано с SQL). */
function pageSortKeyOf(row: TaskRow): string | null {
  const value = row.status === 'DONE' ? row.completedAt : row.createdAt;
  const parsed = instantMs(value);
  return parsed === null ? null : new Date(parsed).toISOString();
}

export async function listStatusPage(
  db: D1Database,
  userId: string,
  query: StatusPageQuery,
  nowSeconds: number,
): Promise<StatusPage> {
  const limit = Math.min(Math.max(query.limit, 1), 50);
  const bounds: StatusPageBounds =
    query.status === 'DONE' && query.period !== 'all'
      ? (query.bounds ?? periodBounds(query.period, 'UTC', nowSeconds))
      : { lower: null, upper: null };

  const params: unknown[] = [userId, query.status];
  let periodSql = '';
  if (query.status === 'DONE' && query.period !== 'all') {
    periodSql = ` AND ${COMPLETED_NORM} >= ? AND ${COMPLETED_NORM} <= ?`;
    params.push(bounds.lower, bounds.upper);
  }

  const countSql = `SELECT
      COUNT(*) AS total,
      (SELECT COUNT(*) FROM tasks h WHERE h.user_id = ? AND h.status = 'DONE') AS doneAll
    FROM tasks t WHERE t.user_id = ? AND t.status = ?${periodSql}`;

  // Читается на одну строку больше лимита: наличие продолжения видно по факту.
  const pageSql = `${PAGE_SELECT}
    WHERE t.user_id = ? AND t.status = ?${periodSql}${keysetSql(query.cursor)}
    ORDER BY ${STATUS_PAGE_ORDER}
    LIMIT ?`;

  const results = await db.batch([
    db.prepare(countSql).bind(userId, ...params),
    db.prepare(pageSql).bind(...params, ...keysetParams(query.cursor), limit + 1),
  ]);

  const counts = ((results[0]?.results ?? []) as Array<{ total: number; doneAll: number }>)[0];
  const total = counts?.total ?? 0;
  const doneAll = counts?.doneAll ?? 0;
  const rows = (results[1]?.results ?? []) as TaskRow[];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  return {
    tasks: page.map(mapTask),
    total,
    hiddenDone:
      query.status === 'DONE' && query.period !== 'all' ? Math.max(0, doneAll - total) : 0,
    bounds,
    nextCursor:
      hasMore && last
        ? {
            priority: last.priority,
            sortAt: pageSortKeyOf(last),
            taskNo: last.taskNo,
          }
        : null,
  };
}
