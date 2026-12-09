import { describe, expect, it } from 'vitest';
import type { RecordedRequest } from './support/transport';
import { flush, makeSnapshot, makeTask } from './support/transport';
import {
  createHarness,
  createMemoryStorage,
  isBoardRequest,
  isHistoryRequest,
  makeProject,
  signIn,
} from './support/harness';
import { ALL_TASKS_FILTER, draftFromTask } from '../../src/web/board/types';
import { uiSettingsKey } from '../../src/web/board/settings';
import { defaultUiSettings } from '../../src/web/board/settings';

function queryOf(request: RecordedRequest): URLSearchParams {
  return new URLSearchParams(request.path.split('?')[1] ?? '');
}

describe('сессия и первая загрузка', () => {
  it('после /me загружает проекты и доску с серверными агрегатами', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1', status: 'BACKLOG', priority: 'MAJOR' });
    await signIn(harness, {
      tasks: [task],
      projects: [makeProject()],
      snapshot: { matched: 7, hiddenDone: 3, nextCursor: 'cursor-1' },
    });

    const state = harness.state();
    expect(state.session).toBe('ready');
    expect(state.userId).toBe('user-1');
    expect(state.projects).toHaveLength(1);
    expect(state.board.tasks).toHaveLength(1);
    expect(state.board.counts).toEqual({ BACKLOG: 1, IN_PROGRESS: 0, DONE: 0 });
    expect(state.board.groupCounts.BACKLOG.MAJOR).toBe(1);
    expect(state.board.matched).toBe(7);
    expect(state.board.hiddenDone).toBe(3);
    expect(state.board.nextCursor).toBe('cursor-1');
    expect(state.settings).toEqual(defaultUiSettings());
  });

  it('401 на /me даёт анонимную сессию без приватных данных', async () => {
    const harness = createHarness();
    const promise = harness.controller.start();
    harness.transport.take().respond(401, { error: { code: 'UNAUTHENTICATED' } });
    await promise;
    expect(harness.state().session).toBe('anonymous');
    expect(harness.state().board.tasks).toEqual([]);
  });

  it('сетевой сбой /me даёт состояние ошибки с повтором', async () => {
    const harness = createHarness();
    const promise = harness.controller.start();
    harness.transport.take().fail();
    await promise;
    expect(harness.state().session).toBe('error');
    expect(harness.state().sessionMessage).toContain('соединения');
  });
});

describe('фильтры проектов и период', () => {
  it('три фильтра проекта уходят в параметрах запроса', async () => {
    const harness = createHarness();
    await signIn(harness);

    harness.controller.selectProject({ kind: 'none' });
    const none = harness.transport.take(isBoardRequest);
    expect(queryOf(none).get('projectId')).toBe('none');
    none.respond(200, makeSnapshot([]));
    await flush();

    harness.controller.selectProject({ kind: 'project', id: 'p1' });
    const project = harness.transport.take(isBoardRequest);
    expect(queryOf(project).get('projectId')).toBe('p1');
    project.respond(200, makeSnapshot([]));
    await flush();

    harness.controller.selectProject(ALL_TASKS_FILTER);
    const all = harness.transport.take(isBoardRequest);
    expect(queryOf(all).has('projectId')).toBe(false);
    all.respond(200, makeSnapshot([]));
    await flush();
  });

  it('период today передаёт IANA-зону и сохраняется по пользователю', async () => {
    const harness = createHarness();
    await signIn(harness);

    harness.controller.setPeriod('today');
    const request = harness.transport.take(isBoardRequest);
    expect(queryOf(request).get('period')).toBe('today');
    expect(queryOf(request).get('tz')).toBe('Europe/Moscow');
    request.respond(200, makeSnapshot([]));
    await flush();

    const raw = harness.storage.getItem(uiSettingsKey('user-1'));
    expect(raw).toContain('"period":"today"');

    harness.controller.setPeriod('all');
    const all = harness.transport.take(isBoardRequest);
    expect(queryOf(all).get('period')).toBe('all');
    expect(queryOf(all).has('tz')).toBe(false);
    all.respond(200, makeSnapshot([]));
    await flush();
  });
});

