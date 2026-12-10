import { describe, expect, it } from 'vitest';
import { createApiClient, taskListQueryString } from '../../src/web/api/client';
import { ApiError } from '../../src/web/api/errors';
import { createFakeTransport, makeTask } from './support/transport';

function setup() {
  const transport = createFakeTransport();
  const client = createApiClient({ fetchImpl: transport.fetchImpl });
  return { transport, client };
}

describe('клиент API: сессия', () => {
  it('GET /me — относительный запрос без Content-Type', async () => {
    const { transport, client } = setup();
    const promise = client.getMe();
    const request = transport.take();
    expect(request.method).toBe('GET');
    expect(request.path).toBe('/api/v1/me');
    expect(request.headers['Content-Type']).toBeUndefined();
    request.respond(200, { user: { id: 'user-1' } });
    await expect(promise).resolves.toEqual({ user: { id: 'user-1' } });
  });

  it('POST logout — 204, JSON content type и cookie-сессия', async () => {
    const { transport, client } = setup();
    const promise = client.logout();
    const request = transport.take();
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/api/v1/auth/logout');
    expect(request.headers['Content-Type']).toBe('application/json');
    request.respond(204);
    await expect(promise).resolves.toBeUndefined();
  });

  it('401 превращается в ошибку unauthorized', async () => {
    const { transport, client } = setup();
    const promise = client.getMe();
    transport.take().respond(401, { error: { code: 'UNAUTHENTICATED', message: 'Требуется вход' } });
    await expect(promise).rejects.toMatchObject({ kind: 'unauthorized', status: 401 });
  });

  it('добавляет ожидаемого пользователя в запросы и убирает его при сбросе', async () => {
    const { transport, client } = setup();
    const anonymous = client.getMe();
    const meRequest = transport.take();
    expect(meRequest.headers).not.toHaveProperty('X-Taskboard-Expected-User');
    meRequest.respond(200, { user: { id: 'user-1' } });
    await anonymous;

    client.setExpectedUser('user-1');
    const list = client.listProjects();
    const request = transport.take();
    expect(request.headers['X-Taskboard-Expected-User']).toBe('user-1');
    // Cookie остаётся единственным источником полномочий: учётные данные same-origin.
    expect(request.headers.Authorization).toBeUndefined();
    request.respond(200, { projects: [] });
    await list;

    client.setExpectedUser(null);
    const afterReset = client.listProjects();
    const resetRequest = transport.take();
    expect(resetRequest.headers).not.toHaveProperty('X-Taskboard-Expected-User');
    resetRequest.respond(200, { projects: [] });
    await afterReset;
  });
});

describe('клиент API: параметры GET /tasks', () => {
  it('по умолчанию 7d/board без projectId, q и tz', () => {
    expect(taskListQueryString({})).toBe('period=7d&view=board');
  });

  it('передаёт три фильтра проекта, период, tz, limit и cursor', () => {
    const query = new URLSearchParams(
      taskListQueryString({
        projectId: 'none',
        period: 'today',
        view: 'board',
        q: '  Ёлка ',
        tz: 'Europe/Moscow',
        limit: 50,
        cursor: 'abc',
      }),
    );
    expect(query.get('projectId')).toBe('none');
    expect(query.get('period')).toBe('today');
    expect(query.get('view')).toBe('board');
    expect(query.get('q')).toBe('Ёлка');
    expect(query.get('tz')).toBe('Europe/Moscow');
    expect(query.get('limit')).toBe('50');
    expect(query.get('cursor')).toBe('abc');

    const project = new URLSearchParams(
      taskListQueryString({ projectId: '11111111-1111-4111-8111-111111111111' }),
    );
    expect(project.get('projectId')).toBe('11111111-1111-4111-8111-111111111111');

    const all = new URLSearchParams(taskListQueryString({ projectId: null }));
    expect(all.has('projectId')).toBe(false);
  });

  it('не отправляет пустой q и tz для нетекущего периода', () => {
    const query = new URLSearchParams(taskListQueryString({ q: '   ', period: '30d' }));
    expect(query.has('q')).toBe(false);
    expect(query.has('tz')).toBe(false);
  });
});

