import { describe, expect, it } from 'vitest';
import { flush, makeSnapshot, makeTask } from './support/transport';
import {
  createHarness,
  isBoardRequest,
  makeProject,
  signIn,
  type Harness,
} from './support/harness';
import { draftFromTask } from '../../src/web/board/types';
import type { Task } from '../../src/shared/dto';

async function respondBoard(harness: Harness, tasks: Task[]): Promise<void> {
  harness.transport.take(isBoardRequest).respond(200, makeSnapshot(tasks));
  await flush();
}

describe('DnD и меню статуса', () => {
  it('PATCH содержит version и только status; серверный DTO определяет завершение', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', version: 3, priority: 'MAJOR', projectId: 'p1' });
    await signIn(harness, { tasks: [task], projects: [makeProject({ id: 'p1' })] });

    const promise = harness.controller.changeTaskStatus(task.id, 'DONE');
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.path).toBe('/api/v1/tasks/task-1');
    expect(patch.body).toEqual({ version: 3, status: 'DONE' });

    const updated = makeTask({
      id: 'task-1',
      version: 4,
      priority: 'MAJOR',
      projectId: 'p1',
      status: 'DONE',
      completedAt: '2026-02-01T12:00:00.000Z',
    });
    patch.respond(200, updated);
    await flush();
    // после записи выборка и агрегаты перечитываются
    await respondBoard(harness, [updated]);

    const result = await promise;
    expect(result.status).toBe('updated');
    const stored = harness.state().board.tasks[0];
    expect(stored?.status).toBe('DONE');
    expect(stored?.completedAt).toBe('2026-02-01T12:00:00.000Z');
    expect(stored?.priority).toBe('MAJOR');
    expect(harness.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it('возврат из DONE очищает completedAt по серверному DTO', async () => {
    const harness = createHarness();
    const task = makeTask({
      id: 'done-1',
      status: 'DONE',
      version: 2,
      completedAt: '2026-01-02T10:00:00.000Z',
    });
    await signIn(harness, { tasks: [task] });

    const promise = harness.controller.changeTaskStatus(task.id, 'BACKLOG');
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.body).toEqual({ version: 2, status: 'BACKLOG' });
    const updated = makeTask({ id: 'done-1', status: 'BACKLOG', version: 3, completedAt: null });
    patch.respond(200, updated);
    await flush();
    await respondBoard(harness, [updated]);
    await promise;

    expect(harness.state().board.tasks[0]?.completedAt).toBeNull();
  });

  it('drop в исходный статус и отмена не создают запись', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', status: 'IN_PROGRESS' });
    await signIn(harness, { tasks: [task] });
    const before = harness.transport.requests.length;

    const result = await harness.controller.changeTaskStatus(task.id, 'IN_PROGRESS');
    expect(result).toEqual({ status: 'noop' });
    expect(harness.transport.requests).toHaveLength(before);
  });

  it('двойная отправка статуса не делает второй PATCH', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });

    const first = harness.controller.changeTaskStatus(task.id, 'DONE');
    const second = harness.controller.changeTaskStatus(task.id, 'IN_PROGRESS');
    expect(await second).toEqual({ status: 'in_flight' });

    harness.transport.take((request) => request.method === 'PATCH').respond(200, {
      ...task,
      status: 'DONE',
      version: 2,
      completedAt: '2026-02-01T12:00:00.000Z',
    });
    await flush();
    await respondBoard(harness, []);
    await first;
    expect(harness.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });
});

