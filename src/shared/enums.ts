/**
 * Доменные перечисления TaskBoard (единственный источник для worker, web и bot).
 * Контракт: API.md §1, ARCHITECTURE.md §2.
 */

export const STATUSES = ['BACKLOG', 'IN_PROGRESS', 'DONE'] as const;
export type Status = (typeof STATUSES)[number];

export const PRIORITIES = ['BLOCKER', 'CRITICAL', 'MAJOR', 'NORMAL', 'LOW'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const DEFAULT_STATUS: Status = 'BACKLOG';
export const DEFAULT_PRIORITY: Priority = 'NORMAL';

/** Порядок сортировки по приоритету (ARCHITECTURE.md §2). */
export const PRIORITY_ORDER: Readonly<Record<Priority, number>> = {
  BLOCKER: 0,
  CRITICAL: 1,
  MAJOR: 2,
  NORMAL: 3,
  LOW: 4,
};

export function isStatus(value: unknown): value is Status {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

export function isPriority(value: unknown): value is Priority {
  return typeof value === 'string' && (PRIORITIES as readonly string[]).includes(value);
}
