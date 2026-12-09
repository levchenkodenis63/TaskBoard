import type { Priority, Status } from '../../shared/enums';

/** Период DONE (API.md §2, PRODUCT P14). */
export type DonePeriod = 'today' | '7d' | '30d' | 'all';

export const DONE_PERIODS: readonly { value: DonePeriod; label: string }[] = [
  { value: 'today', label: 'Сегодня' },
  { value: '7d', label: '7 дней' },
  { value: '30d', label: '30 дней' },
  { value: 'all', label: 'Все' },
];

export const DEFAULT_DONE_PERIOD: DonePeriod = '7d';

export function isDonePeriod(value: unknown): value is DonePeriod {
  return value === 'today' || value === '7d' || value === '30d' || value === 'all';
}

export type TaskListView = 'board' | 'history';

/** Параметры GET /api/v1/tasks; null/UUID/'none' — три фильтра проектов. */
export interface TaskListQueryInput {
  projectId?: string | null | 'none';
  period?: DonePeriod;
  view?: TaskListView;
  q?: string | null;
  tz?: string;
  limit?: number;
  cursor?: string | null;
}

/** Wire-тело POST /tasks: серверные defaults не дублируются. */
export interface CreateTaskWireBody {
  summary: string;
  description?: string;
  status?: Status;
  priority?: Priority;
  projectId?: string | null;
}

/** Wire-тело PATCH /tasks/{id}: version обязателен, поля — только изменённые. */
export interface UpdateTaskWireBody {
  version: number;
  summary?: string;
  description?: string;
  status?: Status;
  priority?: Priority;
  projectId?: string | null;
}

export interface CreateProjectWireBody {
  name: string;
  color?: string;
}

export interface UpdateProjectWireBody {
  version: number;
  name?: string;
  color?: string;
}
