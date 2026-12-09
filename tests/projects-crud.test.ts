import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_COLORS } from '../src/shared/projects';
import { deleteProject } from '../src/worker/services/projects';
import { createFailingDatabase } from './support/d1';
import { createHarness, type Harness } from './support/harness';

/**
 * HTTP-граница CRUD проектов и связей задач (AC-05P, AC-07P, AC-08P).
 * Уникальность имён, цвет, версии, атомарное удаление и изоляция владельцев.
 */

const ORIGIN = 'https://taskboard.example';

function jsonHeaders(cookie: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  return { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}), ...extra };
}

async function createUser(harness: Harness): Promise<{ userId: string; cookie: string | undefined }> {
  const login = await harness.login();
  const user = harness.sql<{ id: string }>('SELECT id FROM users ORDER BY created_at DESC LIMIT 1')[0];
  if (!user) throw new Error('user not created');
  return { userId: user.id, cookie: login.sessionCookie };
}

async function createProject(
  harness: Harness,
  cookie: string | undefined,
  body: Record<string, unknown>,
): Promise<Response> {
  return harness.request('/api/v1/projects', {
    method: 'POST',
    headers: jsonHeaders(cookie),
    body: JSON.stringify(body),
  });
}

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

afterEach(() => {
  harness.close();
});

