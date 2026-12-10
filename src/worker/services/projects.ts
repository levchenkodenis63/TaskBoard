import type { CreateProjectInput, Project, UpdateProjectInput } from '../../shared/dto';
import { DEFAULT_PROJECT_COLORS } from '../../shared/projects';

/**
 * CRUD личных проектов (API.md §2). Уникальность имени обеспечивает
 * UNIQUE(user_id, name_key); DELETE атомарно снимает связи и повышает версии
 * затронутых задач, затем удаляет проект с предикатом owner/version.
 */

export type CreateProjectResult =
  | { ok: true; project: Project }
  | { ok: false; reason: 'name_conflict' };

export type UpdateProjectResult =
  | { ok: true; project: Project }
  | { ok: false; reason: 'not_found' | 'version_conflict' | 'name_conflict' };

export type DeleteProjectResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'version_conflict' };

function iso(nowSeconds: number): string {
  return new Date(nowSeconds * 1000).toISOString();
}

function isUniqueConstraint(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes('UNIQUE constraint failed') &&
    error.message.includes('name_key')
  );
}

function projectRowToDto(row: {
  id: string;
  name: string;
  color: string;
  version: number;
}): Project {
  return { id: row.id, name: row.name, color: row.color, version: row.version };
}

export async function listProjects(db: D1Database, userId: string): Promise<Project[]> {
  const result = await db
    .prepare('SELECT id, name, color, version FROM projects WHERE user_id = ? ORDER BY name COLLATE NOCASE, id')
    .bind(userId)
    .all<{ id: string; name: string; color: string; version: number }>();
  return (result.results ?? []).map(projectRowToDto);
}

export async function getProject(
  db: D1Database,
  userId: string,
  projectId: string,
): Promise<Project | undefined> {
  const row = await db
    .prepare('SELECT id, name, color, version FROM projects WHERE id = ? AND user_id = ? LIMIT 1')
    .bind(projectId, userId)
    .first<{ id: string; name: string; color: string; version: number }>();
  return row ? projectRowToDto(row) : undefined;
}

/**
 * Условие версии задачи для атомарного «создать проект и назначить его текущей
 * задаче» (TSK-008): вставка проекта выполняется только пока задача владельца
 * находится в ожидаемой версии, поэтому при stale-версии не остаётся ни
 * проекта, ни частичного назначения.
 */
export interface ProjectCreationGuard {
  readonly taskId: string;
  readonly version: number;
}

/**
 * Подготавливает создание проекта для составного `D1.batch()` (TSK-008).
 * Цвет по умолчанию подбирается чтением до транзакции, сама вставка остаётся
 * одной записью, поэтому её можно связать с назначением текущей задаче.
 */
export async function createProjectStatements(
  db: D1Database,
  userId: string,
  input: CreateProjectInput,
  nowSeconds: number,
  guard?: ProjectCreationGuard,
  condition?: { readonly sql: string; readonly params: readonly unknown[] },
): Promise<{ statements: D1PreparedStatement[]; project: Project }> {
  const nowIso = iso(nowSeconds);
  const id = crypto.randomUUID();

  let color = input.color;
  if (!color) {
    const countRow = await db
      .prepare('SELECT COUNT(*) AS count FROM projects WHERE user_id = ?')
      .bind(userId)
      .first<{ count: number }>();
    const count = countRow?.count ?? 0;
    color = DEFAULT_PROJECT_COLORS[count % DEFAULT_PROJECT_COLORS.length] ?? DEFAULT_PROJECT_COLORS[0];
  }

  // Вставка остаётся одной записью: условие версии задачи и условие вызывающей
  // стороны (квота записи) проверяются в той же транзакции.
  const whereParts: string[] = [];
  const whereParams: unknown[] = [];
  if (guard) {
    whereParts.push('EXISTS (SELECT 1 FROM tasks WHERE id = ? AND user_id = ? AND version = ?)');
    whereParams.push(guard.taskId, userId, guard.version);
  }
  if (condition) {
    whereParts.push(`(${condition.sql})`);
    whereParams.push(...condition.params);
  }

  const statement = db
    .prepare(
      `INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, 1, ?, ?
       ${whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''}`,
    )
    .bind(id, userId, input.name, input.nameKey, color, nowIso, nowIso, ...whereParams);

  return {
    statements: [statement],
    project: { id, name: input.name, color, version: 1 },
  };
}

