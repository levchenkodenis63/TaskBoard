import { describe, expect, it } from 'vitest';
import type { Project, Task } from '../../src/shared/dto';
import type { RecordedRequest } from './support/transport';
import { flush, makeSnapshot, makeTask } from './support/transport';
import {
  createHarness,
  isBoardRequest,
  isHistoryRequest,
  makeProject,
  signIn,
  type Harness,
} from './support/harness';
import { draftFromTask, projectDirtyFields, projectOverlapFields, taskDirtyFields, taskOverlapFields } from '../../src/web/board/types';

function patchRequests(harness: Harness): RecordedRequest[] {
  return harness.findRequests((request) => request.method === 'PATCH');
}

function postLogoutRequests(harness: Harness): RecordedRequest[] {
  return harness.findRequests(
    (request) => request.method === 'POST' && request.path === '/api/v1/auth/logout',
  );
}

async function respondBoard(harness: Harness, tasks: Task[]): Promise<void> {
  harness.transport.take(isBoardRequest).respond(200, makeSnapshot(tasks));
  await flush();
}

function taskById(tasks: readonly Task[], id: string): Task | undefined {
  return tasks.find((task) => task.id === id);
}

/** Вход нового пользователя после выхода: /me → проекты и доска. */
async function openNewSession(harness: Harness, task: Task): Promise<void> {
  const restart = harness.controller.retrySession();
  harness.transport.take((request) => request.path === '/api/v1/me').respond(200, {
    user: { id: 'user-2' },
  });
  await restart;
  await flush();
  harness.transport
    .take((request) => request.path === '/api/v1/projects')
    .respond(200, { projects: [] });
  harness.transport.take(isBoardRequest).respond(200, makeSnapshot([task]));
  await flush();
}

