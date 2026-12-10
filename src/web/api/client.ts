import type { Project, ProjectList, Task, TaskSnapshot } from '../../shared/dto';
import { ApiError } from './errors';
import type {
  CreateProjectWireBody,
  CreateTaskWireBody,
  TaskListQueryInput,
  UpdateProjectWireBody,
  UpdateTaskWireBody,
} from './types';

/**
 * HTTP-клиент TaskBoard (API.md §1–3): относительные same-origin запросы,
 * cookie-сессия, JSON для unsafe-методов, If-Match для DELETE.
 * Origin выставляет браузер, вручную он не передаётся.
 * Транспорт внедряется, поэтому клиент проверяется в Node без DOM.
 */

export interface FetchResponse {
  readonly status: number;
  readonly ok: boolean;
  text(): Promise<string>;
}

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  credentials: 'same-origin';
}

export type FetchLike = (input: string, init: FetchInit) => Promise<FetchResponse>;

export interface ApiClient {
  /**
   * Ожидаемый пользователь для добавочной привязки запросов (TSK-010).
   * Сервер сверяет заголовок с уже проверенной cookie-сессией; null — без
   * заголовка. Полномочия остаются у cookie и серверного owner.
   */
  setExpectedUser(userId: string | null): void;
  getMe(): Promise<{ user: { id: string } }>;
  logout(): Promise<void>;
  listTasks(query: TaskListQueryInput): Promise<TaskSnapshot>;
  getTask(id: string): Promise<Task>;
  createTask(body: CreateTaskWireBody): Promise<Task>;
  updateTask(id: string, body: UpdateTaskWireBody): Promise<Task>;
  deleteTask(id: string, version: number): Promise<void>;
  listProjects(): Promise<Project[]>;
  createProject(body: CreateProjectWireBody): Promise<Project>;
  updateProject(id: string, body: UpdateProjectWireBody): Promise<Project>;
  deleteProject(id: string, version: number): Promise<void>;
}

export interface ApiClientOptions {
  /** Тестовый/пользовательский транспорт; по умолчанию глобальный fetch. */
  fetchImpl?: FetchLike;
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** Заголовок добавочной привязки запроса к ожидаемому пользователю (см. API.md). */
export const EXPECTED_USER_HEADER = 'X-Taskboard-Expected-User';

const UNSAFE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  let expectedUser: string | null = null;

  async function request(
    method: string,
    path: string,
    requestOptions: RequestOptions = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (expectedUser !== null) headers[EXPECTED_USER_HEADER] = expectedUser;
    if (UNSAFE_METHODS.has(method)) headers['Content-Type'] = 'application/json';
    if (requestOptions.headers) Object.assign(headers, requestOptions.headers);

    const init: FetchInit = { method, headers, credentials: 'same-origin' };
    if (requestOptions.body !== undefined) init.body = JSON.stringify(requestOptions.body);

    let response: FetchResponse;
    try {
      response = await fetchImpl(path, init);
    } catch {
      throw new ApiError('network');
    }

    let text = '';
    try {
      text = await response.text();
    } catch {
      throw new ApiError('network');
    }

    if (!response.ok) throw errorFromResponse(response.status, text);
    if (response.status === 204 || text.trim().length === 0) return undefined;

    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ApiError('server', { status: response.status });
    }
  }

  return {
    setExpectedUser(userId: string | null) {
      expectedUser = userId;
    },

    async getMe() {
      return (await request('GET', '/api/v1/me')) as { user: { id: string } };
    },

    async logout() {
      await request('POST', '/api/v1/auth/logout');
    },

    async listTasks(query) {
      return (await request('GET', `/api/v1/tasks?${taskListQueryString(query)}`)) as TaskSnapshot;
    },

    async getTask(id) {
      return (await request('GET', `/api/v1/tasks/${encodeURIComponent(id)}`)) as Task;
    },

    async createTask(body) {
      return (await request('POST', '/api/v1/tasks', { body })) as Task;
    },

    async updateTask(id, body) {
      return (await request('PATCH', `/api/v1/tasks/${encodeURIComponent(id)}`, {
        body,
      })) as Task;
    },

    async deleteTask(id, version) {
      await request('DELETE', `/api/v1/tasks/${encodeURIComponent(id)}`, {
        headers: { 'If-Match': `"${version}"` },
      });
    },

    async listProjects() {
      const payload = (await request('GET', '/api/v1/projects')) as ProjectList;
      return payload.projects;
    },

    async createProject(body) {
      return (await request('POST', '/api/v1/projects', { body })) as Project;
    },

    async updateProject(id, body) {
      return (await request('PATCH', `/api/v1/projects/${encodeURIComponent(id)}`, {
        body,
      })) as Project;
    },

    async deleteProject(id, version) {
      await request('DELETE', `/api/v1/projects/${encodeURIComponent(id)}`, {
        headers: { 'If-Match': `"${version}"` },
      });
    },
  };
}

/** Порядок параметров фиксирован: так проще сверять wire-запросы. */
export function taskListQueryString(query: TaskListQueryInput): string {
  const params = new URLSearchParams();
  const projectId = query.projectId ?? null;
  if (projectId === 'none') params.set('projectId', 'none');
  else if (projectId) params.set('projectId', projectId);

  params.set('period', query.period ?? '7d');
  params.set('view', query.view ?? 'board');

  const q = query.q?.trim();
  if (q) params.set('q', q);
  if (query.tz) params.set('tz', query.tz);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  return params.toString();
}

function errorFromResponse(status: number, text: string): ApiError {
  const payload = parseJson(text);
  const error = extractErrorPayload(payload);
  return new ApiError(kindForStatus(status), {
    status,
    ...(error.code ? { code: error.code } : {}),
    ...(error.message ? { message: error.message } : {}),
  });
}

function parseJson(text: string): unknown {
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Поддержаны обе формы ошибки: {error:{code,message}} и {error:"..."} (API.md §3). */
function extractErrorPayload(payload: unknown): { code?: string; message?: string } {
  if (typeof payload !== 'object' || payload === null) return {};
  const error = (payload as { error?: unknown }).error;
  if (typeof error === 'string') return { message: error };
  if (typeof error !== 'object' || error === null) return {};
  const record = error as { code?: unknown; message?: unknown };
  const result: { code?: string; message?: string } = {};
  if (typeof record.code === 'string') result.code = record.code;
  if (typeof record.message === 'string') result.message = record.message;
  return result;
}

function kindForStatus(status: number): ApiError['kind'] {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 400 || status === 413 || status === 422) return 'validation';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  return 'unknown';
}
