import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './support/harness';

/**
 * HTTP-граница CRUD задач (AC-05, AC-06D, AC-07, частично AC-08).
 * Сессии, CSRF/Origin/JSON, defaults, версии, completed_at и изоляция владельцев.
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

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

afterEach(() => {
  harness.close();
});

describe('POST /api/v1/tasks', () => {
  it('создаёт задачу только с summary, defaults и Location', async () => {
    const { cookie } = await createUser(harness);
    const response = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Позвонить клиенту' }),
    });

    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toMatch(/^\/api\/v1\/tasks\/[0-9a-f-]{36}$/);
    const task = (await response.json()) as Record<string, unknown>;
    expect(task).toMatchObject({
      key: 'TSK-001',
      summary: 'Позвонить клиенту',
      description: '',
      status: 'BACKLOG',
      priority: 'NORMAL',
      projectId: null,
      completedAt: null,
      version: 1,
    });
    expect(task.createdAt).toBe(task.updatedAt);
  });

  it('принимает полный вход и не принимает unknown/клиентские поля', async () => {
    const { cookie } = await createUser(harness);
    const full = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        summary: 'Релиз',
        description: 'Описание',
        status: 'IN_PROGRESS',
        priority: 'BLOCKER',
      }),
    });
    expect(full.status).toBe(201);
    const task = (await full.json()) as Record<string, unknown>;
    expect(task).toMatchObject({ status: 'IN_PROGRESS', priority: 'BLOCKER' });

    for (const body of [
      { summary: 'x', id: 'client-id' },
      { summary: 'x', key: 'TSK-999' },
      { summary: 'x', version: 2 },
      { summary: 'x', completedAt: '2026-01-01T00:00:00Z' },
    ]) {
      const response = await harness.request('/api/v1/tasks', {
        method: 'POST',
        headers: jsonHeaders(cookie),
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('отклоняет невалидный summary/description/enum/projectId', async () => {
    const { cookie } = await createUser(harness);
    const cases = [
      { summary: '   ' },
      { summary: 'a'.repeat(201) },
      { summary: 'x', description: 1 },
      { summary: 'x', status: 'IN_REVIEW' },
      { summary: 'x', priority: 'HIGH' },
      { summary: 'x', projectId: 'not-a-uuid' },
    ];
    for (const body of cases) {
      const response = await harness.request('/api/v1/tasks', {
        method: 'POST',
        headers: jsonHeaders(cookie),
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
  });

  it('чужой/отсутствующий projectId — 404 без записи и без расхода номера', async () => {
    const { cookie, userId } = await createUser(harness);
    const missingProject = '33333333-3333-4333-8333-333333333333';
    const response = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Задача с чужим проектом', projectId: missingProject }),
    });
    expect(response.status).toBe(404);
    expect(harness.count('tasks')).toBe(0);
    const user = harness.sql<{ next_task_no: number }>('SELECT next_task_no FROM users WHERE id = ?', userId)[0];
    expect(user?.next_task_no).toBe(1);
  });

  it('требует сессию', async () => {
    const response = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ summary: 'Без сессии' }),
    });
    expect(response.status).toBe(401);
  });

  it('отклоняет чужой Origin и неверный content-type', async () => {
    const { cookie } = await createUser(harness);
    const foreign = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ summary: 'CSRF' }),
    });
    expect(foreign.status).toBe(403);

    const wrongType = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ summary: 'CSRF' }),
    });
    expect(wrongType.status).toBe(400);
  });
});

describe('GET /api/v1/tasks/:id', () => {
  it('владелец читает свою задачу, чужой id неотличим от отсутствующего', async () => {
    const userA = await createUser(harness);
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(userA.cookie),
      body: JSON.stringify({ summary: 'Задача A' }),
    });
    const taskA = (await created.json()) as { id: string };

    harness.provider.claimsOverrides = { sub: 'sub-user-b', id: 200600 };
    const userB = await createUser(harness);

    const own = await harness.request(`/api/v1/tasks/${taskA.id}`, { headers: userA.cookie ? { cookie: userA.cookie } : {} });
    expect(own.status).toBe(200);

    const foreign = await harness.request(`/api/v1/tasks/${taskA.id}`, { headers: userB.cookie ? { cookie: userB.cookie } : {} });
    expect(foreign.status).toBe(404);

    const missing = await harness.request('/api/v1/tasks/44444444-4444-4444-8444-444444444444', {
      headers: userA.cookie ? { cookie: userA.cookie } : {},
    });
    expect(missing.status).toBe(404);
  });
});

describe('PATCH /api/v1/tasks/:id', () => {
  async function createAndPatch(
    cookie: string | undefined,
    initial: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Promise<Response> {
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify(initial),
    });
    const task = (await created.json()) as { id: string };
    return harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify(patch),
    });
  }

  it('обновляет поля и инкрементирует version только при успехе', async () => {
    const { cookie } = await createUser(harness);
    const response = await createAndPatch(
      cookie,
      { summary: 'Черновик' },
      { version: 1, summary: 'Готово', description: 'Текст', priority: 'CRITICAL' },
    );
    expect(response.status).toBe(200);
    const task = (await response.json()) as Record<string, unknown>;
    expect(task).toMatchObject({
      summary: 'Готово',
      description: 'Текст',
      priority: 'CRITICAL',
      status: 'BACKLOG',
      version: 2,
    });
  });

  it('свободные переходы между статусами, приоритет не меняется', async () => {
    const { cookie } = await createUser(harness);
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Переход', priority: 'MAJOR' }),
    });
    const task = (await created.json()) as { id: string; version: number };

    const transitions: Array<[string, number]> = [
      ['IN_PROGRESS', 1],
      ['DONE', 2],
      ['IN_PROGRESS', 3],
      ['BACKLOG', 4],
      ['DONE', 5],
      ['BACKLOG', 6],
    ];
    for (const [status, version] of transitions) {
      const response = await harness.request(`/api/v1/tasks/${task.id}`, {
        method: 'PATCH',
        headers: jsonHeaders(cookie),
        body: JSON.stringify({ version, status }),
      });
      expect(response.status).toBe(200);
      const updated = (await response.json()) as Record<string, unknown>;
      expect(updated.status).toBe(status);
      expect(updated.priority).toBe('MAJOR');
      expect(updated.version).toBe(version + 1);
    }
  });

  it('согласует completed_at со status при управляемых часах', async () => {
    const { cookie } = await createUser(harness);
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Даты', status: 'DONE' }),
    });
    const task = (await created.json()) as { id: string; completedAt: string; version: number };
    expect(task.completedAt).toBe(new Date(harness.now * 1000).toISOString());

    harness.now += 60;
    const edited = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: task.version, summary: 'Правка в DONE' }),
    });
    const editedTask = (await edited.json()) as { completedAt: string; version: number };
    expect(editedTask.completedAt).toBe(task.completedAt);

    const reopened = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: editedTask.version, status: 'IN_PROGRESS' }),
    });
    const reopenedTask = (await reopened.json()) as { completedAt: string | null; version: number };
    expect(reopenedTask.completedAt).toBeNull();

    harness.now += 120;
    const redone = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: reopenedTask.version, status: 'DONE' }),
    });
    const redoneTask = (await redone.json()) as { completedAt: string; version: number };
    expect(redoneTask.completedAt).toBe(new Date(harness.now * 1000).toISOString());
  });

  it('client-supplied completedAt и version отклоняются; stale version — 409', async () => {
    const { cookie } = await createUser(harness);
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Версии' }),
    });
    const task = (await created.json()) as { id: string };

    const clientCompleted = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: 1, completedAt: '2026-01-01T00:00:00Z' }),
    });
    expect(clientCompleted.status).toBe(400);

    const missingVersion = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Без версии' }),
    });
    expect(missingVersion.status).toBe(400);

    const stale = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ version: 99, summary: 'Устарело' }),
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe('VERSION_CONFLICT');
  });

  it('чужая задача — 404, мутаций нет', async () => {
    const userA = await createUser(harness);
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(userA.cookie),
      body: JSON.stringify({ summary: 'A' }),
    });
    const taskA = (await created.json()) as { id: string; version: number };

    harness.provider.claimsOverrides = { sub: 'sub-user-b', id: 200600 };
    const userB = await createUser(harness);

    const response = await harness.request(`/api/v1/tasks/${taskA.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(userB.cookie),
      body: JSON.stringify({ version: taskA.version, summary: 'B' }),
    });
    expect(response.status).toBe(404);
    const untouched = harness.sql<{ summary: string }>('SELECT summary FROM tasks WHERE id = ?', taskA.id)[0];
    expect(untouched?.summary).toBe('A');
  });
});

describe('DELETE /api/v1/tasks/:id', () => {
  it('удаляет с актуальной версией, stale — 409, неверный If-Match — 400', async () => {
    const { cookie } = await createUser(harness);
    const created = await harness.request('/api/v1/tasks', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ summary: 'Удалить' }),
    });
    const task = (await created.json()) as { id: string; version: number };

    const missing = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'DELETE',
      headers: jsonHeaders(cookie),
    });
    expect(missing.status).toBe(400);

    const stale = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'DELETE',
      headers: jsonHeaders(cookie, { 'If-Match': '"99"' }),
    });
    expect(stale.status).toBe(409);

    const ok = await harness.request(`/api/v1/tasks/${task.id}`, {
      method: 'DELETE',
      headers: jsonHeaders(cookie, { 'If-Match': `"${task.version}"` }),
    });
    expect(ok.status).toBe(204);
    expect(harness.count('tasks')).toBe(0);
  });
});