describe('R1: конфликт задачи сохраняет параллельные правки', () => {
  it('повтор отправляет свежую версию и только поля, изменённые пользователем', async () => {
    const harness = createHarness();
    const base = makeTask({
      id: 'task-1',
      summary: 'Старое имя',
      description: 'Описание A',
      version: 1,
    });
    await signIn(harness, { tasks: [base] });

    const draft = { ...draftFromTask(base), summary: 'Моё имя' };
    const first = harness.controller.saveTask(base.id, draft);
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.body).toEqual({ version: 1, summary: 'Моё имя' });
    patch.respond(409, { error: { code: 'VERSION_CONFLICT' } });
    await flush();

    const server = { ...base, version: 5, description: 'Описание B от коллеги' };
    harness.transport
      .take((request) => request.method === 'GET' && request.path === `/api/v1/tasks/${base.id}`)
      .respond(200, server);
    await flush();
    await respondBoard(harness, [server]);

    const result = await first;
    expect(result.status).toBe('conflict');
    const stored = harness.controller.getDraft(base.id);
    expect(stored?.summary).toBe('Моё имя');
    expect(stored?.version).toBe(5);
    expect(harness.state().taskConflicts[base.id]?.overlapping).toEqual([]);
    expect(harness.state().board.tasks[0]?.description).toBe('Описание B от коллеги');
    expect(patchRequests(harness)).toHaveLength(1);

    const retry = harness.controller.saveTask(base.id, stored!);
    const retryPatch = harness.transport.take((request) => request.method === 'PATCH');
    expect(retryPatch.body).toEqual({ version: 5, summary: 'Моё имя' });
    const applied = { ...server, version: 6, summary: 'Моё имя' };
    retryPatch.respond(200, applied);
    await flush();
    await respondBoard(harness, [applied]);
    expect((await retry).status).toBe('updated');
    // параллельная правка Description не перетёрта
    expect(harness.state().board.tasks[0]?.description).toBe('Описание B от коллеги');
  });

  it('при правке одного поля обеими сторонами пользователь выбирает значение', async () => {
    const harness = createHarness();
    const base = makeTask({ id: 'task-1', summary: 'Старое', description: 'Базовое', version: 1 });
    await signIn(harness, { tasks: [base] });

    const draft = { ...draftFromTask(base), description: 'Моё описание' };
    const first = harness.controller.saveTask(base.id, draft);
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();
    const server = { ...base, version: 8, description: 'Описание коллеги' };
    harness.transport
      .take((request) => request.method === 'GET' && request.path === `/api/v1/tasks/${base.id}`)
      .respond(200, server);
    await flush();
    await respondBoard(harness, [server]);
    await first;

    const conflict = harness.state().taskConflicts[base.id];
    expect(conflict?.overlapping).toEqual(['description']);
    expect(conflict?.reread).toBe(true);

    const mine = harness.controller.resolveTaskField(base.id, 'description', 'mine');
    expect(mine?.description).toBe('Моё описание');
    expect(mine?.base.description).toBe('Описание коллеги');
    expect(harness.state().taskConflicts[base.id]?.overlapping).toEqual([]);

    const retry = harness.controller.saveTask(base.id, mine!);
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.body).toEqual({ version: 8, description: 'Моё описание' });
    patch.respond(200, { ...server, version: 9, description: 'Моё описание' });
    await flush();
    await respondBoard(harness, [{ ...server, version: 9, description: 'Моё описание' }]);
    expect((await retry).status).toBe('updated');
  });

  it('выбор серверного значения снимает поле из изменённых и не пишет заново', async () => {
    const harness = createHarness();
    const base = makeTask({ id: 'task-1', summary: 'Старое', version: 1 });
    await signIn(harness, { tasks: [base] });

    const draft = { ...draftFromTask(base), summary: 'Моё' };
    const first = harness.controller.saveTask(base.id, draft);
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();
    const server = { ...base, version: 4, summary: 'Серверное' };
    harness.transport
      .take((request) => request.method === 'GET' && request.path === `/api/v1/tasks/${base.id}`)
      .respond(200, server);
    await flush();
    await respondBoard(harness, [server]);
    await first;

    const resolved = harness.controller.resolveTaskField(base.id, 'summary', 'server');
    expect(resolved?.summary).toBe('Серверное');
    expect(harness.state().taskConflicts[base.id]?.overlapping).toEqual([]);

    const result = await harness.controller.saveTask(base.id, resolved!);
    expect(result.status).toBe('unchanged');
    expect(patchRequests(harness)).toHaveLength(1);
  });

  it('неудачное перечитывание сохраняет черновик и предлагает повтор чтения', async () => {
    const harness = createHarness();
    const base = makeTask({ id: 'task-1', summary: 'Старое', version: 1 });
    await signIn(harness, { tasks: [base] });

    const draft = { ...draftFromTask(base), summary: 'Моё' };
    const first = harness.controller.saveTask(base.id, draft);
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();
    harness.transport
      .take((request) => request.method === 'GET' && request.path === `/api/v1/tasks/${base.id}`)
      .fail();
    await flush();
    harness.transport.take(isBoardRequest).fail();
    await flush();

    await first;
    const conflict = harness.state().taskConflicts[base.id];
    expect(conflict?.reread).toBe(false);
    expect(conflict?.server).toBeNull();
    expect(harness.controller.getDraft(base.id)?.summary).toBe('Моё');
    expect(harness.state().notices.some((notice) => notice.needsRefresh)).toBe(true);
    expect(patchRequests(harness)).toHaveLength(1);

    const reread = harness.controller.rereadTaskConflict(base.id);
    const server = { ...base, version: 7, description: 'Правка коллеги' };
    harness.transport
      .take((request) => request.method === 'GET' && request.path === `/api/v1/tasks/${base.id}`)
      .respond(200, server);
    await flush();
    await respondBoard(harness, [server]);
    expect(await reread).toBe(true);
    expect(harness.controller.getDraft(base.id)?.version).toBe(7);
    expect(harness.state().taskConflicts[base.id]?.overlapping).toEqual([]);
    expect(patchRequests(harness)).toHaveLength(1);
  });

  it('409, после которого задача удалена, даёт not_found без повторной записи', async () => {
    const harness = createHarness();
    const base = makeTask({ id: 'task-1', version: 1 });
    await signIn(harness, { tasks: [base] });

    const draft = { ...draftFromTask(base), summary: 'Моё' };
    const first = harness.controller.saveTask(base.id, draft);
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();
    harness.transport
      .take((request) => request.method === 'GET' && request.path === `/api/v1/tasks/${base.id}`)
      .respond(404, { error: { code: 'NOT_FOUND' } });
    await flush();
    await respondBoard(harness, []);

    expect((await first).status).toBe('not_found');
    expect(harness.state().drafts[base.id]).toBeUndefined();
    expect(taskById(harness.state().board.tasks, base.id)).toBeUndefined();
    expect(patchRequests(harness)).toHaveLength(1);
  });
});

