import type { Hono } from 'hono';
import type { Env } from '../env';
import type { AppVariables } from '../types';
import type { AppDependencies } from '../deps';
import { parseCreateTaskInput, parseUpdateTaskInput, validateVersion } from '../../shared/validation';
import { type AppContext, jsonError } from '../http/errors';
import { readJsonBody } from '../http/request';
import { createRequireAuth } from '../middleware/auth';
import {
  createTask,
  deleteTask,
  getTask,
  listTasks,
  parseTaskListQuery,
  updateTask,
} from '../services/tasks';

/**
 * Endpoints /api/v1/tasks (API.md §2): list/create и GET/PATCH/DELETE по id.
 * CSRF/Origin/JSON и no-store применяются на уровне приложения.
 */

function jsonDomainError(
  c: AppContext,
  status: 400 | 401 | 404 | 409,
  code: 'VERSION_CONFLICT' | 'NOT_FOUND' | 'VALIDATION_ERROR' | 'INVALID_REQUEST',
  message: string,
): Response {
  return c.json({ error: { code, message } }, status);
}

type BodyResult = { ok: true; value: unknown } | { ok: false; response: Response };

async function readObjectBody(c: AppContext): Promise<BodyResult> {
  const body = await readJsonBody(c.req.raw);
  if (!body.ok) {
    if (body.reason === 'too_large') {
      return { ok: false, response: jsonError(c, 413, 'PAYLOAD_TOO_LARGE', 'Тело запроса слишком большое') };
    }
    return { ok: false, response: jsonError(c, 400, 'VALIDATION_ERROR', 'Ожидается JSON-объект') };
  }
  if (typeof body.value !== 'object' || body.value === null || Array.isArray(body.value)) {
    return { ok: false, response: jsonError(c, 400, 'VALIDATION_ERROR', 'Ожидается JSON-объект') };
  }
  return { ok: true, value: body.value };
}

function parseIfMatch(c: AppContext): number | Response {
  const header = c.req.header('If-Match');
  const match = typeof header === 'string' ? /^"([0-9]+)"$/.exec(header.trim()) : null;
  if (!match) {
    return jsonDomainError(c, 400, 'INVALID_REQUEST', 'If-Match должен содержать актуальную версию');
  }
  const version = Number(match[1]);
  const validated = validateVersion(version);
  if (!validated.ok) {
    return jsonDomainError(c, 400, 'INVALID_REQUEST', 'If-Match должен содержать актуальную версию');
  }
  return validated.value;
}

export function registerTaskRoutes(
  app: Hono<{ Bindings: Env; Variables: AppVariables }>,
  deps: AppDependencies,
): void {
  const requireAuth = createRequireAuth(deps.nowSeconds);

  // GET /api/v1/tasks — доска/история с поиском, счётчиками и курсором.
  app.get('/api/v1/tasks', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const parsed = parseTaskListQuery(
      new URL(c.req.url).searchParams,
      auth.userId,
      deps.nowSeconds(),
    );
    if (!parsed.ok) {
      return jsonDomainError(c, 400, 'INVALID_REQUEST', 'Недопустимые параметры выборки');
    }

    const result = await listTasks(c.env.DB, auth.userId, parsed);
    if (!result.ok) {
      if (result.reason === 'project_not_found') {
        return jsonError(c, 404, 'NOT_FOUND', 'Проект не найден');
      }
      return jsonDomainError(c, 400, 'INVALID_REQUEST', 'Недопустимые параметры выборки');
    }
    return c.json(result.snapshot, 200);
  });

  // POST /api/v1/tasks — создание, 201 + Location.
  app.post('/api/v1/tasks', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const body = await readObjectBody(c);
    if (!body.ok) return body.response;

    const input = parseCreateTaskInput(body.value);
    if (!input.ok) {
      return jsonDomainError(c, 400, 'VALIDATION_ERROR', 'Некорректные поля');
    }

    const result = await createTask(c.env.DB, auth.userId, input.value, deps.nowSeconds());
    if (!result.ok) {
      return jsonError(c, 404, 'NOT_FOUND', 'Проект не найден');
    }
    c.header('Location', `/api/v1/tasks/${result.task.id}`);
    return c.json(result.task, 201);
  });

  // GET /api/v1/tasks/:id.
  app.get('/api/v1/tasks/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const task = await getTask(c.env.DB, auth.userId, c.req.param('id'));
    if (!task) return jsonError(c, 404, 'NOT_FOUND', 'Задача не найдена');
    return c.json(task, 200);
  });

  // PATCH /api/v1/tasks/:id — обновление с обязательной версией.
  app.patch('/api/v1/tasks/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const body = await readObjectBody(c);
    if (!body.ok) return body.response;

    const input = parseUpdateTaskInput(body.value);
    if (!input.ok) {
      return jsonDomainError(c, 400, 'VALIDATION_ERROR', 'Некорректные поля');
    }

    const result = await updateTask(
      c.env.DB,
      auth.userId,
      c.req.param('id'),
      input.value,
      deps.nowSeconds(),
    );
    if (!result.ok) {
      if (result.reason === 'not_found') return jsonError(c, 404, 'NOT_FOUND', 'Задача не найдена');
      if (result.reason === 'version_conflict') {
        return jsonDomainError(c, 409, 'VERSION_CONFLICT', 'Версия устарела, перечитайте задачу');
      }
      return jsonError(c, 404, 'NOT_FOUND', 'Проект не найден');
    }
    return c.json(result.task, 200);
  });

  // DELETE /api/v1/tasks/:id — If-Match с актуальной версией.
  app.delete('/api/v1/tasks/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const version = parseIfMatch(c);
    if (typeof version !== 'number') return version;

    const result = await deleteTask(c.env.DB, auth.userId, c.req.param('id'), version);
    if (!result.ok) {
      if (result.reason === 'not_found') return jsonError(c, 404, 'NOT_FOUND', 'Задача не найдена');
      return jsonDomainError(c, 409, 'VERSION_CONFLICT', 'Версия устарела, перечитайте задачу');
    }
    return c.body(null, 204);
  });
}