describe('восстановление после конфликтов и сбоев', () => {
  it('409 перечитывает задачу и выборку, показывает актуальные поля и не повторяет PATCH', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', version: 1, summary: 'старое' });
    await signIn(harness, { tasks: [task] });

    const promise = harness.controller.changeTaskStatus(task.id, 'IN_PROGRESS');
    harness.transport
      .take((request) => request.method === 'PATCH')
      .respond(409, { error: { code: 'VERSION_CONFLICT', message: 'Версия устарела' } });
    await flush();

    const fresh = makeTask({ id: 'task-1', version: 6, summary: 'новое с другого устройства' });
    harness.transport
      .take((request) => request.method === 'GET' && request.path === '/api/v1/tasks/task-1')
      .respond(200, fresh);
    await flush();
    await respondBoard(harness, [fresh]);

    const result = await promise;
    expect(result.status).toBe('conflict');
    expect(harness.state().conflictTaskId).toBe('task-1');
    expect(harness.state().board.tasks[0]?.version).toBe(6);
    expect(harness.state().board.tasks[0]?.summary).toBe('новое с другого устройства');
    expect(harness.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it('404 снимает задачу и не повторяет запись', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });

    const promise = harness.controller.changeTaskStatus(task.id, 'DONE');
    harness.transport
      .take((request) => request.method === 'PATCH')
      .respond(404, { error: { code: 'NOT_FOUND', message: 'Задача не найдена' } });
    await flush();
    await respondBoard(harness, []);

    const result = await promise;
    expect(result.status).toBe('not_found');
    expect(harness.state().board.tasks).toEqual([]);
    expect(harness.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it('сетевая ошибка: перечитывает сервер один раз и не повторяет мутацию', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', version: 1 });
    await signIn(harness, { tasks: [task] });

    const promise = harness.controller.changeTaskStatus(task.id, 'DONE');
    harness.transport.take((request) => request.method === 'PATCH').fail();
    await flush();

    const server = makeTask({ id: 'task-1', version: 2 });
    harness.transport
      .take((request) => request.method === 'GET' && request.path === '/api/v1/tasks/task-1')
      .respond(200, server);
    await flush();
    await respondBoard(harness, [server]);

    const result = await promise;
    expect(result.status).toBe('unknown');
    expect(harness.state().board.tasks[0]?.status).toBe('BACKLOG');
    expect(harness.state().notices.some((notice) => notice.needsRefresh)).toBe(false);
    expect(harness.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it('недоступный сервер после сбоя даёт неопределённость и способ обновить', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });

    const promise = harness.controller.changeTaskStatus(task.id, 'DONE');
    harness.transport.take((request) => request.method === 'PATCH').fail();
    await flush();
    harness.transport
      .take((request) => request.method === 'GET' && request.path === '/api/v1/tasks/task-1')
      .fail();
    await flush();
    harness.transport.take(isBoardRequest).fail();
    await flush();

    const result = await promise;
    expect(result.status).toBe('unknown');
    expect(harness.state().unknownWriteTaskId).toBe('task-1');
    expect(harness.state().offline).toBe(true);
    expect(harness.state().notices.some((notice) => notice.needsRefresh)).toBe(true);
    expect(harness.transport.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);

    const refresh = harness.controller.refresh();
    harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, { projects: [] });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([task]));
    await refresh;
    expect(harness.state().unknownWriteTaskId).toBeNull();
  });

  it('401 при записи завершает сессию без ложного успеха', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });

    const promise = harness.controller.changeTaskStatus(task.id, 'DONE');
    harness.transport
      .take((request) => request.method === 'PATCH')
      .respond(401, { error: { code: 'UNAUTHENTICATED' } });
    const result = await promise;

    expect(result.status).toBe('unauthorized');
    expect(harness.state().session).toBe('expired');
    expect(harness.state().board.tasks).toEqual([]);
  });
});

