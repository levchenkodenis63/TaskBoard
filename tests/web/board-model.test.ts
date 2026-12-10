import { describe, expect, it } from 'vitest';
import { PRIORITIES, STATUSES } from '../../src/shared/enums';
import {
  appendUniqueTasks,
  findTask,
  groupTasks,
  indexProjects,
  isGroupOpen,
  projectTagFor,
  removeTask,
  replaceTask,
  sortProjects,
  withAllGroupsCollapsed,
  withGroupCollapsed,
} from '../../src/web/board/model';
import { ALL_TASKS_FILTER, NO_PROJECT_FILTER, groupKey } from '../../src/web/board/types';
import { defaultUiSettings } from '../../src/web/board/settings';
import { makeProject, createMemoryStorage } from './support/harness';
import { makeTask } from './support/transport';
import { loadUiSettings, saveUiSettings } from '../../src/web/board/settings';

describe('группировка доски', () => {
  it('раскладывает по статусам и приоритетам, сохраняя серверный порядок', () => {
    const first = makeTask({ id: 'a', status: 'BACKLOG', priority: 'BLOCKER', summary: 'first' });
    const second = makeTask({ id: 'b', status: 'BACKLOG', priority: 'BLOCKER', summary: 'second' });
    const done = makeTask({ id: 'c', status: 'DONE', priority: 'LOW' });
    const grouped = groupTasks([first, done, second]);

    expect(grouped.BACKLOG.BLOCKER.map((task) => task.id)).toEqual(['a', 'b']);
    expect(grouped.DONE.LOW.map((task) => task.id)).toEqual(['c']);
    expect(grouped.IN_PROGRESS.NORMAL).toEqual([]);
  });

  it('содержит все пять приоритетов в каждой колонке', () => {
    const grouped = groupTasks([]);
    for (const status of STATUSES) {
      expect(Object.keys(grouped[status]).sort()).toEqual([...PRIORITIES].sort());
    }
  });
});

describe('сворачивание групп', () => {
  it('ключ настройки — status:priority', () => {
    expect(groupKey('IN_PROGRESS', 'MAJOR')).toBe('IN_PROGRESS:MAJOR');
  });

  it('свернуть/развернуть всё и отдельную группу', () => {
    const collapsedAll = withAllGroupsCollapsed(defaultUiSettings(), true);
    expect(Object.keys(collapsedAll.collapsed)).toHaveLength(STATUSES.length * PRIORITIES.length);
    expect(withAllGroupsCollapsed(collapsedAll, false).collapsed).toEqual({});

    const single = withGroupCollapsed(defaultUiSettings(), 'DONE', 'LOW', true);
    expect(single.collapsed).toEqual({ 'DONE:LOW': true });
    expect(withGroupCollapsed(single, 'DONE', 'LOW', false).collapsed).toEqual({});
  });

  it('при поиске группы с совпадениями временно раскрыты, настройка не меняется', () => {
    const settings = { ...defaultUiSettings(), collapsed: { 'BACKLOG:MAJOR': true } };
    expect(
      isGroupOpen(settings, 'BACKLOG', 'MAJOR', { searchActive: true, matches: 2 }),
    ).toBe(true);
    expect(
      isGroupOpen(settings, 'BACKLOG', 'MAJOR', { searchActive: false, matches: 2 }),
    ).toBe(false);
    expect(settings.collapsed['BACKLOG:MAJOR']).toBe(true);
  });

  it('настройки свёрнутости по пользователю не пересекаются', () => {
    const storage = createMemoryStorage();
    saveUiSettings(storage, 'user-a', {
      ...defaultUiSettings(),
      collapsed: { 'BACKLOG:LOW': true },
    });
    saveUiSettings(storage, 'user-b', { ...defaultUiSettings(), period: 'all' });
    expect(loadUiSettings(storage, 'user-a').collapsed).toEqual({ 'BACKLOG:LOW': true });
    expect(loadUiSettings(storage, 'user-b').collapsed).toEqual({});
  });
});

describe('проекты на карточках', () => {
  const projects = [makeProject({ id: 'p1', name: 'Работа', color: '#3b82f6' })];
  const index = indexProjects(projects);

  it('в общем списке видна метка проекта и нейтральное «Без проекта»', () => {
    expect(projectTagFor(makeTask({ projectId: 'p1' }), index, ALL_TASKS_FILTER)).toEqual({
      name: 'Работа',
      color: '#3b82f6',
    });
    expect(projectTagFor(makeTask({ projectId: null }), index, ALL_TASKS_FILTER)).toEqual({
      name: 'Без проекта',
      color: null,
    });
  });

  it('в отфильтрованном виде метка скрыта', () => {
    expect(
      projectTagFor(makeTask({ projectId: 'p1' }), index, { kind: 'project', id: 'p1' }),
    ).toBeNull();
    expect(projectTagFor(makeTask({ projectId: null }), index, NO_PROJECT_FILTER)).toBeNull();
  });

  it('сортировка проектов по имени для навигации', () => {
    expect(
      sortProjects([makeProject({ id: '1', name: 'Я' }), makeProject({ id: '2', name: 'А' })]).map(
        (project) => project.name,
      ),
    ).toEqual(['А', 'Я']);
  });
});

describe('страницы и одиночные записи', () => {
  it('догрузка не дублирует задачи по UUID', () => {
    const existing = [makeTask({ id: 'a' }), makeTask({ id: 'b' })];
    const incoming = [makeTask({ id: 'b' }), makeTask({ id: 'c' })];
    expect(appendUniqueTasks(existing, incoming).map((task) => task.id)).toEqual(['a', 'b', 'c']);
  });

  it('замена, удаление и поиск задачи', () => {
    const tasks = [makeTask({ id: 'a', summary: 'old' }), makeTask({ id: 'b' })];
    const updated = replaceTask(tasks, makeTask({ id: 'a', summary: 'new' }));
    expect(findTask(updated, 'a')?.summary).toBe('new');
    expect(removeTask(updated, 'a').map((task) => task.id)).toEqual(['b']);
    expect(findTask(updated, 'missing')).toBeNull();
  });
});
