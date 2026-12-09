import type { Hono } from 'hono';
import type { Env } from '../env';
import type { AppVariables } from '../types';
import type { AppDependencies } from '../deps';
import { parseCreateProjectInput, parseUpdateProjectInput } from '../../shared/projects';
import { validateVersion } from '../../shared/validation';
import { type AppContext, jsonError } from '../http/errors';
import { readJsonBody } from '../http/request';
import { createRequireAuth } from '../middleware/auth';
import {
  createProject,
  deleteProject,
  getProject,
  listProjects,
  updateProject,
} from '../services/projects';

/**
 * Endpoints /api/v1/projects (API.md §2): list/create и GET/PATCH/DELETE по id.
 * Только свои проекты; чужие и отсутствующие неразличимы (404).
 */

function jsonDomainError(
  c: AppContext,
  status: 400 | 404 | 409,
  code: 'VERSION_CONFLICT' | 'PROJECT_NAME_CONFLICT' | 'NOT_FOUND' | 'VALIDATION_ERROR' | 'INVALID_REQUEST',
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

export function registerProjectRoutes(
  app: Hono<{ Bindings: Env; Variables: AppVariables }>,
  deps: AppDependencies,
): void {
  const requireAuth = createRequireAuth(deps.nowSeconds);

  // GET /api/v1/projects — только свои проекты.
  app.get('/api/v1/projects', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const projects = await listProjects(c.env.DB, auth.userId);
    return c.json({ projects }, 200);
  });

  // POST /api/v1/projects — создание, 201 + Location.
  app.post('/api/v1/projects', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const body = await readObjectBody(c);
    if (!body.ok) return body.response;

    const input = parseCreateProjectInput(body.value);
    if (!input.ok) {
      return jsonDomainError(c, 400, 'VALIDATION_ERROR', 'Некорректные поля');
    }

    const result = await createProject(c.env.DB, auth.userId, input.value, deps.nowSeconds());
    if (!result.ok) {
      return jsonDomainError(c, 409, 'PROJECT_NAME_CONFLICT', 'Проект с таким именем уже существует');
    }
    c.header('Location', `/api/v1/projects/${result.project.id}`);
    return c.json(result.project, 201);
  });

  // GET /api/v1/projects/:id.
  app.get('/api/v1/projects/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const project = await getProject(c.env.DB, auth.userId, c.req.param('id'));
    if (!project) return jsonError(c, 404, 'NOT_FOUND', 'Проект не найден');
    return c.json(project, 200);
  });

  // PATCH /api/v1/projects/:id — минимум одно изменение, version обязателен.
  app.patch('/api/v1/projects/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const body = await readObjectBody(c);
    if (!body.ok) return body.response;

    const input = parseUpdateProjectInput(body.value);
    if (!input.ok) {
      return jsonDomainError(c, 400, 'VALIDATION_ERROR', 'Некорректные поля');
    }

    const result = await updateProject(
      c.env.DB,
      auth.userId,
      c.req.param('id'),
      input.value,
      deps.nowSeconds(),
    );
    if (!result.ok) {
      if (result.reason === 'not_found') return jsonError(c, 404, 'NOT_FOUND', 'Проект не найден');
      if (result.reason === 'version_conflict') {
        return jsonDomainError(c, 409, 'VERSION_CONFLICT', 'Версия устарела, перечитайте проект');
      }
      return jsonDomainError(c, 409, 'PROJECT_NAME_CONFLICT', 'Проект с таким именем уже существует');
    }
    return c.json(result.project, 200);
  });

  // DELETE /api/v1/projects/:id — If-Match, задачи сохраняются без проекта.
  app.delete('/api/v1/projects/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (!auth) return jsonError(c, 401, 'UNAUTHENTICATED', 'Требуется вход');

    const version = parseIfMatch(c);
    if (typeof version !== 'number') return version;

    const result = await deleteProject(
      c.env.DB,
      auth.userId,
      c.req.param('id'),
      version,
      deps.nowSeconds(),
    );
    if (!result.ok) {
      if (result.reason === 'not_found') return jsonError(c, 404, 'NOT_FOUND', 'Проект не найден');
      return jsonDomainError(c, 409, 'VERSION_CONFLICT', 'Версия устарела, перечитайте проект');
    }
    return c.body(null, 204);
  });
}