describe('редактор задачи', () => {
  it('PATCH содержит только изменённые поля и version', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', version: 2, summary: 'Старое', description: 'Описание' });
    await signIn(harness, { tasks: [task] });

    const draft = { ...draftFromTask(task), summary: 'Новое', status: 'IN_PROGRESS' as const };
    const promise = harness.controller.saveTask(task.id, draft);
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.body).toEqual({ version: 2, summary: 'Новое', status: 'IN_PROGRESS' });

    const updated = makeTask({
      id: 'task-1',
      version: 3,
      summary: 'Новое',
      description: 'Описание',
      status: 'IN_PROGRESS',
    });
    patch.respond(200, updated);
    await flush();
    await respondBoard(harness, [updated]);
    const result = await promise;

    expect(result.status).toBe('updated');
    expect(harness.state().drafts['task-1']).toBeUndefined();
  });

  it('снятие проекта отправляет projectId: null, отсутствие изменений не пишет', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', projectId: 'p1' });
    await signIn(harness, { tasks: [task], projects: [makeProject({ id: 'p1' })] });

    const unchanged = await harness.controller.saveTask(task.id, draftFromTask(task));
    expect(unchanged).toEqual({ status: 'unchanged' });
    expect(harness.findRequests((request) => request.method === 'PATCH')).toHaveLength(0);

    const promise = harness.controller.saveTask(task.id, {
      ...draftFromTask(task),
      projectId: null,
    });
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.body).toEqual({ version: 1, projectId: null });
    patch.respond(200, makeTask({ id: 'task-1', projectId: null, version: 2 }));
    await flush();
    await respondBoard(harness, [makeTask({ id: 'task-1', projectId: null, version: 2 })]);
    await promise;
    expect(harness.state().board.tasks[0]?.projectId).toBeNull();
  });

  it('409 сохраняет черновик, обновляет версию и разрешает повтор явным действием', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', version: 1, summary: 'Старое' });
    await signIn(harness, { tasks: [task] });

    const draft = { ...draftFromTask(task), summary: 'Мой текст' };
    const promise = harness.controller.saveTask(task.id, draft);
    harness.transport
      .take((request) => request.method === 'PATCH')
      .respond(409, { error: { code: 'VERSION_CONFLICT' } });
    await flush();

    const server = makeTask({ id: 'task-1', version: 7, summary: 'Правка в другой вкладке' });
    harness.transport
      .take((request) => request.method === 'GET' && request.path === '/api/v1/tasks/task-1')
      .respond(200, server);
    await flush();
    await respondBoard(harness, [server]);

    const result = await promise;
    expect(result.status).toBe('conflict');
    const storedDraft = harness.controller.getDraft('task-1');
    expect(storedDraft?.summary).toBe('Мой текст');
    expect(storedDraft?.version).toBe(7);
    expect(harness.state().conflictTaskId).toBe('task-1');

    const retry = harness.controller.saveTask('task-1', storedDraft!);
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.body).toEqual({ version: 7, summary: 'Мой текст' });
    const applied = makeTask({ id: 'task-1', version: 8, summary: 'Мой текст' });
    patch.respond(200, applied);
    await flush();
    await respondBoard(harness, [applied]);
    const retryResult = await retry;

    expect(retryResult.status).toBe('updated');
    expect(harness.controller.getDraft('task-1')).toBeNull();
    expect(harness.state().conflictTaskId).toBeNull();
  });

  it('двойная отправка сохранения отправляет один PATCH', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });

    const draft = { ...draftFromTask(task), summary: 'Новое' };
    const first = harness.controller.saveTask(task.id, draft);
    const second = harness.controller.saveTask(task.id, draft);
    expect(await second).toEqual({ status: 'in_flight' });

    harness.transport.take((request) => request.method === 'PATCH').respond(200, {
      ...makeTask({ id: 'task-1', version: 2, summary: 'Новое' }),
    });
    await flush();
    await respondBoard(harness, [makeTask({ id: 'task-1', version: 2, summary: 'Новое' })]);
    await first;
    expect(harness.findRequests((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it('пустой Summary отклоняется без запроса', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });
    const result = await harness.controller.saveTask(task.id, {
      ...draftFromTask(task),
      summary: '   ',
    });
    expect(result.status).toBe('invalid');
    expect(harness.findRequests((request) => request.method === 'PATCH')).toHaveLength(0);
  });

  it('удаление использует If-Match с текущей версией и перечитывает доску', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', version: 9 });
    await signIn(harness, { tasks: [task] });

    const promise = harness.controller.deleteTask(task.id);
    const request = harness.transport.take((item) => item.method === 'DELETE');
    expect(request.headers['If-Match']).toBe('"9"');
    request.respond(204);
    await flush();
    await respondBoard(harness, []);

    expect((await promise).status).toBe('deleted');
    expect(harness.state().board.tasks).toEqual([]);
  });

  it('409 при удалении перечитывает актуальную версию и не удаляет задачу', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', version: 1 });
    await signIn(harness, { tasks: [task] });

    const promise = harness.controller.deleteTask(task.id);
    harness.transport
      .take((item) => item.method === 'DELETE')
      .respond(409, { error: { code: 'VERSION_CONFLICT' } });
    await flush();
    const server = makeTask({ id: 'task-1', version: 2 });
    harness.transport
      .take((item) => item.method === 'GET' && item.path === '/api/v1/tasks/task-1')
      .respond(200, server);
    await flush();
    await respondBoard(harness, [server]);

    expect((await promise).status).toBe('conflict');
    expect(harness.state().board.tasks).toHaveLength(1);
    expect(harness.findRequests((item) => item.method === 'DELETE')).toHaveLength(1);
  });
});

