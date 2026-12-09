import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/worker/env';
import type { AppVariables } from '../src/worker/types';
import { createRequireAuth } from '../src/worker/middleware/auth';
import { loadOwnedTask, requireTaskOwnership } from '../src/worker/middleware/ownership';
import { createHarness, type Harness } from './support/harness';

/**
 * AC-07 (контракт middleware, без CRUD): серверная аутентификация и проверка
 * владения для будущих task endpoints TSK-005.
 */

const USER_A_TASK = '11111111-1111-4111-8111-111111111111';
const USER_B_TASK = '22222222-2222-4222-8222-222222222222';

function createTaskRoute(harness: Harness) {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.get(
    '/api/v1/tasks/:id',
    createRequireAuth(() => harness.now),
    requireTaskOwnership,
    (c) => {
      const task = c.get('task');
      return c.json({ task: task ?? null }, 200);
    },
  );
  return (path: string, cookie?: string) =>
    app.request(
      `${harness.origin}${path}`,
      { headers: cookie ? { cookie } : {} },
      harness.env,
    );
}

async function setup(): Promise<{
  harness: Harness;
  userA: string;
  userB: string;
  cookieA: string | undefined;
  cookieB: string | undefined;
  request: ReturnType<typeof createTaskRoute>;
}> {
  const harness = createHarness();
  const loginA = await harness.login();
  const userA = harness.sql<{ id: string }>('SELECT id FROM users')[0]?.id ?? '';

  harness.provider.claimsOverrides = { sub: 'sub-user-b', id: 200600 };
  const loginB = await harness.login();
  const userB =
    harness.sql<{ id: string }>('SELECT id FROM users WHERE telegram_id = ?', '200600')[0]?.id ?? '';

  const insertTask = harness.database.sqlite.prepare(
    `INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', 'BACKLOG', 'NORMAL', 1, ?, ?)`,
  );
  insertTask.run(USER_A_TASK, userA, 1, 'Задача A', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  insertTask.run(USER_B_TASK, userB, 1, 'Задача B', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

  return {
    harness,
    userA,
    userB,
    cookieA: loginA.sessionCookie,
    cookieB: loginB.sessionCookie,
    request: createTaskRoute(harness),
  };
}

describe('middleware аутентификации и владения', () => {
  it('без сессии отвечает 401', async () => {
    const { harness, request } = await setup();
    try {
      const response = await request(`/api/v1/tasks/${USER_A_TASK}`);
      expect(response.status).toBe(401);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('UNAUTHENTICATED');
    } finally {
      harness.close();
    }
  });

  it('владелец получает свою задачу', async () => {
    const { harness, request, cookieA } = await setup();
    try {
      const response = await request(`/api/v1/tasks/${USER_A_TASK}`, cookieA);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { task: { id: string; userId: string } };
      expect(body.task.id).toBe(USER_A_TASK);
      expect(body.task.userId).toBeDefined();
    } finally {
      harness.close();
    }
  });

  it('чужая задача неотличима от несуществующей (404)', async () => {
    const { harness, request, cookieA, cookieB } = await setup();
    try {
      const foreign = await request(`/api/v1/tasks/${USER_B_TASK}`, cookieA);
      expect(foreign.status).toBe(404);
      const foreignBody = (await foreign.json()) as { error: { code: string } };
      expect(foreignBody.error.code).toBe('NOT_FOUND');
      expect(JSON.stringify(foreignBody)).not.toContain(USER_B_TASK);

      const missing = await request('/api/v1/tasks/33333333-3333-4333-8333-333333333333', cookieA);
      expect(missing.status).toBe(404);

      const ownerB = await request(`/api/v1/tasks/${USER_B_TASK}`, cookieB);
      expect(ownerB.status).toBe(200);
    } finally {
      harness.close();
    }
  });

  it('SQL-подобный id не обходит фильтр владельца', async () => {
    const { harness, request, cookieA } = await setup();
    try {
      const response = await request(
        `/api/v1/tasks/${encodeURIComponent("' OR 1=1 --")}`,
        cookieA,
      );
      expect(response.status).toBe(404);
      expect(harness.count('tasks')).toBe(2);
    } finally {
      harness.close();
    }
  });

  it('loadOwnedTask фильтрует по user_id', async () => {
    const { harness, userA } = await setup();
    try {
      await expect(loadOwnedTask(harness.env.DB, userA, USER_A_TASK)).resolves.toMatchObject({
        id: USER_A_TASK,
        userId: userA,
        version: 1,
      });
      await expect(loadOwnedTask(harness.env.DB, userA, USER_B_TASK)).resolves.toBeUndefined();
      await expect(loadOwnedTask(harness.env.DB, userA, 'x'.repeat(65))).resolves.toBeUndefined();
    } finally {
      harness.close();
    }
  });
});
