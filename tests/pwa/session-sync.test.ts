import { describe, expect, it } from 'vitest';
import {
  createHarness,
  isBoardRequest,
  isHistoryRequest,
  makeProject,
  signIn,
} from '../web/support/harness';
import { flush, makeSnapshot, makeTask } from '../web/support/transport';

/**
 * PWA-05/PWA-07: единый процесс обновления, граница сессии и офлайн-запись.
 */

describe('PWA-05: одно обновление на пачку событий', () => {
  it('параллельные refresh объединяются в одно чтение проектов и доски', async () => {
    const harness = createHarness();
    await signIn(harness);
    const before = harness.transport.requests.length;

    const first = harness.controller.refresh();
    const second = harness.controller.refresh();
    const third = harness.controller.refresh();

    const issued = harness.transport.requests.slice(before);
    const projects = issued.filter((request) => request.path === '/api/v1/projects');
    const boards = issued.filter(isBoardRequest);
    expect(projects).toHaveLength(1);
    expect(boards).toHaveLength(1);
    expect(issued).toHaveLength(2);

    projects[0]?.respond(200, { projects: [] });
    boards[0]?.respond(200, makeSnapshot([makeTask({ id: 'task-1' })]));
    await Promise.all([first, second, third]);

    expect(second).toBe(first);
    expect(harness.state().board.tasks.map((task) => task.id)).toEqual(['task-1']);
  });

  it('обновление обновляет раскрытую историю и сбрасывает старый курсор', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task], snapshot: { nextCursor: 'b1' } });
    expect(harness.state().board.nextCursor).toBe('b1');

    const expand = harness.controller.expandHistory();
    harness.transport.take(isHistoryRequest).respond(200, makeSnapshot([task], { nextCursor: 'h1' }));
    await expand;

    const refresh = harness.controller.refresh();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [],
    });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([task]));
    await flush();
    harness.transport.take(isHistoryRequest).respond(200, makeSnapshot([task]));
    await refresh;

    const state = harness.state();
    expect(state.history.tasks.map((item) => item.id)).toEqual(['task-1']);
    expect(state.history.nextCursor).toBeNull();
    // Первая порция обновляется целиком: старый курсор выборки не продолжается.
    expect(state.board.nextCursor).toBeNull();
  });
});

describe('PWA-07: граница сессии', () => {
  it('после входа запросы привязаны к подтверждённому пользователю', async () => {
    const harness = createHarness();
    const startPromise = harness.controller.start();
    const me = harness.transport.take((request) => request.path === '/api/v1/me');
    expect(me.headers['X-Taskboard-Expected-User']).toBeUndefined();
    me.respond(200, { user: { id: 'user-7' } });
    await startPromise;
    await flush();

    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [makeProject({ id: 'p1' })],
    });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();

    const refresh = harness.controller.refresh();
    const projects = harness.transport.take((request) => request.path === '/api/v1/projects');
    expect(projects.headers['X-Taskboard-Expected-User']).toBe('user-7');
    projects.respond(200, { projects: [] });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await refresh;
  });

  it('401 на обновление скрывает прежний снимок и прекращает чтение', async () => {
    const harness = createHarness();
    await signIn(harness, { projects: [makeProject()], tasks: [makeTask({ id: 'task-a' })] });
    expect(harness.state().board.tasks).toHaveLength(1);

    const refresh = harness.controller.refresh();
    harness.transport.take(isBoardRequest).respond(401, {
      error: { code: 'UNAUTHENTICATED', message: 'Сессия изменилась' },
    });
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [makeProject()],
    });
    await refresh;

    const state = harness.state();
    expect(state.session).toBe('expired');
    expect(state.board.tasks).toEqual([]);
    expect(state.projects).toEqual([]);
    expect(state.userId).toBeNull();
  });

  it('поздний ответ прошлой сессии не применяется к новой', async () => {
    const harness = createHarness();
    await signIn(harness, { projects: [makeProject()], tasks: [makeTask({ id: 'task-a' })] });

    const refresh = harness.controller.refresh();
    const projects = harness.transport.take((request) => request.path === '/api/v1/projects');
    const board = harness.transport.take(isBoardRequest);

    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;

    projects.respond(200, { projects: [makeProject()] });
    board.respond(200, makeSnapshot([makeTask({ id: 'task-b' })]));
    await refresh;
    await flush();

    expect(harness.state().session).toBe('anonymous');
    expect(harness.state().userId).toBeNull();
    expect(harness.state().board.tasks).toEqual([]);
    expect(harness.state().projects).toEqual([]);
  });
});

describe('PWA-04: офлайн и восстановление', () => {
  it('холодный старт без сети даёт статус, а возврат сети повторяет проверку сессии', async () => {
    let online = false;
    const harness = createHarness({ isOnline: () => online });

    const start = harness.controller.start();
    harness.transport.take((request) => request.path === '/api/v1/me').fail();
    await start;

    expect(harness.state().session).toBe('error');
    expect(harness.state().connection).toBe('offline');
    expect(harness.state().sessionMessage).toContain('Нет сети');
    expect(harness.state().board.tasks).toEqual([]);
    expect(harness.state().projects).toEqual([]);

    // Автоматического цикла нет: повтор запускается событием возврата.
    await flush();
    expect(harness.findRequests((request) => request.path === '/api/v1/me')).toHaveLength(1);

    online = true;
    const refresh = harness.controller.refresh();
    harness.transport.take((request) => request.path === '/api/v1/me').respond(200, {
      user: { id: 'user-1' },
    });
    await refresh;
    await flush();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [],
    });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();

    expect(harness.state().session).toBe('ready');
    expect(harness.state().connection).toBe('online');
    expect(harness.state().board.status).toBe('ready');
  });

  it('без известной сети запись не отправляется и не даёт ложного успеха', async () => {
    let online = true;
    const harness = createHarness({ isOnline: () => online });
    await signIn(harness);

    online = false;
    const result = await harness.controller.quickCreate('Офлайн-задача');

    expect(result.status).toBe('error');
    expect(result.status === 'error' ? result.message : '').toContain('Нет сети');
    expect(harness.transport.requests.some((request) => request.method === 'POST')).toBe(false);
    expect(harness.state().connection).toBe('offline');
    expect(harness.state().board.tasks).toEqual([]);
  });

  it('сетевой сбой чтения сохраняет данные и показывает ошибку с повтором', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });

    const refresh = harness.controller.refresh();
    harness.transport.take((request) => request.path === '/api/v1/projects').fail();
    harness.transport.take(isBoardRequest).fail();
    await refresh;

    const state = harness.state();
    expect(state.board.tasks.map((item) => item.id)).toEqual(['task-1']);
    expect(state.board.status).toBe('error');
    expect(state.board.error).toBeTruthy();

    const retry = harness.controller.refresh();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [],
    });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([task]));
    await retry;

    expect(harness.state().board.status).toBe('ready');
    expect(harness.state().offline).toBe(false);
  });

  it('429 не сбрасывает данные и оставляет понятный статус с повтором', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });

    const refresh = harness.controller.refresh();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [],
    });
    harness.transport
      .take(isBoardRequest)
      .respond(429, { error: { code: 'RATE_LIMITED', message: 'Слишком много запросов' } });
    await refresh;

    const state = harness.state();
    expect(state.board.status).toBe('error');
    expect(state.board.error).toContain('Слишком много запросов');
    expect(state.board.tasks.map((item) => item.id)).toEqual(['task-1']);
    expect(state.board.counts.BACKLOG).toBe(1);
  });
});
