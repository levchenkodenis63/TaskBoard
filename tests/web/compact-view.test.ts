import { describe, expect, it } from 'vitest';
import type { RecordedRequest } from './support/transport';
import { flush, makeSnapshot, makeTask } from './support/transport';
import {
  createHarness,
  createMemoryStorage,
  isBoardRequest,
  makeProject,
  signIn,
} from './support/harness';
import { loadUiSettings, uiSettingsKey } from '../../src/web/board/settings';
import { quickStatusAction, statusMatchCounts } from '../../src/web/board/model';
import { ALL_TASKS_FILTER } from '../../src/web/board/types';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';

function queryOf(request: RecordedRequest): URLSearchParams {
  return new URLSearchParams(request.path.split('?')[1] ?? '');
}

function storageWithFilter(): ReturnType<typeof createMemoryStorage> {
  return createMemoryStorage({
    [uiSettingsKey('user-1')]: JSON.stringify({
      collapsed: { 'DONE:LOW': true },
      period: '30d',
      projectFilter: PROJECT_ID,
    }),
  });
}

/** Вход, при котором сохранённый фильтр ждёт подтверждения списком проектов. */
async function startWithPendingFilter(
  harness: ReturnType<typeof createHarness>,
): Promise<RecordedRequest> {
  // start() ждёт подтверждения списка проектов: запрос доски появится позже.
  void harness.controller.start();
  harness.transport
    .take((request) => request.path === '/api/v1/me')
    .respond(200, { user: { id: 'user-1' } });
  await flush();
  expect(harness.state().restoredFilterPending).toBe(true);
  return harness.transport.take((request) => request.path === '/api/v1/projects');
}

describe('AC-15: сохранённый фильтр проекта', () => {
  it('активируется только после подтверждения в списке своих проектов', async () => {
    const harness = createHarness({ storage: storageWithFilter() });
    const projects = await startWithPendingFilter(harness);

    expect(harness.state().filter).toEqual({ kind: 'project', id: PROJECT_ID });
    // До подтверждения списка доска не запрашивается: нет чужих данных.
    expect(harness.transport.find(isBoardRequest)).toBeUndefined();

    projects.respond(200, { projects: [makeProject({ id: PROJECT_ID })] });
    await flush();

    const board = harness.transport.take(isBoardRequest);
    expect(queryOf(board).get('projectId')).toBe(PROJECT_ID);
    expect(harness.state().restoredFilterPending).toBe(false);
    expect(harness.state().settings.period).toBe('30d');
    board.respond(200, makeSnapshot([]));
    await flush();
  });

  it('удалённый проект переключает на «Все задачи» и сохраняет это на диске', async () => {
    const storage = storageWithFilter();
    const harness = createHarness({ storage });
    const projects = await startWithPendingFilter(harness);

    projects.respond(200, { projects: [] });
    await flush();

    const board = harness.transport.take(isBoardRequest);
    expect(queryOf(board).get('projectId')).toBeNull();
    expect(harness.state().filter).toEqual(ALL_TASKS_FILTER);
    expect(harness.state().restoredFilterPending).toBe(false);
    expect(
      harness.state().notices.some((notice) => notice.message.includes('больше не существует')),
    ).toBe(true);
    expect(loadUiSettings(storage, 'user-1').projectFilter).toEqual(ALL_TASKS_FILTER);
    board.respond(200, makeSnapshot([]));
    await flush();
  });

  it('сетевой сбой сохраняет фильтр и даёт повторить проверку', async () => {
    const harness = createHarness({ storage: storageWithFilter() });
    const projects = await startWithPendingFilter(harness);
    projects.fail();
    await flush();

    expect(harness.state().projectsStatus).toBe('error');
    expect(harness.state().restoredFilterPending).toBe(true);
    expect(harness.state().filter).toEqual({ kind: 'project', id: PROJECT_ID });
    expect(harness.transport.find(isBoardRequest)).toBeUndefined();

    const retry = harness.controller.retryRestoredFilter();
    harness.transport
      .take((request) => request.path === '/api/v1/projects')
      .respond(200, { projects: [makeProject({ id: PROJECT_ID })] });
    await retry;

    const board = harness.transport.take(isBoardRequest);
    expect(queryOf(board).get('projectId')).toBe(PROJECT_ID);
    expect(harness.state().restoredFilterPending).toBe(false);
    board.respond(200, makeSnapshot([]));
    await flush();
  });

  it('401 при проверке фильтра завершает сессию без запроса доски', async () => {
    const harness = createHarness({ storage: storageWithFilter() });
    const projects = await startWithPendingFilter(harness);
    projects.respond(401, { error: { code: 'UNAUTHENTICATED' } });
    await flush();

    expect(harness.state().session).toBe('expired');
    expect(harness.transport.find(isBoardRequest)).toBeUndefined();
    expect(harness.state().filter).toEqual(ALL_TASKS_FILTER);
    expect(harness.state().restoredFilterPending).toBe(false);
  });
});

