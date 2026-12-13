import type { Project, Task, TaskSnapshot } from '../../../src/shared/dto';
import { createApiClient } from '../../../src/web/api/client';
import {
  createBoardController,
  type BoardController,
  type BoardState,
} from '../../../src/web/board/controller';
import type { StorageLike } from '../../../src/web/board/settings';
import {
  createFakeTransport,
  flush,
  makeSnapshot,
  type FakeTransport,
  type RecordedRequest,
} from './transport';

export interface MemoryStorage extends StorageLike {
  data: Map<string, string>;
}

export function createMemoryStorage(initial: Record<string, string> = {}): MemoryStorage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

export interface HarnessOptions {
  timeZone?: string;
  limit?: number;
  storage?: MemoryStorage;
  debounceMs?: number;
  /** Доступность сети устройства: по умолчанию доступна. */
  isOnline?: () => boolean;
}

export interface Harness {
  transport: FakeTransport;
  controller: BoardController;
  storage: MemoryStorage;
  scheduled: Array<() => void>;
  state(): BoardState;
  findRequests(predicate: (request: RecordedRequest) => boolean): RecordedRequest[];
  takeRequest(predicate?: (request: RecordedRequest) => boolean): RecordedRequest;
  lastRequest(predicate: (request: RecordedRequest) => boolean): RecordedRequest | undefined;
}

export function isBoardRequest(request: RecordedRequest): boolean {
  return request.path.startsWith('/api/v1/tasks?') && request.path.includes('view=board');
}

export function isHistoryRequest(request: RecordedRequest): boolean {
  return request.path.startsWith('/api/v1/tasks?') && request.path.includes('view=history');
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const transport = createFakeTransport();
  const storage = options.storage ?? createMemoryStorage();
  const scheduled: Array<() => void> = [];
  const client = createApiClient({ fetchImpl: transport.fetchImpl });
  const controller = createBoardController({
    client,
    storage,
    timeZone: () => options.timeZone ?? 'Europe/Moscow',
    limit: options.limit ?? 50,
    debounceMs: options.debounceMs ?? 300,
    ...(options.isOnline ? { isOnline: options.isOnline } : {}),
    schedule: (callback) => {
      scheduled.push(callback);
      return callback;
    },
    cancelSchedule: () => {},
  });

  return {
    transport,
    controller,
    storage,
    scheduled,
    state: () => controller.getState(),
    findRequests: (predicate) => transport.requests.filter(predicate),
    takeRequest: (predicate) => transport.take(predicate),
    lastRequest: (predicate) => [...transport.requests].reverse().find(predicate),
  };
}

export function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    name: overrides.name ?? 'Работа',
    color: overrides.color ?? '#3b82f6',
    version: overrides.version ?? 1,
  };
}

export interface SignInOptions {
  userId?: string;
  tasks?: Task[];
  projects?: Project[];
  snapshot?: Partial<TaskSnapshot>;
}

/** Вход: /me → проекты и доска. */
export async function signIn(harness: Harness, options: SignInOptions = {}): Promise<void> {
  const startPromise = harness.controller.start();
  harness.transport.take((request) => request.path === '/api/v1/me').respond(200, {
    user: { id: options.userId ?? 'user-1' },
  });
  await startPromise;
  await flush();

  harness.transport.take((request) => request.path === '/api/v1/projects').respond(200, {
    projects: options.projects ?? [],
  });
  harness.transport
    .take((request) => isBoardRequest(request))
    .respond(200, makeSnapshot(options.tasks ?? [], options.snapshot));
  await flush();
}