describe('R2: конфликт проекта считается от снимка редактора', () => {
  it('без изменений не пишет, иначе отправляет только изменённые поля и версию снимка', async () => {
    const harness = createHarness();
    const project = makeProject({ id: 'p1', name: 'Работа', color: '#3b82f6', version: 2 });
    await signIn(harness, { projects: [project] });

    const unchanged = await harness.controller.updateProject(
      'p1',
      { name: 'Работа', color: '#3b82f6' },
      { name: 'Работа', color: '#3b82f6', version: 2 },
    );
    expect(unchanged.status).toBe('unchanged');
    expect(patchRequests(harness)).toHaveLength(0);

    // обновление доски по фокусу принесло переименование из другой вкладки
    const refresh = harness.controller.refresh();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [{ ...project, name: 'Офис', version: 3 }],
    });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await refresh;

    // пользователь меняет только цвет; версия и имя — из снимка редактора
    const promise = harness.controller.updateProject(
      'p1',
      { name: 'Работа', color: '#16a34a' },
      { name: 'Работа', color: '#3b82f6', version: 2 },
    );
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.body).toEqual({ version: 2, color: '#16a34a' });
    patch.respond(409, { error: { code: 'VERSION_CONFLICT' } });
    await flush();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [{ ...project, name: 'Офис', version: 3 }],
    });
    const result = await promise;

    expect(result.status).toBe('conflict');
    if (result.status === 'conflict') {
      expect(result.server?.name).toBe('Офис');
      expect(result.server?.version).toBe(3);
      expect(result.overlapping).toEqual([]);
    }
    expect(harness.state().projectConflict?.server?.name).toBe('Офис');
    expect(patchRequests(harness)).toHaveLength(1);

    const retry = harness.controller.updateProject(
      'p1',
      { name: 'Работа', color: '#16a34a' },
      { name: 'Работа', color: '#3b82f6', version: 3 },
    );
    const retryPatch = harness.transport.take((request) => request.method === 'PATCH');
    expect(retryPatch.body).toEqual({ version: 3, color: '#16a34a' });
    retryPatch.respond(200, { id: 'p1', name: 'Офис', color: '#16a34a', version: 4 });
    await flush();
    await respondBoard(harness, []);
    expect((await retry).status).toBe('updated');
    expect(harness.state().projectConflict).toBeNull();
  });

  it('пересечение по имени показывает актуальные значения и сохраняет ввод', async () => {
    const harness = createHarness();
    const project = makeProject({ id: 'p1', name: 'Работа', color: '#3b82f6', version: 1 });
    await signIn(harness, { projects: [project] });

    const promise = harness.controller.updateProject(
      'p1',
      { name: 'Моё имя', color: '#3b82f6' },
      { name: 'Работа', color: '#3b82f6', version: 1 },
    );
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [{ ...project, name: 'Имя коллеги', version: 2 }],
    });
    const result = await promise;

    expect(result.status).toBe('conflict');
    if (result.status === 'conflict') {
      expect(result.overlapping).toEqual(['name']);
      expect(result.server?.name).toBe('Имя коллеги');
    }
    expect(harness.state().projects[0]?.name).toBe('Имя коллеги');
    expect(patchRequests(harness)).toHaveLength(1);
  });

  it('неудачное перечитывание проектов сохраняет ввод и даёт повторить чтение', async () => {
    const harness = createHarness();
    const project = makeProject({ id: 'p1', version: 1 });
    await signIn(harness, { projects: [project] });

    const promise = harness.controller.updateProject(
      'p1',
      { name: 'Новое имя', color: '#3b82f6' },
      { name: 'Работа', color: '#3b82f6', version: 1 },
    );
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();
    harness.transport.take((request) => request.path === '/api/v1/projects').fail();
    const result = await promise;

    expect(result.status).toBe('conflict');
    if (result.status === 'conflict') expect(result.server).toBeNull();
    expect(harness.state().projectConflict?.reread).toBe(false);
    expect(harness.state().notices.some((notice) => notice.needsRefresh)).toBe(true);

    const reloading = harness.controller.reloadProjects();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [{ ...project, name: 'Имя коллеги', version: 2 }],
    });
    const projects = await reloading;
    expect(projects?.[0]?.name).toBe('Имя коллеги');
    expect(patchRequests(harness)).toHaveLength(1);
  });

  it('409, после которого проект исчез, даёт not_found и перечитывает доску', async () => {
    const harness = createHarness();
    const project = makeProject({ id: 'p1', version: 1 });
    await signIn(harness, { projects: [project] });

    const promise = harness.controller.updateProject(
      'p1',
      { name: 'Новое имя', color: '#3b82f6' },
      { name: 'Работа', color: '#3b82f6', version: 1 },
    );
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [],
    });
    await flush();
    await respondBoard(harness, []);

    expect((await promise).status).toBe('not_found');
    expect(harness.state().projects).toEqual([]);
    expect(harness.state().projectConflict).toBeNull();
    expect(patchRequests(harness)).toHaveLength(1);
  });
});

