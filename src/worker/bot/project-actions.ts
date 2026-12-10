import { randomToken } from '../auth/crypto';
import { isoFromSeconds } from './store';

/**
 * Кнопки проекта (TSK-008, BOT-04). В `callback_data` уходит только короткий
 * непрозрачный токен (22 символа base64url, ≤64 байта вместе с префиксом), а
 * владелец, исходная задача, действие, проект и ожидаемая версия хранятся на
 * сервере вместе со сроком действия. Поэтому кнопка из старого меню не меняет
 * другую задачу и перестаёт работать после истечения срока даже при неизменной
 * версии задачи.
 */

export const PROJECT_ACTION_TTL_SECONDS = 10 * 60;

export type ProjectActionKind = 'assign' | 'clear' | 'create';

export interface ProjectAction {
  readonly action: ProjectActionKind;
  readonly taskId: string;
  readonly projectId: string | null;
  readonly version: number;
}

export interface IssuedProjectActions {
  /** Токены кнопок проектов в порядке переданных идентификаторов. */
  readonly assignTokens: readonly string[];
  readonly clearToken: string;
  readonly createToken: string;
  readonly statements: D1PreparedStatement[];
}

export interface ProjectActionIssueInput {
  readonly userId: string;
  readonly taskId: string;
  readonly version: number;
  readonly projectIds: readonly string[];
  readonly nowSeconds: number;
}

const ACTIONS: readonly ProjectActionKind[] = ['assign', 'clear', 'create'];

function insertStatement(
  db: D1Database,
  input: {
    readonly token: string;
    readonly userId: string;
    readonly taskId: string;
    readonly action: ProjectActionKind;
    readonly projectId: string | null;
    readonly version: number;
    readonly nowSeconds: number;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO bot_project_actions
         (token, user_id, task_id, action, project_id, version, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.token,
      input.userId,
      input.taskId,
      input.action,
      input.projectId,
      input.version,
      isoFromSeconds(input.nowSeconds),
      isoFromSeconds(input.nowSeconds + PROJECT_ACTION_TTL_SECONDS),
    );
}

/** Готовит токены страницы меню: проекты, «без проекта» и «новый проект». */
export function issueProjectActions(
  db: D1Database,
  input: ProjectActionIssueInput,
): IssuedProjectActions {
  const statements: D1PreparedStatement[] = [];
  const assignTokens: string[] = [];

  for (const projectId of input.projectIds) {
    const token = randomToken(16);
    statements.push(
      insertStatement(db, {
        token,
        userId: input.userId,
        taskId: input.taskId,
        action: 'assign',
        projectId,
        version: input.version,
        nowSeconds: input.nowSeconds,
      }),
    );
    assignTokens.push(token);
  }

  const clearToken = randomToken(16);
  statements.push(
    insertStatement(db, {
      token: clearToken,
      userId: input.userId,
      taskId: input.taskId,
      action: 'clear',
      projectId: null,
      version: input.version,
      nowSeconds: input.nowSeconds,
    }),
  );

  const createToken = randomToken(16);
  statements.push(
    insertStatement(db, {
      token: createToken,
      userId: input.userId,
      taskId: input.taskId,
      action: 'create',
      projectId: null,
      version: input.version,
      nowSeconds: input.nowSeconds,
    }),
  );

  return { assignTokens, clearToken, createToken, statements };
}

interface ProjectActionRow {
  action: string | null;
  taskId: string | null;
  projectId: string | null;
  version: number | null;
  expiresAt: string | null;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Читает контекст кнопки по токену и владельцу. Истёкшая, чужая или
 * повреждённая запись не даёт действия.
 */
export async function readProjectAction(
  db: D1Database,
  token: string,
  userId: string,
  nowSeconds: number,
): Promise<ProjectAction | undefined> {
  const row = await db
    .prepare(
      `SELECT action, task_id AS taskId, project_id AS projectId, version,
              expires_at AS expiresAt
       FROM bot_project_actions WHERE token = ? AND user_id = ? LIMIT 1`,
    )
    .bind(token, userId)
    .first<ProjectActionRow>();
  if (!row) return undefined;
  if (typeof row.expiresAt !== 'string' || !ISO_RE.test(row.expiresAt)) return undefined;
  if (row.expiresAt <= isoFromSeconds(nowSeconds)) return undefined;
  if (typeof row.action !== 'string' || !ACTIONS.includes(row.action as ProjectActionKind)) {
    return undefined;
  }
  if (typeof row.taskId !== 'string' || row.taskId.length === 0) return undefined;
  if (row.version === null || !Number.isSafeInteger(row.version) || row.version < 1) return undefined;
  if (row.action === 'assign' && (typeof row.projectId !== 'string' || row.projectId.length === 0)) {
    return undefined;
  }
  return {
    action: row.action as ProjectActionKind,
    taskId: row.taskId,
    projectId: row.action === 'assign' ? row.projectId : null,
    version: row.version,
  };
}

/** Использованная или устаревшая кнопка удаляется в том же batch, что мутация. */
export function projectActionDeleteStatement(
  db: D1Database,
  token: string,
  condition?: { readonly sql: string; readonly params: readonly unknown[] },
): D1PreparedStatement {
  const gate = condition ? ` AND (${condition.sql})` : '';
  return db
    .prepare(`DELETE FROM bot_project_actions WHERE token = ?${gate}`)
    .bind(token, ...(condition?.params ?? []));
}
