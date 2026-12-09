import type { GroupCounts, Task, TaskSnapshot } from '../../../src/shared/dto';
import { PRIORITIES, STATUSES, type Priority, type Status } from '../../../src/shared/enums';
import type { FetchInit, FetchLike, FetchResponse } from '../../../src/web/api/client';

/** Управляемый транспорт: запросы записываются, ответы выдаются вручную. */

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  settled: boolean;
  /** Запрос уже выдан тесту: повторный take его не возвращает. */
  taken: boolean;
  respond(status: number, body?: unknown): void;
  fail(): void;
}

export interface FakeTransport {
  fetchImpl: FetchLike;
  requests: RecordedRequest[];
  pending(): RecordedRequest[];
  take(predicate?: (request: RecordedRequest) => boolean): RecordedRequest;
  find(predicate: (request: RecordedRequest) => boolean): RecordedRequest | undefined;
}

export function createFakeTransport(): FakeTransport {
  const requests: RecordedRequest[] = [];

  const fetchImpl: FetchLike = (input: string, init: FetchInit) => {
    let resolveFn: (value: FetchResponse) => void = () => {};
    let rejectFn: (reason?: unknown) => void = () => {};
    const promise = new Promise<FetchResponse>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const record: RecordedRequest = {
      method: init.method,
      path: input,
      headers: init.headers,
      body: init.body === undefined ? undefined : (JSON.parse(init.body) as unknown),
      settled: false,
      taken: false,
      respond(status, body) {
        if (record.settled) throw new Error(`Ответ уже выдан: ${init.method} ${input}`);
        record.settled = true;
        record.taken = true;
        resolveFn(makeResponse(status, body));
      },
      fail() {
        if (record.settled) throw new Error(`Ответ уже выдан: ${init.method} ${input}`);
        record.settled = true;
        record.taken = true;
        rejectFn(new TypeError('Failed to fetch'));
      },
    };

    requests.push(record);
    return promise;
  };

  const pending = () => requests.filter((request) => !request.settled && !request.taken);

  return {
    fetchImpl,
    requests,
    pending,
    take(predicate) {
      const queue = pending();
      const found = predicate ? queue.find(predicate) : queue[0];
      if (!found) {
        const log = requests.map((item) => `${item.method} ${item.path}${item.settled ? ' (done)' : ''}`);
        throw new Error(`Нет ожидающего запроса. Все запросы:\n${log.join('\n')}`);
      }
      found.taken = true;
      return found;
    },
    find(predicate) {
      return requests.find(predicate);
    },
  };
}

function makeResponse(status: number, body?: unknown): FetchResponse {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
  };
}

export function jsonBody(request: RecordedRequest): unknown {
  return request.body;
}

/** Даёт контроллеру завершить микрозадачи после ручного ответа. */
export async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export function makeTask(overrides: Partial<Task> = {}): Task {
  const id = overrides.id ?? crypto.randomUUID();
  return {
    id,
    key: overrides.key ?? `TSK-${id.slice(0, 3).toUpperCase()}`,
    summary: overrides.summary ?? 'Задача',
    description: overrides.description ?? '',
    status: overrides.status ?? 'BACKLOG',
    priority: overrides.priority ?? 'NORMAL',
    projectId: overrides.projectId ?? null,
    completedAt: overrides.completedAt ?? (overrides.status === 'DONE' ? '2026-01-01T10:00:00.000Z' : null),
    version: overrides.version ?? 1,
    createdAt: overrides.createdAt ?? '2026-01-01T09:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-01-01T09:00:00.000Z',
  };
}

export function emptyGroupCountsFor(tasks: readonly Task[]): GroupCounts {
  const counts = {} as GroupCounts;
  for (const status of STATUSES) {
    const byPriority = {} as Record<Priority, number>;
    for (const priority of PRIORITIES) {
      byPriority[priority] = tasks.filter(
        (task) => task.status === status && task.priority === priority,
      ).length;
    }
    counts[status] = byPriority;
  }
  return counts;
}

export function countsFor(tasks: readonly Task[]): Record<Status, number> {
  return {
    BACKLOG: tasks.filter((task) => task.status === 'BACKLOG').length,
    IN_PROGRESS: tasks.filter((task) => task.status === 'IN_PROGRESS').length,
    DONE: tasks.filter((task) => task.status === 'DONE').length,
  };
}

export function makeSnapshot(
  tasks: Task[],
  overrides: Partial<TaskSnapshot> = {},
): TaskSnapshot {
  return {
    tasks,
    counts: countsFor(tasks),
    groupCounts: emptyGroupCountsFor(tasks),
    hiddenDone: 0,
    matched: tasks.length,
    nextCursor: null,
    ...overrides,
  };
}