describe('R3: сбой logout', () => {
  it('убирает приватные данные, показывает неподтверждённый выход и позволяет повторить', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task], projects: [makeProject()] });

    harness.controller.selectProject({ kind: 'none' });
    const staleBoard = harness.transport.take(isBoardRequest);

    const logout = harness.controller.logout();
    harness.transport
      .take((request) => request.path === '/api/v1/auth/logout')
      .fail();
    await logout;

    let state = harness.state();
    expect(state.session).toBe('anonymous');
    expect(state.logoutPending).toBe(true);
    expect(state.logoutError).toContain('не подтвердил');
    expect(state.board.tasks).toEqual([]);
    expect(state.projects).toEqual([]);
    expect(state.drafts).toEqual({});

    // опоздавший ответ прежней выборки не возвращает данные
    staleBoard.respond(200, makeSnapshot([task]));
    await flush();
    state = harness.state();
    expect(state.session).toBe('anonymous');
    expect(state.board.tasks).toEqual([]);
    expect(postLogoutRequests(harness)).toHaveLength(1);

    const retry = harness.controller.retryLogout();
    const retryRequest = harness.transport.take(
      (request) => request.path === '/api/v1/auth/logout',
    );
    retryRequest.respond(204);
    await retry;

    state = harness.state();
    expect(state.logoutPending).toBe(false);
    expect(state.logoutError).toBeNull();
    expect(postLogoutRequests(harness)).toHaveLength(2);
    expect(state.board.tasks).toEqual([]);
  });

  it('повторный сбой оставляет выход неподтверждённым', async () => {
    const harness = createHarness();
    await signIn(harness);

    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').fail();
    await logout;

    const retry = harness.controller.retryLogout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').fail();
    await retry;

    expect(harness.state().logoutPending).toBe(true);
    expect(harness.state().logoutError).not.toBeNull();
  });

  it('после подтверждённого выхода перезагрузка остаётся на экране входа', async () => {
    const harness = createHarness();
    await signIn(harness);

    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;
    expect(harness.state().logoutPending).toBe(false);

    const reloaded = createHarness();
    const start = reloaded.controller.start();
    reloaded.transport.take((request) => request.path === '/api/v1/me').respond(401, {
      error: { code: 'UNAUTHENTICATED' },
    });
    await start;
    expect(reloaded.state().session).toBe('anonymous');
    expect(reloaded.state().board.tasks).toEqual([]);
  });
});