describe('POST /api/v1/projects', () => {
  it('создаёт проект с цветом по умолчанию и Location', async () => {
    const { cookie } = await createUser(harness);
    const response = await createProject(harness, cookie, { name: '  Рабочий   проект  ' });
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toMatch(/^\/api\/v1\/projects\/[0-9a-f-]{36}$/);
    const project = (await response.json()) as Record<string, unknown>;
    expect(project).toMatchObject({
      name: 'Рабочий проект',
      color: DEFAULT_PROJECT_COLORS[0],
      version: 1,
    });
  });

  it('принимает явный цвет и чередует палитру', async () => {
    const { cookie } = await createUser(harness);
    const first = await createProject(harness, cookie, { name: 'Первый', color: '#aabbcc' });
    expect(first.status).toBe(201);
    const firstProject = (await first.json()) as { color: string };
    expect(firstProject.color).toBe('#aabbcc');

    const second = await createProject(harness, cookie, { name: 'Второй' });
    const secondProject = (await second.json()) as { color: string };
    expect(secondProject.color).toBe(DEFAULT_PROJECT_COLORS[1]);
  });

  it('отклоняет невалидные name/color и unknown поля', async () => {
    const { cookie } = await createUser(harness);
    for (const body of [
      { name: '   ' },
      { name: 'a'.repeat(81) },
      { name: 42 },
      { name: 'x', color: 'red' },
      { name: 'x', color: '#12345' },
      { name: 'x', version: 1 },
    ]) {
      const response = await createProject(harness, cookie, body);
      expect(response.status).toBe(400);
    }
  });

  it('канонически эквивалентные имена у одного владельца — 409', async () => {
    const { cookie } = await createUser(harness);
    const first = await createProject(harness, cookie, { name: 'Straße' });
    expect(first.status).toBe(201);

    for (const duplicate of ['STRASSE', 'strasse', '  straße  ']) {
      const response = await createProject(harness, cookie, { name: duplicate });
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('PROJECT_NAME_CONFLICT');
    }

    const composed = await createProject(harness, cookie, { name: 'Ёлка' });
    expect(composed.status).toBe(201);
    const decomposed = await createProject(harness, cookie, { name: 'Е\u0308лка' });
    expect(decomposed.status).toBe(409);
  });

  it('полный Unicode folding: греческая сигма и многосимвольный İ', async () => {
    const { cookie } = await createUser(harness);

    const sigma = await createProject(harness, cookie, { name: 'ΟΣ' });
    expect(sigma.status).toBe(201);
    for (const duplicate of ['οσ', 'οΣ', 'Οσ']) {
      const response = await createProject(harness, cookie, { name: duplicate });
      expect(response.status).toBe(409);
    }

    const dotted = await createProject(harness, cookie, { name: 'İ' });
    expect(dotted.status).toBe(201);
    const decomposed = await createProject(harness, cookie, { name: 'i\u0307' });
    expect(decomposed.status).toBe(409);
  });

  it('одинаковые имена допустимы у разных владельцев', async () => {
    const userA = await createUser(harness);
    harness.provider.claimsOverrides = { sub: 'sub-user-b', id: 200600 };
    const userB = await createUser(harness);

    const a = await createProject(harness, userA.cookie, { name: 'Общий проект' });
    const b = await createProject(harness, userB.cookie, { name: 'общий проект' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
  });
});

describe('GET /api/v1/projects', () => {
  it('возвращает только свои проекты', async () => {
    const userA = await createUser(harness);
    await createProject(harness, userA.cookie, { name: 'Проект A' });

    harness.provider.claimsOverrides = { sub: 'sub-user-b', id: 200600 };
    const userB = await createUser(harness);
    await createProject(harness, userB.cookie, { name: 'Проект B' });

    const response = await harness.request('/api/v1/projects', {
      headers: userA.cookie ? { cookie: userA.cookie } : {},
    });
    const body = (await response.json()) as { projects: Array<{ name: string }> };
    expect(response.status).toBe(200);
    expect(body.projects.map((project) => project.name)).toEqual(['Проект A']);
  });

  it('чужой и отсутствующий проект — 404', async () => {
    const userA = await createUser(harness);
    const created = await createProject(harness, userA.cookie, { name: 'Проект A' });
    const projectA = (await created.json()) as { id: string };

    harness.provider.claimsOverrides = { sub: 'sub-user-b', id: 200600 };
    const userB = await createUser(harness);

    const foreign = await harness.request(`/api/v1/projects/${projectA.id}`, {
      headers: userB.cookie ? { cookie: userB.cookie } : {},
    });
    expect(foreign.status).toBe(404);

    const missing = await harness.request('/api/v1/projects/55555555-5555-4555-8555-555555555555', {
      headers: userA.cookie ? { cookie: userA.cookie } : {},
    });
    expect(missing.status).toBe(404);
  });
});

describe('PATCH /api/v1/projects/:id', () => {
  it('переименовывает/перекрашивает и проверяет версию', async () => {
    const { cookie } = await createUser(harness);
    const created = await createProject(harness, cookie, { name: 'Старое имя' });
    const project = (await created.json()) as { id: string; version: number };

    const missingVersion = await harness.request(`/api/v1/projects/${project.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ name: 'Новое имя' }),
    });
    expect(missingVersion.status).toBe(400);

    const stale = await harness.request(`/api/v1/projects/${project.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: 99, name: 'Новое имя' }),
    });
    expect(stale.status).toBe(409);

    const ok = await harness.request(`/api/v1/projects/${project.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: project.version, name: 'Новое имя', color: '#102030' }),
    });
    expect(ok.status).toBe(200);
    const updated = (await ok.json()) as Record<string, unknown>;
    expect(updated).toMatchObject({ name: 'Новое имя', color: '#102030', version: 2 });
  });

  it('rename на эквивалентное имя — 409', async () => {
    const { cookie } = await createUser(harness);
    await createProject(harness, cookie, { name: 'Занято' });
    const second = await createProject(harness, cookie, { name: 'Свободно' });
    const project = (await second.json()) as { id: string; version: number };

    const response = await harness.request(`/api/v1/projects/${project.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: project.version, name: 'занято' }),
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('PROJECT_NAME_CONFLICT');
  });
});

