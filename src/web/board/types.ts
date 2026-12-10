import type { Priority, Status } from '../../shared/enums';
import { PRIORITIES, STATUSES } from '../../shared/enums';
import type { DonePeriod } from '../api/types';

/** Состояние доски и UI-настроек (PRODUCT P10, UI_SPEC §2). */

export type ProjectFilter =
  | { readonly kind: 'all' }
  | { readonly kind: 'none' }
  | { readonly kind: 'project'; readonly id: string };

export const ALL_TASKS_FILTER: ProjectFilter = { kind: 'all' };
export const NO_PROJECT_FILTER: ProjectFilter = { kind: 'none' };

export function projectFilterId(filter: ProjectFilter): string | null | 'none' {
  if (filter.kind === 'all') return null;
  if (filter.kind === 'none') return 'none';
  return filter.id;
}

export function sameProjectFilter(a: ProjectFilter, b: ProjectFilter): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'project' && b.kind === 'project') return a.id === b.id;
  return true;
}

/** Ключ свёрнутости группы: `status:priority` (UI_SPEC §2, AC-10). */
export function groupKey(status: Status, priority: Priority): string {
  return `${status}:${priority}`;
}

export function parseGroupKey(key: string): { status: Status; priority: Priority } | null {
  const [status, priority] = key.split(':');
  if (!(STATUSES as readonly string[]).includes(status ?? '')) return null;
  if (!(PRIORITIES as readonly string[]).includes(priority ?? '')) return null;
  return { status: status as Status, priority: priority as Priority };
}

/** Тема: без ручного выбора используется системная (AC-15). */
export type ThemePreference = 'system' | 'light' | 'dark';

/** Вид доски: auto — адаптивный default по ширине экрана (AC-12). */
export type ViewPreference = 'auto' | 'board' | 'compact';

export interface UiSettings {
  /** Свёрнутые группы; отсутствие ключа — группа открыта. */
  collapsed: Record<string, boolean>;
  period: DonePeriod;
  theme: ThemePreference;
  view: ViewPreference;
  /** Выбранный статус Compact View; по умолчанию IN_PROGRESS. */
  compactStatus: Status;
  /** Выбранный фильтр проектов; UUID активируется только после сверки. */
  projectFilter: ProjectFilter;
}

export type TaskField = 'summary' | 'description' | 'status' | 'priority' | 'projectId';

export const TASK_FIELDS: readonly TaskField[] = [
  'summary',
  'description',
  'status',
  'priority',
  'projectId',
];

/** Редактируемые поля задачи без версии — снимок для сравнения. */
export interface TaskSnapshotFields {
  summary: string;
  description: string;
  status: Status;
  priority: Priority;
  projectId: string | null;
}

export interface TaskDraft extends TaskSnapshotFields {
  /** Версия сервера, от которой отправляется сохранение. */
  version: number;
  /**
   * Снимок полей, который пользователь открыл в редакторе. По нему считается,
   * что именно изменил пользователь: параллельные чужие правки не перетираются.
   */
  base: TaskSnapshotFields;
}

export function snapshotFieldsOf(task: TaskSnapshotFields): TaskSnapshotFields {
  return {
    summary: task.summary,
    description: task.description,
    status: task.status,
    priority: task.priority,
    projectId: task.projectId,
  };
}

export function draftFromTask(task: TaskSnapshotFields & { version: number }): TaskDraft {
  const base = snapshotFieldsOf(task);
  return { ...base, version: task.version, base };
}

export function emptyTaskDraft(projectId: string | null, version = 0): TaskDraft {
  const base: TaskSnapshotFields = {
    summary: '',
    description: '',
    status: 'BACKLOG',
    priority: 'NORMAL',
    projectId,
  };
  return { ...base, version, base };
}