describe('R4: сбой догрузки истории', () => {
  it('сохраняет карточки и курсор, повторяет ту же порцию без дублей', async () => {
    const harness = createHarness();
    const first = makeTask({ id: 'old-1', status: 'DONE', priority: 'MAJOR' });
    await signIn(harness, { snapshot: { hiddenDone: 3 } });

    const expanding = harness.controller.expandHistory();
    harness.transport
      .take(isHistoryRequest)
      .respond(200, makeSnapshot([first], { nextCursor: 'history-2' }));
    await expanding;

    const more = harness.controller.loadMoreHistory();
    const secondPage = harness.transport.take(isHistoryRequest);
    expect(new URLSearchParams(secondPage.path.split('?')[1]).get('cursor')).toBe('history-2');
    secondPage.respond(500, { error: { code: 'INTERNAL_ERROR' } });
    await more;

    let state = harness.state();
    expect(state.history.loadingMore).toBe(false);
    expect(state.history.status).toBe('ready');
    expect(state.history.tasks.map((task) => task.id)).toEqual(['old-1']);
    expect(state.history.nextCursor).toBe('history-2');
    expect(state.notices.some((notice) => notice.kind === 'error')).toBe(true);

    harness.controller.collapseHistory();
    expect(harness.state().history.expanded).toBe(false);
    const reopen = harness.controller.expandHistory();
    await reopen;
    expect(harness.findRequests(isHistoryRequest)).toHaveLength(2);
    expect(harness.state().history.tasks.map((task) => task.id)).toEqual(['old-1']);

    const retry = harness.controller.loadMoreHistory();
    const retryPage = harness.transport.take(isHistoryRequest);
    expect(new URLSearchParams(retryPage.path.split('?')[1]).get('cursor')).toBe('history-2');
    const older = makeTask({ id: 'old-2', status: 'DONE' });
    retryPage.respond(200, makeSnapshot([first, older], { nextCursor: null }));
    await retry;

    state = harness.state();
    expect(state.history.tasks.map((task) => task.id)).toEqual(['old-1', 'old-2']);
    expect(state.history.nextCursor).toBeNull();
  });
});

describe('R5: проект удалён в другой вкладке', () => {
  it('обновление переключает на «Все задачи», сбрасывает курсоры и перечитывает выдачу', async () => {
    const harness = createHarness();
    const project = makeProject({ id: 'p1' });
    const task = makeTask({ id: 'task-1', projectId: 'p1' });
    await signIn(harness, { projects: [project], tasks: [task] });

    harness.controller.selectProject({ kind: 'project', id: 'p1' });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([task], { nextCursor: 'c1' }));
    await flush();
    expect(harness.state().board.nextCursor).toBe('c1');

    const refresh = harness.controller.refresh();
    const staleBoard = harness.transport.take(isBoardRequest);
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
      projects: [],
    });
    await flush();

    const freshBoard = harness.transport.take(isBoardRequest);
    const query = new URLSearchParams(freshBoard.path.split('?')[1]);
    expect(query.has('projectId')).toBe(false);
    expect(query.has('cursor')).toBe(false);
    const detached = makeTask({ id: 'task-1', projectId: null, version: 2 });
    freshBoard.respond(200, makeSnapshot([detached]));
    // опоздавший ответ по удалённому проекту игнорируется
    staleBoard.respond(200, makeSnapshot([task], { nextCursor: 'c1' }));
    await refresh;

    const state = harness.state();
    expect(state.filter).toEqual({ kind: 'all' });
    expect(state.projects).toEqual([]);
    expect(state.board.tasks.map((item) => item.id)).toEqual(['task-1']);
    expect(state.board.nextCursor).toBeNull();
    expect(state.history.expanded).toBe(false);
    expect(
      state.notices.some((notice) => notice.message.includes('больше не существует')),
    ).toBe(true);
  });

  it('временная ошибка чтения не меняет выбранный проект', async () => {
    const harness = createHarness();
    const project = makeProject({ id: 'p1' });
    await signIn(harness, { projects: [project] });

    harness.controller.selectProject({ kind: 'project', id: 'p1' });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();

    const refresh = harness.controller.refresh();
    harness.transport.take((request) => request.path === '/api/v1/projects').fail();
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await refresh;

    expect(harness.state().filter).toEqual({ kind: 'project', id: 'p1' });
    expect(harness.state().projects.map((item) => item.id)).toEqual(['p1']);
    expect(harness.state().projectsStatus).toBe('error');
  });
});

