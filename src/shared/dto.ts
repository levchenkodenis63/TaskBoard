import type { Priority, Status } from './enums';

/** Контракт DTO: API.md §1. */

export interface Task {
  /** UUID, opaque. */
  id: string;
  /** Человекочитаемый ключ вида TSK-001. */
  key: string;
  summary: string;
  description: string;
  status: Status;
  priority: Priority;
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

export interface TaskSnapshot {
  tasks: Task[];
  counts: Counts;
}

/** Нормализованный вход создания задачи (defaults применены). */
export interface CreateTaskInput {
  summary: string;
  description: string;
  status: Status;
  priority: Priority;
}