/** Значение поля в виде строки: используется для выбора при конфликте. */
export function taskFieldValue(
  fields: TaskSnapshotFields,
  field: TaskField,
): string | null {
  switch (field) {
    case 'summary':
      return fields.summary;
    case 'description':
      return fields.description;
    case 'status':
      return fields.status;
    case 'priority':
      return fields.priority;
    case 'projectId':
      return fields.projectId;
  }
}

/** Поля, которые пользователь изменил относительно открытого снимка. */
export function taskDirtyFields(draft: TaskDraft): TaskField[] {
  return TASK_FIELDS.filter(
    (field) => taskFieldValue(draft, field) !== taskFieldValue(draft.base, field),
  );
}

/**
 * Поля, изменённые и пользователем, и сервером относительно одного снимка:
 * по ним нужно явное решение пользователя перед повторным сохранением.
 */
export function taskOverlapFields(
  base: TaskSnapshotFields,
  draft: TaskSnapshotFields,
  server: TaskSnapshotFields,
): TaskField[] {
  return TASK_FIELDS.filter(
    (field) =>
      taskFieldValue(draft, field) !== taskFieldValue(base, field) &&
      taskFieldValue(server, field) !== taskFieldValue(base, field),
  );
}

/** Применяет значение к одному полю снимка, сохраняя остальные поля. */
export function withSnapshotFieldValue(
  fields: TaskSnapshotFields,
  field: TaskField,
  value: string | null,
): TaskSnapshotFields {
  switch (field) {
    case 'summary':
      return { ...fields, summary: value ?? '' };
    case 'description':
      return { ...fields, description: value ?? '' };
    case 'status':
      return { ...fields, status: (value as Status | null) ?? fields.status };
    case 'priority':
      return { ...fields, priority: (value as Priority | null) ?? fields.priority };
    case 'projectId':
      return { ...fields, projectId: value };
  }
}

/** Применяет выбор пользователя к черновику, сохраняя версию и снимок. */
export function withTaskFieldValue(
  fields: TaskDraft,
  field: TaskField,
  value: string | null,
): TaskDraft {
  return { ...fields, ...withSnapshotFieldValue(fields, field, value) };
}

export const TASK_FIELD_LABELS: Readonly<Record<TaskField, string>> = {
  summary: 'Summary',
  description: 'Description',
  status: 'Статус',
  priority: 'Приоритет',
  projectId: 'Проект',
};

/** Поля проекта, доступные в диалоге: имя и цвет. */
export type ProjectField = 'name' | 'color';

export const PROJECT_FIELDS: readonly ProjectField[] = ['name', 'color'];

export function projectFieldValue(
  fields: { name: string; color: string },
  field: ProjectField,
): string {
  return field === 'name' ? fields.name : fields.color;
}

/** Поля проекта, изменённые пользователем относительно снимка редактора. */
export function projectDirtyFields(
  base: { name: string; color: string },
  form: { name: string; color: string },
): ProjectField[] {
  return PROJECT_FIELDS.filter(
    (field) => projectFieldValue(form, field) !== projectFieldValue(base, field),
  );
}

/** Поля проекта, изменённые и пользователем, и сервером. */
export function projectOverlapFields(
  base: { name: string; color: string },
  form: { name: string; color: string },
  server: { name: string; color: string },
): ProjectField[] {
  return PROJECT_FIELDS.filter(
    (field) =>
      projectFieldValue(form, field) !== projectFieldValue(base, field) &&
      projectFieldValue(server, field) !== projectFieldValue(base, field),
  );
}

export interface Notice {
  readonly id: number;
  readonly kind: 'success' | 'info' | 'error';
  readonly message: string;
  /** true — запись могла не примениться, нужен повтор чтения. */
  readonly needsRefresh?: boolean;
}

export const STATUS_LABELS: Readonly<Record<Status, string>> = {
  BACKLOG: 'BACKLOG',
  IN_PROGRESS: 'IN PROGRESS',
  DONE: 'DONE',
};

export type {
  Status,
  Priority,
};