describe('R6: задача вне текущей выдачи', () => {
  it('редактор читает, сохраняет и удаляет задачу по UUID при активном поиске', async () => {
    const harness = createHarness();
    await signIn(harness);

    const search = harness.controller.submitSearch('Ёлка');
    harness.transport.take(isBoardRequest).respond(
      200,
      makeSnapshot([], { matched: 1 }),
    );
    await search;
    expect(harness.state().board.tasks).toEqual([]);

    const created = makeTask({ id: 'task-new', key: 'TSK-900', summary: 'Новая вне поиска' });
    const creating = harness.controller.quickCreate('Новая вне поиска');
    harness.transport
      .take((request) => request.method === 'POST' && request.path === '/api/v1/tasks')
      .respond(201, created);
    await flush();
    // выборка поиска не содержит созданную задачу
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([], { matched: 1 }));
    expect((await creating).status).toBe('created');
    expect(taskById(harness.state().board.tasks, created.id)).toBeUndefined();

    const reading = harness.controller.loadTask(created.id);
    harness.transport
      .take((request) => request.method === 'GET' && request.path === `/api/v1/tasks/${created.id}`)
      .respond(200, created);
    expect((await reading)?.id).toBe(created.id);
    expect(taskById(Object.values(harness.state().fetchedTasks), created.id)).toBeDefined();
    expect(taskById(harness.state().board.tasks, created.id)).toBeUndefined();

    const draft = { ...draftFromTask(created), summary: 'Изменено вне поиска' };
    const saving = harness.controller.saveTask(created.id, draft);
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.path).toBe(`/api/v1/tasks/${created.id}`);
    expect(patch.body).toEqual({ version: 1, summary: 'Изменено вне поиска' });
    const applied = { ...created, summary: 'Изменено вне поиска', version: 2 };
    patch.respond(200, applied);
    await flush();
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([], { matched: 1 }));
    expect((await saving).status).toBe('updated');
    // отфильтрованная выдача не засоряется задачей вне поиска
    expect(taskById(harness.state().board.tasks, created.id)).toBeUndefined();

    const deleting = harness.controller.deleteTask(created.id, applied.version);
    const remove = harness.transport.take((request) => request.method === 'DELETE');
    expect(remove.path).toBe(`/api/v1/tasks/${created.id}`);
    expect(remove.headers['If-Match']).toBe('"2"');
    remove.respond(204);
    await flush();
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([], { matched: 1 }));
    expect((await deleting).status).toBe('deleted');
    expect(harness.state().fetchedTasks[created.id]).toBeUndefined();
    expect(harness.state().drafts[created.id]).toBeUndefined();
  });
});