describe('AC-15: приватные настройки устройства', () => {
  it('тема, вид и статус Compact переживают перезагрузку для того же user.id', async () => {
    const harness = createHarness();
    await signIn(harness, { userId: 'user-1' });

    harness.controller.setTheme('dark');
    harness.controller.setView('compact');
    harness.controller.setCompactStatus('DONE');

    const restored = createHarness({ storage: harness.storage });
    await signIn(restored, { userId: 'user-1' });

    expect(restored.state().settings.theme).toBe('dark');
    expect(restored.state().settings.view).toBe('compact');
    expect(restored.state().settings.compactStatus).toBe('DONE');
  });

  it('другой владелец не получает фильтр и вид прошлого пользователя', async () => {
    const storage = createMemoryStorage();
    const first = createHarness({ storage });
    await signIn(first, { userId: 'user-1', projects: [makeProject({ id: PROJECT_ID })] });

    first.controller.selectProject({ kind: 'project', id: PROJECT_ID });
    first.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();
    first.controller.setView('compact');

    expect(loadUiSettings(storage, 'user-1').projectFilter).toEqual({
      kind: 'project',
      id: PROJECT_ID,
    });

    const second = createHarness({ storage });
    await signIn(second, { userId: 'user-2' });

    expect(second.state().filter).toEqual(ALL_TASKS_FILTER);
    expect(second.state().settings.view).toBe('auto');
    expect(second.state().restoredFilterPending).toBe(false);
  });

  it('выход очищает настройки и фильтр в памяти, не стирая их на устройстве', async () => {
    const harness = createHarness();
    await signIn(harness, { userId: 'user-1' });
    harness.controller.setTheme('light');

    const logout = harness.controller.logout();
    harness.transport
      .take((request) => request.method === 'POST' && request.path === '/api/v1/auth/logout')
      .respond(204);
    await logout;

    expect(harness.state().settings.theme).toBe('system');
    expect(loadUiSettings(harness.storage, 'user-1').theme).toBe('light');
  });
});