/** Причина отказа по ошибке batch: конфликт имени проекта не считается прочим сбоем. */
export function isProjectNameConflict(error: unknown): boolean {
  return isUniqueConstraint(error);
}

export async function createProject(
  db: D1Database,
  userId: string,
  input: CreateProjectInput,
  nowSeconds: number,
): Promise<CreateProjectResult> {
  const prepared = await createProjectStatements(db, userId, input, nowSeconds);

  try {
    await db.batch(prepared.statements);
  } catch (error) {
    if (isUniqueConstraint(error)) return { ok: false, reason: 'name_conflict' };
    throw error;
  }

  return { ok: true, project: prepared.project };
}

export async function updateProject(
  db: D1Database,
  userId: string,
  projectId: string,
  input: UpdateProjectInput,
  nowSeconds: number,
): Promise<UpdateProjectResult> {
  const nowIso = iso(nowSeconds);
  const sets: string[] = [];
  const params: unknown[] = [];

  if (input.name !== undefined && input.nameKey !== undefined) {
    sets.push('name = ?');
    params.push(input.name);
    sets.push('name_key = ?');
    params.push(input.nameKey);
  }
  if (input.color !== undefined) {
    sets.push('color = ?');
    params.push(input.color);
  }
  sets.push('version = version + 1');
  sets.push('updated_at = ?');
  params.push(nowIso);
  params.push(projectId, userId, input.version);

  try {
    const result = await db
      .prepare(
        `UPDATE projects SET ${sets.join(', ')} WHERE id = ? AND user_id = ? AND version = ?
         RETURNING id, name, color, version`,
      )
      .bind(...params)
      .all<{ id: string; name: string; color: string; version: number }>();

    const rows = result.results ?? [];
    if (rows.length === 0) {
      const existing = await db
        .prepare('SELECT version FROM projects WHERE id = ? AND user_id = ? LIMIT 1')
        .bind(projectId, userId)
        .first<{ version: number }>();
      if (!existing) return { ok: false, reason: 'not_found' };
      return { ok: false, reason: 'version_conflict' };
    }
    const row = rows[0];
    if (!row) return { ok: false, reason: 'not_found' };
    return { ok: true, project: projectRowToDto(row) };
  } catch (error) {
    if (isUniqueConstraint(error)) return { ok: false, reason: 'name_conflict' };
    throw error;
  }
}

export async function deleteProject(
  db: D1Database,
  userId: string,
  projectId: string,
  version: number,
  nowSeconds: number,
): Promise<DeleteProjectResult> {
  const nowIso = iso(nowSeconds);

  const results = await db.batch([
    db
      .prepare(
        `UPDATE tasks
         SET project_id = NULL, version = version + 1, updated_at = ?
         WHERE project_id = ? AND user_id = ?
           AND EXISTS (SELECT 1 FROM projects WHERE id = ? AND user_id = ? AND version = ?)`,
      )
      .bind(nowIso, projectId, userId, projectId, userId, version),
    db
      .prepare('DELETE FROM projects WHERE id = ? AND user_id = ? AND version = ?')
      .bind(projectId, userId, version),
  ]);

  if ((results[1]?.meta?.changes ?? 0) === 0) {
    const existing = await db
      .prepare('SELECT version FROM projects WHERE id = ? AND user_id = ? LIMIT 1')
      .bind(projectId, userId)
      .first<{ version: number }>();
    if (!existing) return { ok: false, reason: 'not_found' };
    return { ok: false, reason: 'version_conflict' };
  }
  return { ok: true };
}