describe('R7: поколение сессии защищает восстановление записи', () => {
  it('поздний 200 восстановления после logout не возвращает данные', async () => {
    const harness = createHarness();
    const base = makeTask({ id: 'task-1', summary: 'Старое', version: 1 });
    await signIn(harness, { tasks: [base], projects: [makeProject()] });

    const saving = harness.controller.saveTask(base.id, {
      ...draftFromTask(base),
      summary: 'Моё',
    });
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();

    // PATCH → 409, контроллер уже запросил GET задачи
    const recovery = harness.transport.take(
      (request) => request.method === 'GET' && request.path === `/api/v1/tasks/${base.id}`,
    );

    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;
    expect(harness.state().session).toBe('anonymous');

    const requestsAfterLogout = harness.transport.requests.length;
    // поздний 200 старого восстановления
    recovery.respond(200, { ...base, version: 5, description: 'Правка коллеги' });
    await flush();

    const state = harness.state();
    expect(state.session).toBe('anonymous');
    expect(state.logoutPending).toBe(false);
    expect(state.board.tasks).toEqual([]);
    expect(state.projects).toEqual([]);
    expect(state.fetchedTasks).toEqual({});
    expect(state.drafts).toEqual({});
    expect(state.taskConflicts).toEqual({});
    expect(state.conflictTaskId).toBeNull();
    expect(state.notices).toEqual([]);
    // старое восстановление не запускает новые чтения
    expect(harness.transport.requests.length).toBe(requestsAfterLogout);
    expect(await saving).toEqual({ status: 'stale' });
  });

  it('поздний 401 восстановления не завершает новую сессию', async () => {
    const harness = createHarness();
    const first = makeTask({ id: 'task-1', version: 1 });
    await signIn(harness, { tasks: [first], projects: [makeProject()], userId: 'user-1' });

    const saving = harness.controller.saveTask(first.id, {
      ...draftFromTask(first),
      summary: 'Моё',
    });
    harness.transport.take((request) => request.method === 'PATCH').respond(409, {
      error: { code: 'VERSION_CONFLICT' },
    });
    await flush();
    const recovery = harness.transport.take(
      (request) => request.method === 'GET' && request.path === `/api/v1/tasks/${first.id}`,
    );

    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;

    // новая сессия другого пользователя уже установлена
    const restart = harness.controller.retrySession();
    harness.transport.take((request) => request.path === '/api/v1/me').respond(200, {
      user: { id: 'user-2' },
    });
    await restart;
    await flush();
    const second = makeTask({ id: 'task-2' });
    harness.transport
      .take((request) => request.path === '/api/v1/projects')
      .respond(200, { projects: [] });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([second]));
    await flush();

    expect(harness.state().session).toBe('ready');
    expect(harness.state().userId).toBe('user-2');

    const requestsBefore = harness.transport.requests.length;
    recovery.respond(401, { error: { code: 'UNAUTHENTICATED' } });
    await flush();

    const state = harness.state();
    expect(state.session).toBe('ready');
    expect(state.userId).toBe('user-2');
    expect(state.board.tasks.map((task) => task.id)).toEqual(['task-2']);
    expect(state.notices).toEqual([]);
    expect(state.fetchedTasks).toEqual({});
    expect(harness.transport.requests.length).toBe(requestsBefore);
    expect(await saving).toEqual({ status: 'stale' });
  });

  it('позднее подтверждение сохранения не появляется в новой сессии', async () => {
    const harness = createHarness();
    const base = makeTask({ id: 'task-1', key: 'TSK-900', summary: 'Старое', version: 1 });
    await signIn(harness, { tasks: [base], projects: [makeProject()] });

    const saving = harness.controller.saveTask(base.id, {
      ...draftFromTask(base),
      summary: 'Сохранённое',
    });
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    patch.respond(200, { ...base, summary: 'Сохранённое', version: 2 });
    await flush();

    // GET доски ещё в полёте, когда пользователь выходит
    const lateBoard = harness.transport.take(isBoardRequest);
    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;

    const second = makeTask({ id: 'task-2', key: 'TSK-901', summary: 'Задача новой сессии' });
    await openNewSession(harness, second);

    // поздний ответ GET старой сессии
    lateBoard.respond(200, makeSnapshot([{ ...base, summary: 'Сохранённое', version: 2 }]));
    await flush();

    const state = harness.state();
    expect(state.session).toBe('ready');
    expect(state.userId).toBe('user-2');
    expect(state.board.tasks.map((task) => task.id)).toEqual(['task-2']);
    expect(state.notices).toEqual([]);
    expect(state.fetchedTasks).toEqual({});
    expect(state.drafts).toEqual({});
    expect(harness.state().notices.some((notice) => notice.message.includes('TSK-900'))).toBe(
      false,
    );
    expect(await saving).toEqual({ status: 'stale' });
  });

  it('позднее подтверждение создания не появляется в новой сессии', async () => {
    const harness = createHarness();
    await signIn(harness, { projects: [] });

    const creating = harness.controller.quickCreate('Созданная в старой сессии');
    harness.transport
      .take((request) => request.method === 'POST' && request.path === '/api/v1/tasks')
      .respond(201, makeTask({ id: 'task-1', key: 'TSK-900', summary: 'Созданная' }));
    await flush();

    const lateBoard = harness.transport.take(isBoardRequest);
    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;

    const second = makeTask({ id: 'task-2', key: 'TSK-901' });
    await openNewSession(harness, second);
    lateBoard.respond(200, makeSnapshot([makeTask({ id: 'task-1' })]));
    await flush();

    const state = harness.state();
    expect(state.userId).toBe('user-2');
    expect(state.board.tasks.map((task) => task.id)).toEqual(['task-2']);
    expect(state.notices).toEqual([]);
    expect(state.pending).toEqual({});
    expect(await creating).toEqual({ status: 'stale' });
  });

  it('позднее подтверждение удаления не появляется в новой сессии', async () => {
    const harness = createHarness();
    const base = makeTask({ id: 'task-1', key: 'TSK-900', version: 1 });
    await signIn(harness, { tasks: [base], projects: [makeProject()] });

    const deleting = harness.controller.deleteTask(base.id);
    harness.transport.take((request) => request.method === 'DELETE').respond(204);
    await flush();

    const lateBoard = harness.transport.take(isBoardRequest);
    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;

    const second = makeTask({ id: 'task-2', key: 'TSK-901' });
    await openNewSession(harness, second);
    lateBoard.respond(200, makeSnapshot([]));
    await flush();

    const state = harness.state();
    expect(state.userId).toBe('user-2');
    expect(state.board.tasks.map((task) => task.id)).toEqual(['task-2']);
    expect(state.notices).toEqual([]);
    expect(await deleting).toEqual({ status: 'stale' });
  });

  it('штатные подтверждения сохранения и удаления работают в текущей сессии', async () => {
    const harness = createHarness();
    const base = makeTask({ id: 'task-1', key: 'TSK-900', version: 1 });
    await signIn(harness, { tasks: [base] });

    const saving = harness.controller.saveTask(base.id, {
      ...draftFromTask(base),
      summary: 'Новое',
    });
    harness.transport
      .take((request) => request.method === 'PATCH')
      .respond(200, { ...base, summary: 'Новое', version: 2 });
    await flush();
    await respondBoard(harness, [{ ...base, summary: 'Новое', version: 2 }]);

    expect((await saving).status).toBe('updated');
    expect(
      harness.state().notices.some((notice) => notice.message.includes('TSK-900 сохранена')),
    ).toBe(true);

    const deleting = harness.controller.deleteTask(base.id);
    harness.transport.take((request) => request.method === 'DELETE').respond(204);
    await flush();
    await respondBoard(harness, []);

    expect((await deleting).status).toBe('deleted');
    expect(
      harness.state().notices.some((notice) => notice.message.includes('TSK-900 удалена')),
    ).toBe(true);
  });
});

describe('чистые помощники конфликтов', () => {
  it('считают изменённые и пересекающиеся поля задачи', () => {
    const base = makeTask({ id: 't', summary: 'A', description: 'D', version: 1 });
    const draft = { ...draftFromTask(base), summary: 'B' };
    const server: Task = { ...base, description: 'D2', version: 2 };
    expect(taskDirtyFields(draft)).toEqual(['summary']);
    expect(taskOverlapFields(draft.base, draft, server)).toEqual([]);
    const overlapping = { ...draftFromTask(base), description: 'D3' };
    expect(taskOverlapFields(overlapping.base, overlapping, server)).toEqual(['description']);
  });

  it('считают изменённые и пересекающиеся поля проекта', () => {
    const base = { name: 'Работа', color: '#3b82f6' };
    const form = { name: 'Офис', color: '#16a34a' };
    const server: Project = { id: 'p1', name: 'Офис', color: '#3b82f6', version: 2 };
    expect(projectDirtyFields(base, form)).toEqual(['name', 'color']);
    expect(projectOverlapFields(base, form, server)).toEqual(['name']);
  });
});