describe('поиск', () => {
  it('debounce отправляет q на сервер и показывает matched отдельно от счётчиков', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });

    harness.controller.setSearchInput('  Ёлка ');
    expect(harness.scheduled).toHaveLength(1);
    expect(harness.findRequests(isBoardRequest)).toHaveLength(1);

    harness.scheduled[0]?.();
    const request = harness.transport.take(isBoardRequest);
    expect(queryOf(request).get('q')).toBe('Ёлка');
    expect(queryOf(request).get('view')).toBe('board');
    request.respond(
      200,
      makeSnapshot([task], {
        matched: 5,
        counts: { BACKLOG: 4, IN_PROGRESS: 1, DONE: 9 },
        hiddenDone: 2,
      }),
    );
    await flush();

    const state = harness.state();
    expect(state.query).toBe('Ёлка');
    expect(state.searchPending).toBe(false);
    expect(state.board.matched).toBe(5);
    expect(state.board.counts.DONE).toBe(9);
    expect(state.board.hiddenDone).toBe(2);
    expect(state.history.expanded).toBe(false);
  });

  it('повтор того же запроса и очистка не создают лишних выборок', async () => {
    const harness = createHarness();
    await signIn(harness);

    const search = harness.controller.submitSearch('Ёлка');
    const request = harness.transport.take(isBoardRequest);
    request.respond(200, makeSnapshot([]));
    await search;

    await harness.controller.submitSearch('Ёлка');
    expect(harness.findRequests(isBoardRequest)).toHaveLength(2);

    const clearing = harness.controller.clearSearch();
    const cleared = harness.transport.take(isBoardRequest);
    expect(queryOf(cleared).has('q')).toBe(false);
    cleared.respond(200, makeSnapshot([]));
    await clearing;
    expect(harness.state().query).toBe('');
  });
});

describe('пагинация доски', () => {
  it('догружает следующую страницу с тем же limit и курсором, без дублей', async () => {
    const harness = createHarness();
    const first = makeTask({ id: 'a' });
    await signIn(harness, { tasks: [first], snapshot: { nextCursor: 'cursor-1' } });

    const more = harness.controller.loadMoreBoard();
    const request = harness.transport.take(isBoardRequest);
    const query = queryOf(request);
    expect(query.get('cursor')).toBe('cursor-1');
    expect(query.get('limit')).toBe('50');
    expect(query.get('period')).toBe('7d');
    expect(query.get('view')).toBe('board');

    const second = makeTask({ id: 'b' });
    request.respond(200, makeSnapshot([first, second], { nextCursor: null }));
    await more;

    expect(harness.state().board.tasks.map((task) => task.id)).toEqual(['a', 'b']);
    expect(harness.state().board.nextCursor).toBeNull();

    await harness.controller.loadMoreBoard();
    expect(harness.findRequests(isBoardRequest)).toHaveLength(2);
  });

  it('смена фильтра начинает выборку заново и сбрасывает курсор', async () => {
    const harness = createHarness();
    await signIn(harness, { snapshot: { nextCursor: 'cursor-1' } });

    harness.controller.selectProject({ kind: 'none' });
    const request = harness.transport.take(isBoardRequest);
    expect(queryOf(request).has('cursor')).toBe(false);
    request.respond(200, makeSnapshot([makeTask({ id: 'x' })]));
    await flush();
    expect(harness.state().board.tasks.map((task) => task.id)).toEqual(['x']);
  });
});

describe('история DONE', () => {
  it('раскрывается отдельной выборкой view=history без q и со своим курсором', async () => {
    const harness = createHarness();
    const old = makeTask({ id: 'old', status: 'DONE', completedAt: '2025-01-01T10:00:00.000Z' });
    await signIn(harness, { snapshot: { hiddenDone: 4 } });

    void harness.controller.expandHistory();
    const request = harness.transport.take(isHistoryRequest);
    const query = queryOf(request);
    expect(query.get('view')).toBe('history');
    expect(query.get('period')).toBe('7d');
    expect(query.has('q')).toBe(false);
    request.respond(200, makeSnapshot([old], { nextCursor: 'history-2' }));
    await flush();

    expect(harness.state().history.expanded).toBe(true);
    expect(harness.state().history.tasks.map((task) => task.id)).toEqual(['old']);

    const more = harness.controller.loadMoreHistory();
    const next = harness.transport.take(isHistoryRequest);
    expect(queryOf(next).get('cursor')).toBe('history-2');
    const older = makeTask({ id: 'older', status: 'DONE' });
    next.respond(200, makeSnapshot([older], { nextCursor: null }));
    await more;
    expect(harness.state().history.tasks.map((task) => task.id)).toEqual(['old', 'older']);

    harness.controller.collapseHistory();
    expect(harness.state().history.expanded).toBe(false);
    expect(harness.state().history.tasks).toHaveLength(2);
  });

  it('во время поиска история не запрашивается', async () => {
    const harness = createHarness();
    await signIn(harness);
    const search = harness.controller.submitSearch('Ёлка');
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await search;

    await harness.controller.expandHistory();
    expect(harness.findRequests(isHistoryRequest)).toHaveLength(0);
    expect(harness.state().history.expanded).toBe(false);
  });
});

