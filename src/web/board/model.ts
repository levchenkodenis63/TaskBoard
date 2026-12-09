import type { Project, Task } from '../../shared/dto';
import type { Priority, Status } from '../../shared/enums';
import { PRIORITIES, STATUSES } from '../../shared/enums';
import {
  groupKey,
  type ProjectFilter,
  type UiSettings,
} from './types';

/**
 * Чистые функции доски: разбиение на группы без пересортировки (порядок
 * задаёт сервер), состояние свёрнутости и склейка страниц без дублей.
 */

export type GroupedTasks = Record<Status, Record<Priority, Task[]>>;

export function emptyGroupedTasks(): GroupedTasks {
  const grouped = {} as GroupedTasks;
  for (const status of STATUSES) {
    const byPriority = {} as Record<Priority, Task[]>;
    for (const priority of PRIORITIES) byPriority[priority] = [];
    grouped[status] = byPriority;
  }
  return grouped;
}

/** Порядок карточек сохраняется серверный; группировка только раскладывает. */
export function groupTasks(tasks: readonly Task[]): GroupedTasks {
  const grouped = emptyGroupedTasks();
  for (const task of tasks) grouped[task.status][task.priority].push(task);
  return grouped;
}

export function isSearchActive(query: string): boolean {
  return query.trim().length > 0;
}

export function isGroupCollapsed(settings: UiSettings, status: Status, priority: Priority): boolean {
  return settings.collapsed[groupKey(status, priority)] === true;
}

/**
 * Видимость группы: при активном поиске группы с совпадениями временно
 * раскрыты, но сохранённая настройка не меняется (UI_SPEC §4).
 */
export function isGroupOpen(
  settings: UiSettings,
  status: Status,
  priority: Priority,
  options: { searchActive: boolean; matches: number },
): boolean {
  if (options.searchActive && options.matches > 0) return true;
  return !isGroupCollapsed(settings, status, priority);
}

export function collapsedGroupCount(settings: UiSettings): number {
  return Object.values(settings.collapsed).filter(Boolean).length;
}

/** «Свернуть всё»/«Развернуть всё» для всех групп текущей доски. */
export function withAllGroupsCollapsed(settings: UiSettings, collapsed: boolean): UiSettings {
  const next: Record<string, boolean> = {};
  for (const status of STATUSES) {
    for (const priority of PRIORITIES) {
      if (collapsed) next[groupKey(status, priority)] = true;
    }
  }
  return { ...settings, collapsed: next };
}

export function withGroupCollapsed(
  settings: UiSettings,
  status: Status,
  priority: Priority,
  collapsed: boolean,
): UiSettings {
  const next = { ...settings.collapsed };
  const key = groupKey(status, priority);
  if (collapsed) next[key] = true;
  else delete next[key];
  return { ...settings, collapsed: next };
}

export function toggleGroupCollapsed(
  settings: UiSettings,
  status: Status,
  priority: Priority,
): UiSettings {
  return withGroupCollapsed(settings, status, priority, !isGroupCollapsed(settings, status, priority));
}

/**
 * Метка проекта на карточке: в общем списке видна всегда (включая нейтральное
 * «Без проекта»), в отфильтрованном виде скрыта по референсу.
 */
export function projectTagFor(
  task: Task,
  projectsById: Readonly<Record<string, Project>>,
  filter: ProjectFilter,
): { name: string; color: string | null } | null {
  if (filter.kind !== 'all') return null;
  if (task.projectId === null) return { name: 'Без проекта', color: null };
  const project = projectsById[task.projectId];
  if (!project) return null;
  return { name: project.name, color: project.color };
}

export function indexProjects(projects: readonly Project[]): Record<string, Project> {
  const index: Record<string, Project> = {};
  for (const project of projects) index[project.id] = project;
  return index;
}

export function sortProjects(projects: readonly Project[]): Project[] {
  return [...projects].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

/** Догрузка страниц: старые и новые строки не дублируются по UUID. */
export function appendUniqueTasks(existing: readonly Task[], incoming: readonly Task[]): Task[] {
  const seen = new Set(existing.map((task) => task.id));
  const result = [...existing];
  for (const task of incoming) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    result.push(task);
  }
  return result;
}

/**
 * Замена известной карточки. Задачи вне текущей выборки (например, открытые
 * по UUID при активном поиске) не добавляются в отфильтрованную выдачу.
 */
export function replaceTask(tasks: readonly Task[], updated: Task): Task[] {
  return tasks.map((task) => (task.id === updated.id ? updated : task));
}

export function removeTask(tasks: readonly Task[], taskId: string): Task[] {
  return tasks.filter((task) => task.id !== taskId);
}

export function findTask(tasks: readonly Task[], taskId: string): Task | null {
  return tasks.find((task) => task.id === taskId) ?? null;
}

/** В DONE: задачи периода и скрытая история — разные выборки одного сервера. */
export function hiddenDoneCount(hiddenDone: number): number {
  return Number.isFinite(hiddenDone) && hiddenDone > 0 ? Math.trunc(hiddenDone) : 0;
}

/**
 * Быстрый переход Compact View меняет только статус (AC-12):
 * BACKLOG → «В работу», IN_PROGRESS → «Завершить», DONE → «Вернуть в работу».
 * Остальные переходы доступны в общем редакторе.
 */
export interface QuickStatusAction {
  readonly label: string;
  readonly status: Status;
}

const QUICK_STATUS: Readonly<Record<Status, QuickStatusAction>> = {
  BACKLOG: { label: 'В работу', status: 'IN_PROGRESS' },
  IN_PROGRESS: { label: 'Завершить', status: 'DONE' },
  DONE: { label: 'Вернуть в работу', status: 'BACKLOG' },
};

export function quickStatusAction(status: Status): QuickStatusAction {
  return QUICK_STATUS[status];
}

/** Совпадения поиска по статусам: отдельно от серверных счётчиков (AC-14). */
export function statusMatchCounts(tasks: readonly Task[]): Record<Status, number> {
  const counts = {} as Record<Status, number>;
  for (const status of STATUSES) counts[status] = 0;
  for (const task of tasks) counts[task.status] += 1;
  return counts;
}