describe('AC-12: Compact на общем состоянии доски', () => {
  it('быстрый переход меняет только статус через общий контроллер', async () => {
    const harness = createHarness();
    const done = makeTask({ id: 'task-done', status: 'DONE', priority: 'MAJOR', version: 4 });
    await signIn(harness, { tasks: [done] });

    const pending = harness.controller.changeTaskStatus(done.id, 'BACKLOG');
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(queryOf(patch)).toEqual(new URLSearchParams());
    expect(patch.body).toEqual({ version: 4, status: 'BACKLOG' });
    patch.respond(200, { ...done, status: 'BACKLOG', version: 5 });
    await flush();
    // Обновление доски после записи — отдельное чтение, ответ выдаётся вручную.
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();
    expect((await pending).status).toBe('updated');
  });

  it('следующая порция доступна, даже если страница содержит только другие статусы', async () => {
    const harness = createHarness();
    const backlog = makeTask({ id: 'task-backlog', status: 'BACKLOG' });
    await signIn(harness, {
      tasks: [backlog],
      snapshot: { nextCursor: 'cursor-2', matched: 2 },
    });

    harness.controller.setCompactStatus('DONE');
    expect(harness.state().board.nextCursor).toBe('cursor-2');

    const more = harness.controller.loadMoreBoard();
    const request = harness.transport.take(
      (item) => item.path.startsWith('/api/v1/tasks?') && item.path.includes('cursor-2'),
    );
    const done = makeTask({ id: 'task-done', status: 'DONE' });
    request.respond(200, makeSnapshot([done], { nextCursor: null, matched: 2 }));
    await more;

    expect(harness.state().board.tasks.map((task) => task.status)).toEqual([
      'BACKLOG',
      'DONE',
    ]);
    expect(harness.state().board.nextCursor).toBeNull();
  });

  it('свёрнутость групп общая для Board и Compact по ключу status:priority', async () => {
    const harness = createHarness();
    await signIn(harness, { userId: 'user-1' });

    harness.controller.toggleGroup('DONE', 'LOW');
    expect(harness.controller.isCollapsed('DONE', 'LOW')).toBe(true);
    expect(harness.state().settings.collapsed).toEqual({ 'DONE:LOW': true });
    expect(loadUiSettings(harness.storage, 'user-1').collapsed).toEqual({ 'DONE:LOW': true });
  });

  it('счётчики Compact берутся из серверного снимка и не дублируют запросы', async () => {
    const harness = createHarness();
    const tasks = [
      makeTask({ id: 'a', status: 'IN_PROGRESS', priority: 'NORMAL' }),
      makeTask({ id: 'b', status: 'BACKLOG', priority: 'LOW' }),
    ];
    await signIn(harness, { tasks });

    const requestsBefore = harness.transport.requests.length;
    harness.controller.setCompactStatus('DONE');
    harness.controller.setCompactStatus('IN_PROGRESS');
    expect(harness.transport.requests.length).toBe(requestsBefore);
    expect(harness.state().board.counts).toEqual({ BACKLOG: 1, IN_PROGRESS: 1, DONE: 0 });
  });
});

describe('чистые помощники Compact View', () => {
  it('быстрый переход: BACKLOG → в работу, IN_PROGRESS → завершить, DONE → вернуть', () => {
    expect(quickStatusAction('BACKLOG')).toEqual({ label: 'В работу', status: 'IN_PROGRESS' });
    expect(quickStatusAction('IN_PROGRESS')).toEqual({ label: 'Завершить', status: 'DONE' });
    expect(quickStatusAction('DONE')).toEqual({ label: 'Вернуть в работу', status: 'BACKLOG' });
  });

  it('совпадения поиска считаются по статусам отдельно от общих счётчиков', () => {
    const tasks = [
      makeTask({ status: 'BACKLOG' }),
      makeTask({ status: 'DONE' }),
      makeTask({ status: 'DONE' }),
    ];
    expect(statusMatchCounts(tasks)).toEqual({ BACKLOG: 1, IN_PROGRESS: 0, DONE: 2 });
  });
});