describe('связь задачи с проектом', () => {
  it('назначает/снимает проект и отклоняет чужой проект', async () => {
    const { cookie } = await createUser(harness);
    const project = (await (await createProject(harness, cookie, { name: 'Проект' })).json()) as {
      id: string;
    };

    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Задача', projectId: project.id }),
    });
    expect(created.status).toBe(201);
    const task = (await created.json()) as { id: string; projectId: string; version: number };
    expect(task.projectId).toBe(project.id);

    const cleared = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: task.version, projectId: null }),
    });
    expect(cleared.status).toBe(200);
    const clearedTask = (await cleared.json()) as { projectId: string | null; version: number };
    expect(clearedTask.projectId).toBeNull();

    const foreign = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        version: clearedTask.version,
        projectId: '66666666-6666-4666-8666-666666666666',
      }),
    });
    expect(foreign.status).toBe(404);
  });
});

describe('DELETE /api/v1/projects/:id', () => {
  it('атомарно снимает связи, повышает версии задач и сохраняет остальные поля', async () => {
    const { cookie } = await createUser(harness);
    const project = (await (await createProject(harness, cookie, { name: 'Проект' })).json()) as {
      id: string;
      version: number;
    };

    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Связанная', projectId: project.id }),
    });
    const task = (await created.json()) as { id: string; version: number };
    const before = harness.sql<{
      summary: string;
      status: string;
      priority: string;
      completed_at: string | null;
      version: number;
      updated_at: string;
    }>('SELECT summary, status, priority, completed_at, version, updated_at FROM tasks WHERE id = ?', task.id)[0];

    harness.now += 60;
    const response = await harness.request(`/api/v1/projects/${project.id}`, {
      method: 'DELETE',
      headers: jsonHeaders(cookie, { 'If-Match': `"${project.version}"` }),
    });
    expect(response.status).toBe(204);

    const after = harness.sql<{
      project_id: string | null;
      summary: string;
      status: string;
      priority: string;
      completed_at: string | null;
      version: number;
      updated_at: string;
    }>('SELECT project_id, summary, status, priority, completed_at, version, updated_at FROM tasks WHERE id = ?', task.id)[0];
    expect(after?.project_id).toBeNull();
    expect(after?.summary).toBe(before?.summary);
    expect(after?.status).toBe(before?.status);
    expect(after?.priority).toBe(before?.priority);
    expect(after?.completed_at).toBe(before?.completed_at);
    expect(after?.version).toBe((before?.version ?? 0) + 1);
    expect(after?.updated_at).toBe(new Date(harness.now * 1000).toISOString());
    expect(harness.count('projects')).toBe(0);
  });

  it('stale DELETE не меняет ни проект, ни задачи', async () => {
    const { cookie } = await createUser(harness);
    const project = (await (await createProject(harness, cookie, { name: 'Проект' })).json()) as {
      id: string;
    };
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Задача', projectId: project.id }),
    });
    const task = (await created.json()) as { id: string; version: number };

    const stale = await harness.request(`/api/v1/projects/${project.id}`, {
      method: 'DELETE',
      headers: jsonHeaders(cookie, { 'If-Match': '"99"' }),
    });
    expect(stale.status).toBe(409);

    const taskRow = harness.sql<{ project_id: string | null; version: number }>(
      'SELECT project_id, version FROM tasks WHERE id = ?',
      task.id,
    )[0];
    expect(taskRow).toEqual({ project_id: project.id, version: task.version });
    expect(harness.count('projects')).toBe(1);
  });

  it('сбой в середине удаления откатывает проект, связи и версии', async () => {
    const { cookie, userId } = await createUser(harness);
    const project = (await (await createProject(harness, cookie, { name: 'Проект' })).json()) as {
      id: string;
      version: number;
    };
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Задача', projectId: project.id }),
    });
    const task = (await created.json()) as { id: string; version: number };

    const failing = createFailingDatabase(harness.database.db, 'DELETE FROM projects');
    await expect(
      deleteProject(failing, userId, project.id, project.version, harness.now),
    ).rejects.toThrow();

    const taskRow = harness.sql<{ project_id: string | null; version: number }>(
      'SELECT project_id, version FROM tasks WHERE id = ?',
      task.id,
    )[0];
    expect(taskRow).toEqual({ project_id: project.id, version: task.version });
    expect(harness.count('projects')).toBe(1);
  });
});
