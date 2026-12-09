import type { OwnedTask } from '../types';
import { type AppMiddleware, jsonError } from '../http/errors';

/**
 * Контракт серверной проверки владения для будущих task endpoints (TSK-005).
 * Чужая и несуществующая задача неразличимы: обе дают 404 (API.md §1).
 */

export async function loadOwnedTask(
  db: D1Database,
  userId: string,
  taskId: string,
): Promise<OwnedTask | undefined> {
  if (typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 64) {
    return undefined;
  }
  const row = await db
    .prepare(
      `SELECT id, user_id AS userId, task_no AS taskNo, version
       FROM tasks WHERE id = ? AND user_id = ? LIMIT 1`,
    )
    .bind(taskId, userId)
    .first<OwnedTask>();
  return row ?? undefined;
}

/**
 * Middleware читает `:id` задачи из пути, требует аутентификацию и загружает
 * задачу только вместе с текущим user_id. CRUD — вне TSK-004.
 */
export const requireTaskOwnership: AppMiddleware = async (c, next) => {
  const auth = c.get('auth');
  if (!auth) {
    return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');
  }
  const taskId = c.req.param('id');
  if (!taskId) {
    return jsonError(c, 404, 'NOT_FOUND', 'Задача не найдена');
  }
  const task = await loadOwnedTask(c.env.DB, auth.userId, taskId);
  if (!task) {
    return jsonError(c, 404, 'NOT_FOUND', 'Задача не найдена');
  }
  c.set('task', task);
  await next();
  return undefined;
};