describe('запоздавшие ответы и сессия', () => {
  it('опоздавший ответ первого фильтра не перетирает второй', async () => {
    const harness = createHarness();
    const first = makeTask({ id: 'first' });
    const second = makeTask({ id: 'second' });
    await signIn(harness, { tasks: [first] });

    harness.controller.selectProject({ kind: 'none' });
    const stale = harness.transport.take(isBoardRequest);
    harness.controller.selectProject(ALL_TASKS_FILTER);
    const fresh = harness.transport.take(isBoardRequest);

    fresh.respond(200, makeSnapshot([second]));
    await flush();
    stale.respond(200, makeSnapshot([first]));
    await flush();

    expect(harness.state().board.tasks.map((task) => task.id)).toEqual(['second']);
  });

  it('401 очищает карточки, проекты и черновики', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task], projects: [makeProject()] });
    harness.controller.setDraft(task.id, draftFromTask(task));

    harness.controller.selectProject({ kind: 'none' });
    harness.transport.take(isBoardRequest).respond(401, { error: { code: 'UNAUTHENTICATED' } });
    await flush();

    const state = harness.state();
    expect(state.session).toBe('expired');
    expect(state.userId).toBeNull();
    expect(state.projects).toEqual([]);
    expect(state.board.tasks).toEqual([]);
    expect(state.drafts).toEqual({});
    expect(state.pending).toEqual({});
  });

  it('ответ, пришедший после выхода, не возвращает данные', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task], projects: [makeProject()] });

    harness.controller.selectProject({ kind: 'none' });
    const stale = harness.transport.take(isBoardRequest);

    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;

    stale.respond(200, makeSnapshot([task]));
    await flush();

    const state = harness.state();
    expect(state.session).toBe('anonymous');
    expect(state.board.tasks).toEqual([]);
    expect(state.projects).toEqual([]);
  });

  it('после выхода черновики и настройки текущей сессии сброшены', async () => {
    const harness = createHarness();
    const task = makeTask({ id: 'task-1' });
    await signIn(harness, { tasks: [task] });
    harness.controller.toggleGroup('BACKLOG', 'MAJOR');
    harness.controller.setDraft(task.id, draftFromTask(task));

    const logout = harness.controller.logout();
    harness.transport.take((request) => request.path === '/api/v1/auth/logout').respond(204);
    await logout;

    expect(harness.state().drafts).toEqual({});
    expect(harness.state().settings).toEqual(defaultUiSettings());
    // настройки на диске принадлежат пользователю и не удаляются выходом
    expect(harness.storage.getItem(uiSettingsKey('user-1'))).not.toBeNull();
  });
});

describe('пользовательские настройки на устройстве', () => {
  it('свёрнутость и период восстанавливаются для того же user.id', async () => {
    const storage = createMemoryStorage();
    const harness = createHarness({ storage });
    await signIn(harness, { userId: 'user-1' });

    harness.controller.toggleGroup('BACKLOG', 'MAJOR');
    harness.controller.setPeriod('30d');
    harness.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();

    const restored = createHarness({ storage });
    await signIn(restored, { userId: 'user-1' });
    expect(restored.state().settings.collapsed['BACKLOG:MAJOR']).toBe(true);
    expect(restored.state().settings.period).toBe('30d');
  });

  it('другой пользователь получает настройки по умолчанию', async () => {
    const storage = createMemoryStorage();
    const first = createHarness({ storage });
    await signIn(first, { userId: 'user-1' });
    first.controller.setAllGroupsCollapsed(true);
    first.controller.setPeriod('all');
    first.transport.take(isBoardRequest).respond(200, makeSnapshot([]));
    await flush();

    const second = createHarness({ storage });
    await signIn(second, { userId: 'user-2' });
    expect(second.state().settings).toEqual(defaultUiSettings());
  });
});
