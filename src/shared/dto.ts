import type { Priority, Status } from './enums';

/** Контракт DTO: API.md §1–2. */

export interface Task {
  /** UUID, opaque. */
  id: string;
  /** Человекочитаемый ключ вида TSK-001. */
  key: string;
  summary: string;
  description: string;
  status: Status;
  priority: Priority;
  /** UUID своего проекта либо null. */
  projectId: string | null;
  /** UTC ISO 8601, только для DONE. */
  completedAt: string | null;
  version: number;
  /** UTC ISO 8601. */
  createdAt: string;
  /** UTC ISO 8601. */
  updatedAt: string;
}

export interface Counts {
  BACKLOG: number;
  IN_PROGRESS: number;
  DONE: number;
}

export type GroupCounts = Record<Status, Record<Priority, number>>;

export interface TaskSnapshot {
  tasks: Task[];
  counts: Counts;
  groupCounts: GroupCounts;
  hiddenDone: number;
  matched: number;
  nextCursor: string | null;
}

export interface Project {
  id: string;
  name: string;
  color: string;
  version: number;
}

export interface ProjectList {
  projects: Project[];
}

/** Нормализованный вход создания задачи (defaults применены). */
export interface CreateTaskInput {
  summary: string;
  description: string;
  status: Status;
  priority: Priority;
  projectId: string | null;
}

/** Валидированный вход PATCH задачи; version обязателен и уже проверен. */
export interface UpdateTaskInput {
  version: number;
  summary?: string;
  description?: string;
  status?: Status;
  priority?: Priority;
  projectId?: string | null;
}

/** Валидированный вход создания проекта; color может назначить сервер. */
export interface CreateProjectInput {
  name: string;
  nameKey: string;
  color?: string;
}

/** Валидированный вход PATCH проекта; минимум одно из name/color. */
export interface UpdateProjectInput {
  version: number;
  name?: string;
  nameKey?: string;
  color?: string;
}