describe('быстрое создание', () => {
  it('отправляет только Summary, сервер задаёт BACKLOG/NORMAL, затем обновляет выборку', async () => {
    const harness = createHarness();
    await signIn(harness);

    const promise = harness.controller.quickCreate('  Позвонить клиенту  ');
    const post = harness.transport.take((request) => request.method === 'POST');
    expect(post.path).toBe('/api/v1/tasks');
    expect(post.body).toEqual({ summary: 'Позвонить клиенту' });

    const created = makeTask({ id: 'new-1', summary: 'Позвонить клиенту', key: 'TSK-007' });
    post.respond(201, created);
    await flush();
    await respondBoard(harness, [created]);

    const result = await promise;
    expect(result).toEqual({ status: 'created', task: created });
    expect(harness.state().pending).toEqual({});
    expect(harness.state().notices.some((notice) => notice.kind === 'success')).toBe(true);
  });

  it('наследует конкретный проект и не наследует общие фильтры', async () => {
    const harness = createHarness();
    await signIn(harness, { projects: [makeProject({ id: 'p1' })] });

    harness.controller.selectProject({ kind: 'project', id: 'p1' });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();

    const promise = harness.controller.quickCreate('В проекте');
    const post = harness.transport.take((request) => request.method === 'POST');
    expect(post.body).toEqual({ summary: 'В проекте', projectId: 'p1' });
    post.respond(201, makeTask({ id: 'new-1' }));
    await flush();
    await respondBoard(harness, []);
    await promise;

    harness.controller.selectProject({ kind: 'none' });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();
    const withoutProject = harness.controller.quickCreate('Без проекта');
    const second = harness.transport.take((request) => request.method === 'POST');
    expect(second.body).toEqual({ summary: 'Без проекта' });
    second.respond(201, makeTask({ id: 'new-2' }));
    await flush();
    await respondBoard(harness, []);
    await withoutProject;
  });

  it('пустой и пробельный ввод не создают задачу', async () => {
    const harness = createHarness();
    await signIn(harness);
    expect((await harness.controller.quickCreate('   ')).status).toBe('invalid');
    expect(harness.findRequests((request) => request.method === 'POST')).toHaveLength(0);
  });

  it('двойная отправка не создаёт вторую задачу', async () => {
    const harness = createHarness();
    await signIn(harness);

    const first = harness.controller.quickCreate('Первая');
    expect(await harness.controller.quickCreate('Вторая')).toEqual({ status: 'in_flight' });
    harness.transport.take((request) => request.method === 'POST').respond(201, makeTask({ id: 'new-1' }));
    await flush();
    await respondBoard(harness, []);
    await first;
    expect(harness.findRequests((request) => request.method === 'POST')).toHaveLength(1);
  });

  it('400 не даёт ложного успеха и сохраняет возможность повтора', async () => {
    const harness = createHarness();
    await signIn(harness);

    const promise = harness.controller.quickCreate('Текст');
    harness.transport
      .take((request) => request.method === 'POST')
      .respond(400, { error: { code: 'VALIDATION_ERROR', message: 'Некорректные поля' } });
    const result = await promise;

    expect(result.status).toBe('error');
    expect(harness.state().notices.some((notice) => notice.kind === 'error')).toBe(true);
    expect(harness.state().pending).toEqual({});
    expect(harness.state().board.tasks).toEqual([]);
  });

  it('сетевой сбой создания не повторяется автоматически и помечает неизвестный результат', async () => {
    const harness = createHarness();
    await signIn(harness);

    const promise = harness.controller.quickCreate('Текст');
    harness.transport.take((request) => request.method === 'POST').fail();
    await flush();
    await respondBoard(harness, []);
    const result = await promise;

    expect(result.status).toBe('unknown');
    expect(harness.state().unknownWriteTaskId).toBe('new');
    expect(harness.findRequests((request) => request.method === 'POST')).toHaveLength(1);
    expect(harness.state().notices.some((notice) => notice.needsRefresh)).toBe(true);
  });
});