describe('клиент API: задачи', () => {
  it('POST create отправляет только wire-поля', async () => {
    const { transport, client } = setup();
    const task = makeTask();
    const promise = client.createTask({ summary: 'Позвонить клиенту' });
    const request = transport.take();
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/api/v1/tasks');
    expect(request.headers['Content-Type']).toBe('application/json');
    expect(request.body).toEqual({ summary: 'Позвонить клиенту' });
    request.respond(201, task);
    await expect(promise).resolves.toEqual(task);
  });

  it('PATCH передаёт version и изменённые поля', async () => {
    const { transport, client } = setup();
    const promise = client.updateTask('task-1', { version: 3, status: 'DONE' });
    const request = transport.take();
    expect(request.method).toBe('PATCH');
    expect(request.path).toBe('/api/v1/tasks/task-1');
    expect(request.body).toEqual({ version: 3, status: 'DONE' });
    request.respond(200, makeTask({ id: 'task-1', status: 'DONE', version: 4 }));
    await expect(promise).resolves.toMatchObject({ id: 'task-1', version: 4 });
  });

  it('снятие проекта передаёт projectId: null', async () => {
    const { transport, client } = setup();
    const promise = client.updateTask('task-1', { version: 2, projectId: null });
    const request = transport.take();
    expect(request.body).toEqual({ version: 2, projectId: null });
    request.respond(200, makeTask({ id: 'task-1', version: 3 }));
    await promise;
  });

  it('DELETE задачи — If-Match и 204 без JSON', async () => {
    const { transport, client } = setup();
    const promise = client.deleteTask('task-1', 4);
    const request = transport.take();
    expect(request.method).toBe('DELETE');
    expect(request.path).toBe('/api/v1/tasks/task-1');
    expect(request.headers['If-Match']).toBe('"4"');
    expect(request.headers['Content-Type']).toBe('application/json');
    request.respond(204);
    await expect(promise).resolves.toBeUndefined();
  });

  it('GET /tasks возвращает snapshot', async () => {
    const { transport, client } = setup();
    const task = makeTask();
    const promise = client.listTasks({ projectId: null, period: '7d' });
    const request = transport.take();
    expect(request.method).toBe('GET');
    expect(request.path.startsWith('/api/v1/tasks?')).toBe(true);
    const snapshot = {
      tasks: [task],
      counts: { BACKLOG: 1, IN_PROGRESS: 0, DONE: 0 },
      groupCounts: {
        BACKLOG: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, NORMAL: 1, LOW: 0 },
        IN_PROGRESS: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, NORMAL: 0, LOW: 0 },
        DONE: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, NORMAL: 0, LOW: 0 },
      },
      hiddenDone: 0,
      matched: 1,
      nextCursor: null,
    };
    request.respond(200, snapshot);
    await expect(promise).resolves.toEqual(snapshot);
  });
});

describe('клиент API: проекты', () => {
  it('GET /projects разворачивает {projects}', async () => {
    const { transport, client } = setup();
    const promise = client.listProjects();
    transport.take().respond(200, {
      projects: [{ id: 'p1', name: 'Работа', color: '#3b82f6', version: 1 }],
    });
    await expect(promise).resolves.toEqual([
      { id: 'p1', name: 'Работа', color: '#3b82f6', version: 1 },
    ]);
  });

  it('POST/PATCH/DELETE проекта используют If-Match и version', async () => {
    const { transport, client } = setup();
    const created = client.createProject({ name: 'Работа' });
    const createRequest = transport.take();
    expect(createRequest.body).toEqual({ name: 'Работа' });
    createRequest.respond(201, { id: 'p1', name: 'Работа', color: '#3b82f6', version: 1 });
    await expect(created).resolves.toMatchObject({ id: 'p1' });

    const updated = client.updateProject('p1', { version: 1, name: 'Дом', color: '#16a34a' });
    const updateRequest = transport.take();
    expect(updateRequest.method).toBe('PATCH');
    expect(updateRequest.body).toEqual({ version: 1, name: 'Дом', color: '#16a34a' });
    updateRequest.respond(200, { id: 'p1', name: 'Дом', color: '#16a34a', version: 2 });
    await expect(updated).resolves.toMatchObject({ version: 2 });

    const deleted = client.deleteProject('p1', 2);
    const deleteRequest = transport.take();
    expect(deleteRequest.headers['If-Match']).toBe('"2"');
    deleteRequest.respond(204);
    await expect(deleted).resolves.toBeUndefined();
  });
});

describe('клиент API: ошибки', () => {
  async function expectError(
    status: number,
    body: unknown,
    check: (error: ApiError) => void,
  ): Promise<void> {
    const { transport, client } = setup();
    const promise = client.listTasks({});
    transport.take().respond(status, body);
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ApiError);
    check(error as ApiError);
  }

  it('400 VALIDATION_ERROR — validation с кодом', async () => {
    await expectError(400, { error: { code: 'VALIDATION_ERROR', message: 'Некорректные поля' } }, (error) => {
      expect(error.kind).toBe('validation');
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.status).toBe(400);
    });
  });

  it('404 NOT_FOUND', async () => {
    await expectError(404, { error: { code: 'NOT_FOUND', message: 'Задача не найдена' } }, (error) => {
      expect(error.kind).toBe('not_found');
      expect(error.code).toBe('NOT_FOUND');
    });
  });

  it('409 VERSION_CONFLICT — conflict с кодом', async () => {
    await expectError(409, { error: { code: 'VERSION_CONFLICT', message: 'Версия устарела' } }, (error) => {
      expect(error.kind).toBe('conflict');
      expect(error.code).toBe('VERSION_CONFLICT');
    });
  });

  it('409 PROJECT_NAME_CONFLICT — conflict с кодом имени', async () => {
    await expectError(
      409,
      { error: { code: 'PROJECT_NAME_CONFLICT', message: 'Проект существует' } },
      (error) => {
        expect(error.kind).toBe('conflict');
        expect(error.code).toBe('PROJECT_NAME_CONFLICT');
      },
    );
  });

  it('короткая форма {error:"not_found"} поддерживается', async () => {
    await expectError(404, { error: 'not_found' }, (error) => {
      expect(error.kind).toBe('not_found');
      expect(error.message).toBe('not_found');
    });
  });

  it('сетевой сбой — network, пустой 200 не ломает разбор', async () => {
    const { transport, client } = setup();
    const promise = client.listTasks({});
    transport.take().fail();
    await expect(promise).rejects.toMatchObject({ kind: 'network', status: null });

    const second = client.listTasks({});
    transport.take().respond(200, undefined);
    await expect(second).resolves.toBeUndefined();

    const third = client.listProjects();
    transport.take().respond(200, { projects: [] });
    await expect(third).resolves.toEqual([]);
  });
});