describe('AC-15: поиск до подтверждения сохранённого фильтра', () => {
  it('ждёт подтверждения списка и выполняет актуальный запрос с проектом', async () => {
    const harness = createHarness({ storage: storageWithFilter() });
    const projects = await startWithPendingFilter(harness);

    await harness.controller.submitSearch('release');
    expect(harness.state().query).toBe('release');
    expect(harness.state().restoredFilterPending).toBe(true);
    expect(harness.state().board.status).toBe('idle');
    // До подтверждения списка проектов GET задач не отправляется.
    expect(harness.transport.find(isBoardRequest)).toBeUndefined();

    projects.respond(200, { projects: [makeProject({ id: PROJECT_ID })] });
    await flush();

    const board = harness.transport.take(isBoardRequest);
    expect(queryOf(board).get('projectId')).toBe(PROJECT_ID);
    expect(queryOf(board).get('q')).toBe('release');
    expect(harness.findRequests(isBoardRequest)).toHaveLength(1);
    board.respond(200, makeSnapshot([]));
    await flush();
    expect(harness.state().board.status).toBe('ready');
    expect(harness.state().restoredFilterPending).toBe(false);
  });

  it('после временного сбоя повтор применяет последний поисковый запрос', async () => {
    const harness = createHarness({ storage: storageWithFilter() });
    const projects = await startWithPendingFilter(harness);
    projects.fail();
    await flush();
    expect(harness.state().restoredFilterPending).toBe(true);
    expect(harness.state().projectsStatus).toBe('error');

    await harness.controller.submitSearch('старый запрос');
    await harness.controller.submitSearch('новый запрос');
    expect(harness.transport.find(isBoardRequest)).toBeUndefined();

    const retry = harness.controller.retryRestoredFilter();
    harness.transport
      .take((request) => request.path === '/api/v1/projects')
      .respond(200, { projects: [makeProject({ id: PROJECT_ID })] });
    await retry;

    const board = harness.transport.take(isBoardRequest);
    expect(queryOf(board).get('q')).toBe('новый запрос');
    expect(queryOf(board).get('projectId')).toBe(PROJECT_ID);
    expect(harness.findRequests(isBoardRequest)).toHaveLength(1);
    board.respond(200, makeSnapshot([]));
    await flush();
  });

  it('удалённый проект переводит поиск на «Все задачи»', async () => {
    const harness = createHarness({ storage: storageWithFilter() });
    const projects = await startWithPendingFilter(harness);

    await harness.controller.submitSearch('release');
    expect(harness.transport.find(isBoardRequest)).toBeUndefined();

    projects.respond(200, { projects: [] });
    await flush();

    const board = harness.transport.take(isBoardRequest);
    expect(queryOf(board).get('projectId')).toBeNull();
    expect(queryOf(board).get('q')).toBe('release');
    expect(harness.state().filter).toEqual(ALL_TASKS_FILTER);
    expect(harness.findRequests(isBoardRequest)).toHaveLength(1);
    board.respond(200, makeSnapshot([]));
    await flush();
  });

  it('задержанный ответ списка после выхода не возобновляет поиск', async () => {
    const harness = createHarness({ storage: storageWithFilter() });
    const projects = await startWithPendingFilter(harness);
    await harness.controller.submitSearch('release');

    const logout = harness.controller.logout();
    harness.transport
      .take((request) => request.method === 'POST' && request.path === '/api/v1/auth/logout')
      .respond(204);
    await logout;

    projects.respond(200, { projects: [makeProject({ id: PROJECT_ID })] });
    await flush();

    expect(harness.state().session).toBe('anonymous');
    expect(harness.state().query).toBe('');
    expect(harness.transport.find(isBoardRequest)).toBeUndefined();
  });

  it('поиск и фильтр не переносятся в сессию другого владельца после 401', async () => {
    const harness = createHarness({ storage: storageWithFilter() });
    const projects = await startWithPendingFilter(harness);
    await harness.controller.submitSearch('release');
    projects.respond(401, { error: { code: 'UNAUTHENTICATED' } });
    await flush();

    expect(harness.state().session).toBe('expired');
    expect(harness.transport.find(isBoardRequest)).toBeUndefined();

    const restart = harness.controller.retrySession();
    harness.transport
      .take((request) => request.path === '/api/v1/me')
      .respond(200, { user: { id: 'user-2' } });
    await restart;
    await flush();

    harness.transport
      .take((request) => request.path === '/api/v1/projects')
      .respond(200, { projects: [] });
    const board = harness.transport.take(isBoardRequest);
    expect(queryOf(board).get('q')).toBeNull();
    expect(queryOf(board).get('projectId')).toBeNull();
    board.respond(200, makeSnapshot([]));
    await flush();

    expect(harness.state().query).toBe('');
    expect(harness.state().restoredFilterPending).toBe(false);
  });
});