describe('проекты', () => {
  it('создание добавляет проект и возвращает серверный цвет', async () => {
    const harness = createHarness();
    await signIn(harness);

    const promise = harness.controller.createProject('  Дом  ');
    const post = harness.transport.take((request) => request.method === 'POST');
    expect(post.path).toBe('/api/v1/projects');
    expect(post.body).toEqual({ name: 'Дом' });
    const created = makeProject({ id: 'p2', name: 'Дом', color: '#16a34a' });
    post.respond(201, created);
    const result = await promise;

    expect(result).toEqual({ status: 'created', project: created });
    expect(harness.state().projects.map((project) => project.name)).toContain('Дом');
  });

  it('409 PROJECT_NAME_CONFLICT сохраняет ввод и сообщает о конфликте имени', async () => {
    const harness = createHarness();
    await signIn(harness, { projects: [makeProject({ name: 'Работа' })] });

    const promise = harness.controller.createProject('работа');
    harness.transport
      .take((request) => request.method === 'POST')
      .respond(409, { error: { code: 'PROJECT_NAME_CONFLICT', message: 'Проект существует' } });
    const result = await promise;

    expect(result.status).toBe('name_conflict');
    expect(harness.state().projects).toHaveLength(1);
    expect(harness.state().notices.some((notice) => notice.kind === 'error')).toBe(true);
  });

  it('переименование шлёт version и изменённые поля', async () => {
    const harness = createHarness();
    const project = makeProject({ id: 'p1', name: 'Работа', color: '#3b82f6', version: 2 });
    await signIn(harness, { projects: [project] });

    const promise = harness.controller.updateProject(
      'p1',
      { name: 'Офис', color: '#16a34a' },
      { name: 'Работа', color: '#3b82f6', version: 2 },
    );
    const patch = harness.transport.take((request) => request.method === 'PATCH');
    expect(patch.path).toBe('/api/v1/projects/p1');
    expect(patch.body).toEqual({ version: 2, name: 'Офис', color: '#16a34a' });
    const updated = { ...project, name: 'Офис', color: '#16a34a', version: 3 };
    patch.respond(200, updated);
    await flush();
    await respondBoard(harness, []);
    await promise;

    expect(harness.state().projects[0]?.name).toBe('Офис');
  });

  it('удаление текущего фильтра переключает на «Все задачи» и перечитывает задачи', async () => {
    const harness = createHarness();
    const project = makeProject({ id: 'p1' });
    const task = makeTask({ id: 'task-1', projectId: 'p1', version: 2 });
    await signIn(harness, { projects: [project], tasks: [task] });
    harness.controller.selectProject({ kind: 'project', id: 'p1' });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([task]));
    await flush();

    const promise = harness.controller.deleteProject('p1');
    const request = harness.transport.take((item) => item.method === 'DELETE');
    expect(request.headers['If-Match']).toBe('"1"');
    request.respond(204);
    await flush();
    // задачи перечитываются с новыми версиями
    const detached = makeTask({ id: 'task-1', projectId: null, version: 3 });
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([detached]));
    await flush();
    harness.transport.take((item) => item.method === 'GET' && item.path === '/api/v1/projects').respond(200, {
      projects: [],
    });

    const result = await promise;
    expect(result.status).toBe('deleted');
    expect(harness.state().filter).toEqual({ kind: 'all' });
    expect(harness.state().projects).toEqual([]);
    expect(harness.state().board.tasks[0]?.projectId).toBeNull();
    expect(harness.state().notices.some((notice) => notice.message.includes('задачи сохранены'))).toBe(true);
  });

  it('частичный успех: созданный проект остаётся доступным, если задача не сохранилась', async () => {
    const harness = createHarness();
    await signIn(harness);

    const projectPromise = harness.controller.createProject('Новый');
    const projectPost = harness.transport.take((request) => request.method === 'POST');
    const project = makeProject({ id: 'p9', name: 'Новый' });
    projectPost.respond(201, project);
    await projectPromise;
    expect(harness.state().projects.map((item) => item.id)).toContain('p9');

    const createPromise = harness.controller.createTask({ summary: 'Задача', projectId: 'p9' });
    harness.transport.take((request) => request.method === 'POST' && request.path === '/api/v1/tasks').fail();
    await flush();
    await respondBoard(harness, []);
    const result = await createPromise;

    expect(result.status).toBe('unknown');
    expect(harness.state().projects.map((item) => item.id)).toContain('p9');

    const retry = harness.controller.createTask({ summary: 'Задача', projectId: 'p9' });
    const retryPost = harness.transport.take(
      (request) => request.method === 'POST' && request.path === '/api/v1/tasks',
    );
    expect(retryPost.body).toEqual({ summary: 'Задача', projectId: 'p9' });
    retryPost.respond(201, makeTask({ id: 'new-1', projectId: 'p9' }));
    await flush();
    await respondBoard(harness, []);
    expect((await retry).status).toBe('created');
  });
});
