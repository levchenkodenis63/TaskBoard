import type { Counts, GroupCounts, Project, Task, TaskSnapshot } from '../../shared/dto';
import { PRIORITIES, STATUSES, type Priority, type Status } from '../../shared/enums';
import { validateDescription, validateSummary } from '../../shared/validation';
import { validateProjectName } from '../../shared/projects';
import type { ApiClient } from '../api/client';
import { isApiError, errorMessage } from '../api/errors';
import type {
  CreateTaskWireBody,
  DonePeriod,
  UpdateTaskWireBody,
} from '../api/types';
import {
  appendUniqueTasks,
  findTask,
  isGroupCollapsed,
  isSearchActive,
  removeTask,
  replaceTask,
  sortProjects,
  withAllGroupsCollapsed,
  withGroupCollapsed,
} from './model';
import {
  defaultUiSettings,
  loadUiSettings,
  saveUiSettings,
  type StorageLike,
} from './settings';
import {
  ALL_TASKS_FILTER,
  draftFromTask,
  projectDirtyFields,
  projectOverlapFields,
  sameProjectFilter,
  snapshotFieldsOf,
  taskDirtyFields,
  taskFieldValue,
  taskOverlapFields,
  withSnapshotFieldValue,
  type Notice,
  type ProjectField,
  type ProjectFilter,
  type TaskDraft,
  type TaskField,
  type ThemePreference,
  type UiSettings,
  type ViewPreference,
} from './types';

/**
 * Оркестратор веб-доски: сессия, выборки, курсоры, пользовательские настройки
 * и записи (PATCH/POST/DELETE) с восстановлением после конфликтов и сбоев.
 * Не зависит от DOM и React: тесты управляют транспортом и порядком ответов.
 */

export const NEW_TASK_KEY = 'new';

export type SessionStatus = 'loading' | 'anonymous' | 'expired' | 'ready' | 'error';
export type ReadStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface BoardViewState {
  status: ReadStatus;
  tasks: Task[];
  counts: Counts;
  groupCounts: GroupCounts;
  matched: number;
  hiddenDone: number;
  nextCursor: string | null;
  loadingMore: boolean;
  error: string | null;
}

export interface HistoryViewState {
  expanded: boolean;
  status: ReadStatus;
  tasks: Task[];
  nextCursor: string | null;
  loadingMore: boolean;
  error: string | null;
}

/** Конфликт версии задачи: актуальное состояние сервера и пересечение правок. */
export interface TaskConflictState {
  taskId: string;
  /** Удалось ли перечитать актуальное состояние. */
  reread: boolean;
  /** Поля, изменённые и пользователем, и сервером: нужно явное решение. */
  overlapping: TaskField[];
  server: Task | null;
}

/** Конфликт версии проекта: снимок редактора против актуального сервера. */
export interface ProjectConflictState {
  projectId: string;
  reread: boolean;
  overlapping: ProjectField[];
  server: Project | null;
}

export interface BoardState {
  session: SessionStatus;
  sessionMessage: string | null;
  userId: string | null;
  settings: UiSettings;
  projects: Project[];
  projectsStatus: ReadStatus;
  projectsError: string | null;
  filter: ProjectFilter;
  /**
   * true — сохранённый фильтр проекта ждёт подтверждения в списке своих
   * проектов: доска ещё не запрашивается, чтобы не показать чужие данные.
   */
  restoredFilterPending: boolean;
  query: string;
  searchInput: string;
  searchPending: boolean;
  board: BoardViewState;
  history: HistoryViewState;
  /** Ключ задачи (или NEW_TASK_KEY) с записью в полёте: защита от двойной отправки. */
  pending: Record<string, boolean>;
  drafts: Record<string, TaskDraft>;
  notices: Notice[];
  conflictTaskId: string | null;
  taskConflicts: Record<string, TaskConflictState>;
  projectConflict: ProjectConflictState | null;
  /** Задачи, прочитанные по UUID вне текущей выборки (поиск, история). */
  fetchedTasks: Record<string, Task>;
  unknownWriteTaskId: string | null;
  offline: boolean;
  /** Состояние связи устройства: статус для офлайн-старта и отказа записи. */
  connection: 'online' | 'offline';
  /**
   * Возврат из BFCache или смена сессии в другой вкладке: подтверждаем сессию
   * до показа прежнего приватного снимка.
   */
  sessionCheck: 'idle' | 'pending';
  /** Выход очистил экран, но сервер его ещё не подтвердил. */
  logoutPending: boolean;
  logoutError: string | null;
}

export type TaskWriteResult =
  | { status: 'created'; task: Task }
  | { status: 'updated'; task: Task }
  | { status: 'deleted' }
  | { status: 'unchanged' }
  | { status: 'noop' }
  | { status: 'invalid'; message: string }
  | { status: 'in_flight' }
  | { status: 'conflict'; message: string }
  | { status: 'not_found'; message: string }
  | { status: 'unknown'; message: string; task: Task | null }
  | { status: 'error'; message: string }
  | { status: 'unauthorized' }
  | { status: 'stale' };

export type ProjectWriteResult =
  | { status: 'created'; project: Project }
  | { status: 'updated'; project: Project }
  | { status: 'deleted' }
  | { status: 'unchanged' }
  | { status: 'invalid'; message: string }
  | { status: 'in_flight' }
  | { status: 'name_conflict'; message: string }
  | {
      status: 'conflict';
      message: string;
      /** Актуальный проект после перечитывания (null — перечитать не удалось). */
      server: Project | null;
      overlapping: ProjectField[];
    }
  | { status: 'not_found'; message: string }
  | { status: 'unknown'; message: string; project: Project | null }
  | { status: 'error'; message: string }
  | { status: 'unauthorized' }
  | { status: 'stale' };

export interface BoardControllerOptions {
  client: ApiClient;
  storage?: StorageLike | null;
  /** IANA-зона устройства для period=today; UTC — документированный fallback. */
  timeZone?: () => string;
  /** Планировщик debounce-поиска; в тестах можно сделать синхронным. */
  schedule?: (callback: () => void, delayMs: number) => void;
  cancelSchedule?: (handle: unknown) => void;
  debounceMs?: number;
  limit?: number;
  /** Доступность сети устройства; в тестах подменяется. */
  isOnline?: () => boolean;
  /**
   * Смена сессии затронула соседние вкладки (выход, другой пользователь).
   * Уведомление не содержит данных; вкладки перечитывают сессию сами.
   */
  notifySessionChange?: () => void;
}

export interface BoardController {
  getState(): BoardState;
  subscribe(listener: (state: BoardState) => void): () => void;
  start(): Promise<void>;
  retrySession(): Promise<void>;
  logout(): Promise<void>;
  /** Повторяет неподтверждённый выход; вызывается только явным действием. */
  retryLogout(): Promise<void>;
  /**
   * Смена сессии в соседней вкладке: приватный снимок сразу скрывается,
   * текущая сессия перечитывается без данных прежнего пользователя.
   */
  invalidateSession(): void;
  /**
   * Возврат из BFCache: подтвердить сессию до показа прежнего снимка.
   * Сетевой сбой сохраняет последний подтверждённый контекст как офлайн-снимок.
   */
  revalidateSession(): Promise<void>;
  /** Известная потеря связи: статус без сетевого чтения. */
  markOffline(): void;
  /** Идёт ли уже обновление: события возврата не должны терять повтор. */
  isRefreshing(): boolean;
  refresh(): Promise<void>;
  /** Повторная сверка сохранённого фильтра проекта со списком своих проектов. */
  retryRestoredFilter(): Promise<void>;
  selectProject(filter: ProjectFilter): void;
  setPeriod(period: DonePeriod): void;
  setTheme(theme: ThemePreference): void;
  setView(view: ViewPreference): void;
  setCompactStatus(status: Status): void;
  setSearchInput(value: string): void;
  submitSearch(value?: string): Promise<void>;
  clearSearch(): Promise<void>;
  toggleGroup(status: Status, priority: Priority): void;
  setAllGroupsCollapsed(collapsed: boolean): void;
  isCollapsed(status: Status, priority: Priority): boolean;
  loadMoreBoard(): Promise<void>;
  expandHistory(): Promise<void>;
  collapseHistory(): void;
  loadMoreHistory(): Promise<void>;
  quickCreate(summary: string): Promise<TaskWriteResult>;
  createTask(input: CreateTaskWireBody): Promise<TaskWriteResult>;
  /** Сохранение по UUID: не зависит от текущего поиска и загруженных страниц. */
  saveTask(taskId: string, draft: TaskDraft): Promise<TaskWriteResult>;
  deleteTask(taskId: string, version?: number): Promise<TaskWriteResult>;
  changeTaskStatus(taskId: string, status: Status): Promise<TaskWriteResult>;
  /** Чтение задачи по UUID для редактора вне текущей выдачи. */
  loadTask(taskId: string): Promise<Task | null>;
  /** Повторное чтение после конфликта; false — сервер недоступен. */
  rereadTaskConflict(taskId: string): Promise<boolean>;
  /** Выбор пользователя по пересекающемуся полю: «моё» или серверное. */
  resolveTaskField(taskId: string, field: TaskField, choice: 'mine' | 'server'): TaskDraft | null;
  createProject(name: string): Promise<ProjectWriteResult>;
  /** Сохранение формы проекта от снимка редактора (version, name, color). */
  updateProject(
    id: string,
    form: { name: string; color: string },
    base: { name: string; color: string; version: number },
  ): Promise<ProjectWriteResult>;
  deleteProject(id: string): Promise<ProjectWriteResult>;
  /** Чтение проектов для повторной проверки конфликта. */
  reloadProjects(): Promise<Project[] | null>;
  clearProjectConflict(): void;
  draftFor(task: Task): TaskDraft;
  getDraft(taskId: string): TaskDraft | null;
  setDraft(taskId: string, draft: TaskDraft): void;
  clearDraft(taskId: string): void;
  dismissNotice(id: number): void;
  clearConflict(taskId: string): void;
  clearUnknownWrite(): void;
}

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_PAGE_LIMIT = 50;

export function emptyCounts(): Counts {
  return { BACKLOG: 0, IN_PROGRESS: 0, DONE: 0 };
}

export function emptyGroupCounts(): GroupCounts {
  const counts = {} as GroupCounts;
  for (const status of STATUSES) {
    const byPriority = {} as Record<Priority, number>;
    for (const priority of PRIORITIES) byPriority[priority] = 0;
    counts[status] = byPriority;
  }
  return counts;
}

function emptyBoard(): BoardViewState {
  return {
    status: 'idle',
    tasks: [],
    counts: emptyCounts(),
    groupCounts: emptyGroupCounts(),
    matched: 0,
    hiddenDone: 0,
    nextCursor: null,
    loadingMore: false,
    error: null,
  };
}

function emptyHistory(): HistoryViewState {
  return {
    expanded: false,
    status: 'idle',
    tasks: [],
    nextCursor: null,
    loadingMore: false,
    error: null,
  };
}

function initialState(): BoardState {
  return {
    session: 'loading',
    sessionMessage: null,
    userId: null,
    settings: defaultUiSettings(),
    projects: [],
    projectsStatus: 'idle',
    projectsError: null,
    filter: ALL_TASKS_FILTER,
    restoredFilterPending: false,
    query: '',
    searchInput: '',
    searchPending: false,
    board: emptyBoard(),
    history: emptyHistory(),
    pending: {},
    drafts: {},
    notices: [],
    conflictTaskId: null,
    taskConflicts: {},
    projectConflict: null,
    fetchedTasks: {},
    unknownWriteTaskId: null,
    offline: false,
    connection: 'online',
    sessionCheck: 'idle',
    logoutPending: false,
    logoutError: null,
  };
}

function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Сеть устройства без DOM-типов: `navigator.onLine === false` означает
 * известную недоступность. Неизвестное состояние считается доступным и
 * проверяется фактическим запросом.
 */
function defaultIsOnline(): boolean {
  const scope = globalThis as { navigator?: { onLine?: boolean } };
  return scope.navigator?.onLine !== false;
}

interface PatchBuild {
  readonly ok: boolean;
  readonly body?: UpdateTaskWireBody;
  readonly message?: string;
  readonly changed?: boolean;
}

/**
 * PATCH несёт version и только поля, изменённые пользователем относительно
 * открытого снимка. Параллельные чужие правки в неизменённых полях не
 * перетираются, `projectId: null` снимает проект.
 */
export function buildTaskPatch(draft: TaskDraft): PatchBuild {
  const summary = validateSummary(draft.summary);
  if (!summary.ok) return { ok: false, message: 'Summary должен содержать 1–200 символов' };
  const description = validateDescription(draft.description);
  if (!description.ok) return { ok: false, message: 'Description длиннее допустимого' };

  const dirty = taskDirtyFields(draft);
  if (dirty.length === 0) return { ok: true, body: { version: draft.version }, changed: false };

  const body: UpdateTaskWireBody = { version: draft.version };
  for (const field of dirty) {
    switch (field) {
      case 'summary':
        body.summary = summary.value;
        break;
      case 'description':
        body.description = description.value;
        break;
      case 'status':
        body.status = draft.status;
        break;
      case 'priority':
        body.priority = draft.priority;
        break;
      case 'projectId':
        body.projectId = draft.projectId;
        break;
    }
  }
  return { ok: true, body, changed: true };
}

export function createBoardController(options: BoardControllerOptions): BoardController {
  return new BoardControllerImpl(options);
}

class BoardControllerImpl implements BoardController {
  private readonly client: ApiClient;
  private readonly storage: StorageLike | null;
  private readonly timeZone: () => string;
  private readonly schedule: (callback: () => void, delayMs: number) => unknown;
  private readonly cancelSchedule: (handle: unknown) => void;
  private readonly debounceMs: number;
  private readonly limit: number;
  private readonly isOnline: () => boolean;
  private readonly notifySessionChange: (() => void) | null;

  private state: BoardState = initialState();
  private readonly listeners = new Set<(state: BoardState) => void>();

  /** Поколение сессии: запоздавшие ответы прошлой сессии отбрасываются. */
  private sessionEpoch = 0;
  private listSeq = 0;
  private historySeq = 0;
  private projectSeq = 0;
  private boardParams: Parameters<ApiClient['listTasks']>[0] | null = null;
  private historyParams: Parameters<ApiClient['listTasks']>[0] | null = null;
  private searchTimer: unknown = null;
  private noticeId = 0;
  private started = false;
  /** Проверка сессии по событию возврата: один повтор, без параллельных стартов. */
  private sessionRetry: Promise<void> | null = null;
  /** Единый процесс обновления: повторные клики и события присоединяются. */
  private refreshInFlight: Promise<void> | null = null;
  /**
   * Смена сессии в другой вкладке завершилась выходом: следующий возврат
   * в приложение перечитывает сессию (в том числе вход другого пользователя).
   */
  private pendingSessionRecheck = false;
  /**
   * Чтение задач (доска или история) запрошено до подтверждения сохранённого
   * фильтра. Запрос не отправляется, а выполняется после проверки списка.
   */
  private deferredRead = false;

  constructor(options: BoardControllerOptions) {
    this.client = options.client;
    this.storage = options.storage ?? null;
    this.timeZone = options.timeZone ?? defaultTimeZone;
    this.schedule =
      options.schedule ?? ((callback, delay) => setTimeout(callback, delay));
    this.cancelSchedule = options.cancelSchedule ?? ((handle) => clearTimeout(handle as number));
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.limit = options.limit ?? DEFAULT_PAGE_LIMIT;
    this.isOnline = options.isOnline ?? defaultIsOnline;
    this.notifySessionChange = options.notifySessionChange ?? null;
  }

  getState = (): BoardState => this.state;

  subscribe = (listener: (state: BoardState) => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  // ---------------------------------------------------------------- состояние

  private setState(
    patch: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>),
  ): void {
    const resolved = typeof patch === 'function' ? patch(this.state) : patch;
    this.state = { ...this.state, ...resolved };
    for (const listener of this.listeners) listener(this.state);
  }

  private pushNotice(notice: Omit<Notice, 'id'>): void {
    const entry: Notice = { ...notice, id: ++this.noticeId };
    this.setState((state) => ({ notices: [...state.notices, entry].slice(-4) }));
  }

  dismissNotice = (id: number): void => {
    this.setState((state) => ({ notices: state.notices.filter((notice) => notice.id !== id) }));
  };

  clearConflict = (taskId: string): void => {
    if (this.state.conflictTaskId !== taskId && !this.state.taskConflicts[taskId]) return;
    this.setState((state) => {
      const taskConflicts = { ...state.taskConflicts };
      delete taskConflicts[taskId];
      return {
        conflictTaskId: state.conflictTaskId === taskId ? null : state.conflictTaskId,
        taskConflicts,
      };
    });
  };

  clearProjectConflict = (): void => {
    this.setState({ projectConflict: null });
  };

  clearUnknownWrite = (): void => {
    this.setState({ unknownWriteTaskId: null });
  };

  private setPending(key: string, pending: boolean): void {
    this.setState((state) => {
      const next = { ...state.pending };
      if (pending) next[key] = true;
      else delete next[key];
      return { pending: next };
    });
  }

  /**
   * Известная недоступность сети (PWA-04): запись не отправляется, черновик
   * остаётся у пользователя, ложного успеха нет. Автоматического повтора нет.
   */
  private blockedByOffline(): { status: 'error'; message: string } | null {
    if (this.isOnline()) return null;
    const message = 'Нет сети: изменение не отправлено. Повторите после восстановления связи.';
    this.setState({ connection: 'offline', offline: true });
    this.pushNotice({ kind: 'error', message });
    return { status: 'error', message };
  }

  // -------------------------------------------------------------- сессия и вход

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const epoch = ++this.sessionEpoch;
    this.resetPrivateState('loading', null);
    this.setState({ connection: this.isOnline() ? 'online' : 'offline' });

    try {
      const me = await this.client.getMe();
      if (epoch !== this.sessionEpoch) return;
      const userId = me?.user?.id ?? '';
      if (!userId) {
        this.resetPrivateState('error', 'Сервер не вернул пользователя');
        return;
      }
      // Добавочная привязка запросов к подтверждённому пользователю:
      // cookie сменилась в соседней вкладке — сервер ответит 401, а не данными B.
      this.pendingSessionRecheck = false;
      await this.applyConfirmedSession(userId, epoch);
    } catch (error) {
      if (epoch !== this.sessionEpoch) return;
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.resetPrivateState('anonymous', null);
        return;
      }
      const offline = !this.isOnline() || (isApiError(error) && error.kind === 'network');
      this.resetPrivateState(
        'error',
        offline
          ? 'Нет сети. Данные загрузятся после восстановления соединения.'
          : errorMessage(error),
      );
      if (offline) this.setState({ connection: 'offline' });
    }
  }

  /** Подтверждённый пользователь: общие настройки, фильтр и первые чтения. */
  private async applyConfirmedSession(userId: string, epoch: number): Promise<void> {
    this.client.setExpectedUser(userId);
    const settings = loadUiSettings(this.storage, userId);
    const restoredFilterPending = settings.projectFilter.kind === 'project';
    this.setState({
      session: 'ready',
      sessionMessage: null,
      userId,
      settings,
      filter: settings.projectFilter,
      restoredFilterPending,
      searchInput: '',
      query: '',
      connection: 'online',
      sessionCheck: 'idle',
    });
    if (restoredFilterPending) {
      // Сохранённый UUID сначала сверяется со списком своих проектов, иначе
      // доска могла бы запросить чужой или удалённый проект.
      await this.verifyRestoredFilter(epoch);
      return;
    }
    void this.loadProjects();
    void this.loadBoard();
  }

  /**
   * Перечитать сессию после смены cookie в соседней вкладке или 401.
   * Приватный снимок скрывается сразу, поколение сессии увеличивается, поэтому
   * поздние 200/401 прежнего пользователя не применяются. `GET /me` определяет
   * текущий контекст: вход (в том числе другой пользователь) или выход.
   */
  private async reopenSession(): Promise<void> {
    if (this.state.session === 'loading' && this.sessionRetry) return;
    const epoch = ++this.sessionEpoch;
    this.cancelPendingSearch();
    this.resetPrivateState('loading', null);
    this.started = false;
    this.pendingSessionRecheck = false;
    try {
      const me = await this.client.getMe();
      if (epoch !== this.sessionEpoch) return;
      const userId = me?.user?.id ?? '';
      if (!userId) {
        this.resetPrivateState('error', 'Сервер не вернул пользователя');
        return;
      }
      await this.applyConfirmedSession(userId, epoch);
    } catch (error) {
      if (epoch !== this.sessionEpoch) return;
      if (isApiError(error) && error.kind === 'unauthorized') {
        // Cookie ещё не подтверждает пользователя. Одна повторная проверка
        // по следующему возврату в приложение завершит смену контекста.
        this.pendingSessionRecheck = true;
        this.resetPrivateState('expired', 'Сессия истекла. Войдите снова.');
        return;
      }
      this.pendingSessionRecheck = true;
      this.resetPrivateState('error', errorMessage(error));
    }
  }

  async retrySession(): Promise<void> {
    if (this.sessionRetry) return this.sessionRetry;
    const run = (async () => {
      this.started = false;
      this.state = initialState();
      await this.start();
    })();
    this.sessionRetry = run;
    try {
      await run;
    } finally {
      if (this.sessionRetry === run) this.sessionRetry = null;
    }
  }

  async logout(): Promise<void> {
    const hadSession = this.state.session === 'ready';
    this.sessionEpoch += 1;
    const epoch = this.sessionEpoch;
    this.cancelPendingSearch();
    this.resetPrivateState('anonymous', null);
    if (!hadSession) return;
    // Приватные данные убраны сразу; сервер подтверждает выход отдельным шагом.
    this.setState({ logoutPending: true, logoutError: null });
    await this.confirmLogout(epoch);
  }

  /**
   * Явный повтор выхода после сетевого сбоя. Автоматических повторов нет:
   * пользователь доводит выход до подтверждения сам.
   */
  retryLogout = async (): Promise<void> => {
    if (!this.state.logoutPending) return;
    this.setState({ logoutError: null });
    await this.confirmLogout(this.sessionEpoch);
  };

  /** Результат старой сессии не меняет экран входа новой сессии. */
  private async confirmLogout(epoch: number): Promise<void> {
    try {
      await this.client.logout();
      if (epoch !== this.sessionEpoch) return;
      if (!this.state.logoutPending) return;
      this.setState({ logoutPending: false, logoutError: null });
      // Соседние вкладки с общей cookie тоже скрывают приватный снимок.
      this.notifySessionChange?.();
    } catch (error) {
      if (epoch !== this.sessionEpoch) return;
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.setState({ logoutPending: false, logoutError: null });
        this.notifySessionChange?.();
        return;
      }
      this.setState({
        logoutPending: true,
        logoutError: 'Сервер не подтвердил выход. Повторите, чтобы завершить выход.',
      });
    }
  }

  /** 401: приватное состояние очищается, запоздавшие ответы игнорируются. */
  private expireSession(): void {
    this.sessionEpoch += 1;
    this.cancelPendingSearch();
    this.pendingSessionRecheck = true;
    this.resetPrivateState('expired', 'Сессия истекла. Войдите снова.');
    this.notifySessionChange?.();
  }

  /**
   * Смена сессии в соседней вкладке. Приватный снимок скрывается сразу,
   * поколение сессии увеличивается, поэтому поздние 200/401 прежнего
   * пользователя не применяются и не меняют состояние нового контекста.
   */
  invalidateSession = (): void => {
    if (this.state.session === 'anonymous' || this.state.session === 'loading') return;
    void this.reopenSession();
  };

  /**
   * Подтверждение сессии до показа прежнего снимка (возврат из BFCache).
   * Ответ другого пользователя или 401 скрывает снимок и начинает чтение
   * в новом контексте; сетевой сбой оставляет последний подтверждённый
   * контекст как офлайн-снимок.
   */
  revalidateSession = async (): Promise<void> => {
    if (this.state.session !== 'ready') return;
    const epoch = this.sessionEpoch;
    const expected = this.state.userId;
    this.setState({ sessionCheck: 'pending' });
    try {
      const me = await this.client.getMe();
      if (epoch !== this.sessionEpoch) return;
      const userId = me?.user?.id ?? '';
      if (!userId || (expected !== null && userId !== expected)) {
        this.notifySessionChange?.();
        await this.reopenSession();
        return;
      }
      this.setState({ sessionCheck: 'idle', connection: 'online' });
    } catch (error) {
      if (epoch !== this.sessionEpoch) return;
      if (isApiError(error) && (error.kind === 'unauthorized' || error.kind === 'forbidden')) {
        // Cookie больше не подтверждает пользователя: снимок A не показывается.
        this.notifySessionChange?.();
        await this.reopenSession();
        return;
      }
      this.setState({ sessionCheck: 'idle', connection: 'offline' });
    }
  };

  /** Известная потеря связи: только статус, без сетевого чтения. */
  markOffline = (): void => {
    this.setState({ connection: 'offline' });
  };

  /** Идёт ли уже процесс обновления: событие во время него требует повтора. */
  isRefreshing = (): boolean => this.refreshInFlight !== null;

  private resetPrivateState(session: SessionStatus, message: string | null): void {
    this.listSeq += 1;
    this.historySeq += 1;
    this.projectSeq += 1;
    this.boardParams = null;
    this.historyParams = null;
    this.deferredRead = false;
    // Прежний ожидаемый пользователь больше не подтверждён: новые запросы
    // не привязываются к нему, а поздние ответы отбрасываются по epoch.
    this.client.setExpectedUser(null);
    this.setState({
      session,
      sessionMessage: message,
      userId: null,
      settings: defaultUiSettings(),
      projects: [],
      projectsStatus: 'idle',
      projectsError: null,
      filter: ALL_TASKS_FILTER,
      restoredFilterPending: false,
      query: '',
      searchInput: '',
      searchPending: false,
      board: emptyBoard(),
      history: emptyHistory(),
      pending: {},
      drafts: {},
      notices: [],
      conflictTaskId: null,
      taskConflicts: {},
      projectConflict: null,
      fetchedTasks: {},
      unknownWriteTaskId: null,
      offline: false,
      sessionCheck: 'idle',
      logoutPending: false,
      logoutError: null,
    });
  }

  private isCurrent(epoch: number, seq: number, currentSeq: number): boolean {
    return epoch === this.sessionEpoch && seq === currentSeq;
  }

  /**
   * Операция принадлежит живой текущей сессии. Проверяется после каждого
   * ожидания: ответ старой сессии не пишет данные, не завершает новую сессию
   * и не запускает следующие чтения/записи.
   */
  private isSessionCurrent(epoch: number): boolean {
    return epoch === this.sessionEpoch && this.state.session === 'ready';
  }

  // ------------------------------------------------------------------- выборки

  private buildBoardParams(): Parameters<ApiClient['listTasks']>[0] {
    const params: Parameters<ApiClient['listTasks']>[0] = {
      projectId:
        this.state.filter.kind === 'all'
          ? null
          : this.state.filter.kind === 'none'
            ? 'none'
            : this.state.filter.id,
      period: this.state.settings.period,
      view: 'board',
      limit: this.limit,
    };
    if (isSearchActive(this.state.query)) params.q = this.state.query.trim();
    if (params.period === 'today') params.tz = this.timeZone();
    return params;
  }

  private buildHistoryParams(): Parameters<ApiClient['listTasks']>[0] {
    const params: Parameters<ApiClient['listTasks']>[0] = {
      projectId:
        this.state.filter.kind === 'all'
          ? null
          : this.state.filter.kind === 'none'
            ? 'none'
            : this.state.filter.id,
      period: this.state.settings.period,
      view: 'history',
      limit: this.limit,
    };
    if (params.period === 'today') params.tz = this.timeZone();
    return params;
  }

  private handleReadError(error: unknown, target: 'board' | 'history' | 'more'): void {
    if (isApiError(error) && error.kind === 'unauthorized') {
      this.expireSession();
      return;
    }
    const message = errorMessage(error);
    if (isApiError(error) && error.kind === 'network') {
      this.setState({ offline: true, connection: 'offline' });
    }
    if (target === 'board') {
      this.setState((state) => ({ board: { ...state.board, status: 'error', error: message } }));
    } else if (target === 'history') {
      this.setState((state) => ({
        history: { ...state.history, status: 'error', error: message },
      }));
    } else {
      this.pushNotice({ kind: 'error', message });
    }
  }

  private async loadBoard(preserve = false): Promise<boolean> {
    if (this.state.session !== 'ready') return false;
    if (this.state.restoredFilterPending) {
      // Сохранённый фильтр ещё не подтверждён: чтение задач ждёт проверки,
      // затем выполняется с актуальным фильтром и поисковым запросом.
      this.deferredRead = true;
      return false;
    }
    const epoch = this.sessionEpoch;
    const seq = ++this.listSeq;
    const params = this.buildBoardParams();
    this.boardParams = params;

    this.setState((state) => ({
      board: preserve
        ? { ...state.board, status: 'loading', error: null, nextCursor: null, loadingMore: false }
        : {
            status: 'loading',
            tasks: [],
            counts: emptyCounts(),
            groupCounts: emptyGroupCounts(),
            matched: 0,
            hiddenDone: 0,
            nextCursor: null,
            loadingMore: false,
            error: null,
          },
    }));

    try {
      const snapshot = await this.client.listTasks(params);
      if (!this.isCurrent(epoch, seq, this.listSeq)) return false;
      this.applySnapshot(snapshot);
      return true;
    } catch (error) {
      if (!this.isCurrent(epoch, seq, this.listSeq)) return false;
      this.handleReadError(error, 'board');
      return false;
    }
  }

  private applySnapshot(snapshot: TaskSnapshot): void {
    this.setState(() => ({
      offline: false,
      connection: 'online',
      board: {
        status: 'ready',
        tasks: snapshot.tasks,
        counts: snapshot.counts,
        groupCounts: snapshot.groupCounts,
        matched: snapshot.matched,
        hiddenDone: snapshot.hiddenDone,
        nextCursor: snapshot.nextCursor,
        loadingMore: false,
        error: null,
      },
    }));
  }

  private async loadHistoryPage(cursor: string | null): Promise<boolean> {
    if (this.state.session !== 'ready' || isSearchActive(this.state.query)) return false;
    if (this.state.restoredFilterPending) {
      // История — тоже чтение задач: без подтверждённого фильтра не запрашивается.
      this.deferredRead = true;
      return false;
    }
    const epoch = this.sessionEpoch;
    const seq = ++this.historySeq;
    const base = this.historyParams ?? this.buildHistoryParams();
    this.historyParams = base;
    const params = cursor ? { ...base, cursor } : base;

    this.setState((state) => ({
      history: cursor
        ? { ...state.history, loadingMore: true }
        : {
            ...state.history,
            status: 'loading',
            tasks: [],
            nextCursor: null,
            loadingMore: false,
            error: null,
          },
    }));

    try {
      const snapshot = await this.client.listTasks(params);
      if (!this.isCurrent(epoch, seq, this.historySeq)) return false;
      this.setState((state) => ({
        offline: false,
        history: {
          ...state.history,
          status: 'ready',
          tasks: cursor
            ? appendUniqueTasks(state.history.tasks, snapshot.tasks)
            : snapshot.tasks,
          nextCursor: snapshot.nextCursor,
          loadingMore: false,
          error: null,
        },
      }));
      return true;
    } catch (error) {
      if (!this.isCurrent(epoch, seq, this.historySeq)) return false;
      if (cursor) {
        // Сбой следующей порции: карточки и курсор сохраняются, повтор доступен.
        this.setState((state) => ({ history: { ...state.history, loadingMore: false } }));
      }
      this.handleReadError(error, cursor ? 'more' : 'history');
      return false;
    }
  }

  private async reloadHistory(): Promise<void> {
    if (!this.state.history.expanded) return;
    await this.loadHistoryPage(null);
  }

  async loadMoreBoard(): Promise<void> {
    const cursor = this.state.board.nextCursor;
    const params = this.boardParams;
    if (!cursor || !params || this.state.board.status !== 'ready' || this.state.board.loadingMore) {
      return;
    }
    const epoch = this.sessionEpoch;
    const seq = this.listSeq;
    this.setState((state) => ({ board: { ...state.board, loadingMore: true } }));
    try {
      const snapshot = await this.client.listTasks({ ...params, cursor });
      if (!this.isCurrent(epoch, seq, this.listSeq)) return;
      this.setState((state) => ({
        offline: false,
        board: {
          ...state.board,
          tasks: appendUniqueTasks(state.board.tasks, snapshot.tasks),
          counts: snapshot.counts,
          groupCounts: snapshot.groupCounts,
          matched: snapshot.matched,
          hiddenDone: snapshot.hiddenDone,
          nextCursor: snapshot.nextCursor,
          loadingMore: false,
        },
      }));
    } catch (error) {
      if (!this.isCurrent(epoch, seq, this.listSeq)) return;
      this.setState((state) => ({ board: { ...state.board, loadingMore: false } }));
      this.handleReadError(error, 'more');
    }
  }

  async loadMoreHistory(): Promise<void> {
    const cursor = this.state.history.nextCursor;
    if (!cursor || this.state.history.loadingMore) return;
    await this.loadHistoryPage(cursor);
  }

  async expandHistory(): Promise<void> {
    if (this.state.session !== 'ready' || isSearchActive(this.state.query)) return;
    if (this.state.restoredFilterPending) return;
    this.setState((state) => ({ history: { ...state.history, expanded: true } }));
    if (this.state.history.status === 'ready' || this.state.history.status === 'loading') return;
    await this.loadHistoryPage(null);
  }

  collapseHistory = (): void => {
    this.setState((state) => ({ history: { ...state.history, expanded: false } }));
  };

  // ------------------------------------------------------------------ фильтры

  selectProject = (filter: ProjectFilter): void => {
    if (sameProjectFilter(this.state.filter, filter)) return;
    // Явный выбор пользователя заменяет восстановление сохранённого фильтра.
    this.deferredRead = false;
    // Выбор фильтра запоминается на устройстве: он восстанавливается по user.id.
    const settings: UiSettings = { ...this.state.settings, projectFilter: filter };
    this.persistSettings(settings);
    this.historyParams = null;
    this.setState(() => ({
      settings,
      filter,
      restoredFilterPending: false,
      history: emptyHistory(),
      board: emptyBoard(),
    }));
    void this.loadBoard();
  };

  setPeriod = (period: DonePeriod): void => {
    if (this.state.settings.period === period) return;
    const settings: UiSettings = { ...this.state.settings, period };
    this.persistSettings(settings);
    this.historyParams = null;
    this.setState({
      settings,
      history: emptyHistory(),
    });
    void this.loadBoard();
  };

  setTheme = (theme: ThemePreference): void => {
    if (this.state.settings.theme === theme) return;
    const settings: UiSettings = { ...this.state.settings, theme };
    this.persistSettings(settings);
    this.setState({ settings });
  };

  /** Ручной вид сохраняется; новые чтения не нужны — данные общие. */
  setView = (view: ViewPreference): void => {
    if (this.state.settings.view === view) return;
    const settings: UiSettings = { ...this.state.settings, view };
    this.persistSettings(settings);
    this.setState({ settings });
  };

  setCompactStatus = (status: Status): void => {
    if (this.state.settings.compactStatus === status) return;
    const settings: UiSettings = { ...this.state.settings, compactStatus: status };
    this.persistSettings(settings);
    this.setState({ settings });
  };

  private persistSettings(settings: UiSettings): void {
    const userId = this.state.userId;
    if (!userId) return;
    saveUiSettings(this.storage, userId, settings);
  }

  private cancelPendingSearch(): void {
    if (this.searchTimer === null) return;
    this.cancelSchedule(this.searchTimer);
    this.searchTimer = null;
  }

  setSearchInput = (value: string): void => {
    this.setState({ searchInput: value, searchPending: true });
    this.cancelPendingSearch();
    this.searchTimer = this.schedule(() => {
      this.searchTimer = null;
      void this.commitSearch(value);
    }, this.debounceMs);
  };

  submitSearch = async (value?: string): Promise<void> => {
    const input = value ?? this.state.searchInput;
    this.cancelPendingSearch();
    this.setState({ searchInput: input, searchPending: false });
    await this.commitSearch(input);
  };

  private async commitSearch(raw: string): Promise<void> {
    const next = raw.trim();
    if (next === this.state.query) return;
    const history = emptyHistory();
    this.historyParams = null;
    this.boardParams = null;
    this.setState({ query: next, searchPending: false, history, board: emptyBoard() });
    await this.loadBoard();
  }

  clearSearch = async (): Promise<void> => {
    this.cancelPendingSearch();
    this.setState({ searchInput: '', query: '', searchPending: false, board: emptyBoard() });
    await this.loadBoard();
  };

  // ------------------------------------------------------------- сворачивание

  toggleGroup = (status: Status, priority: Priority): void => {
    const collapsed = !isGroupCollapsed(this.state.settings, status, priority);
    const settings = withGroupCollapsed(this.state.settings, status, priority, collapsed);
    this.persistSettings(settings);
    this.setState({ settings });
  };

  setAllGroupsCollapsed = (collapsed: boolean): void => {
    const settings = withAllGroupsCollapsed(this.state.settings, collapsed);
    this.persistSettings(settings);
    this.setState({ settings });
  };

  isCollapsed = (status: Status, priority: Priority): boolean =>
    isGroupCollapsed(this.state.settings, status, priority);

  // ---------------------------------------------------------------- задачи

  draftFor = (task: Task): TaskDraft => this.state.drafts[task.id] ?? draftFromTask(task);

  getDraft = (taskId: string): TaskDraft | null => this.state.drafts[taskId] ?? null;

  setDraft = (taskId: string, draft: TaskDraft): void => {
    this.setState((state) => ({ drafts: { ...state.drafts, [taskId]: draft } }));
  };

  clearDraft = (taskId: string): void => {
    this.setState((state) => {
      const drafts = { ...state.drafts };
      delete drafts[taskId];
      return { drafts };
    });
  };

  private findKnownTask(taskId: string): Task | null {
    return (
      findTask(this.state.board.tasks, taskId) ??
      findTask(this.state.history.tasks, taskId) ??
      this.state.fetchedTasks[taskId] ??
      null
    );
  }

  private replaceTaskEverywhere(task: Task): void {
    this.setState((state) => ({
      board: { ...state.board, tasks: replaceTask(state.board.tasks, task) },
      history: { ...state.history, tasks: replaceTask(state.history.tasks, task) },
      fetchedTasks: { ...state.fetchedTasks, [task.id]: task },
    }));
  }

  private dropTask(taskId: string): void {
    this.setState((state) => {
      const drafts = { ...state.drafts };
      delete drafts[taskId];
      const taskConflicts = { ...state.taskConflicts };
      delete taskConflicts[taskId];
      const fetchedTasks = { ...state.fetchedTasks };
      delete fetchedTasks[taskId];
      return {
        board: { ...state.board, tasks: removeTask(state.board.tasks, taskId) },
        history: { ...state.history, tasks: removeTask(state.history.tasks, taskId) },
        drafts,
        taskConflicts,
        fetchedTasks,
        conflictTaskId: state.conflictTaskId === taskId ? null : state.conflictTaskId,
      };
    });
  }

  /** Чтение по UUID: редактор работает вне текущего поиска и страниц. */
  loadTask = async (taskId: string): Promise<Task | null> => {
    if (this.state.session !== 'ready') return null;
    const epoch = this.sessionEpoch;
    try {
      const task = await this.client.getTask(taskId);
      if (!this.isSessionCurrent(epoch)) return null;
      this.replaceTaskEverywhere(task);
      this.setState({ offline: false });
      return task;
    } catch (error) {
      if (!this.isSessionCurrent(epoch)) return null;
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.expireSession();
        return null;
      }
      if (isApiError(error) && error.kind === 'not_found') {
        this.dropTask(taskId);
        return null;
      }
      return null;
    }
  };

  private async afterWrite(): Promise<void> {
    await this.loadBoard(true);
    await this.reloadHistory();
  }

  async quickCreate(summary: string): Promise<TaskWriteResult> {
    const projectId = this.state.filter.kind === 'project' ? this.state.filter.id : undefined;
    return projectId
      ? this.createTask({ summary, projectId })
      : this.createTask({ summary });
  }

  async createTask(input: CreateTaskWireBody): Promise<TaskWriteResult> {
    if (this.state.session !== 'ready') return { status: 'unauthorized' };
    const summary = validateSummary(input.summary);
    if (!summary.ok) return { status: 'invalid', message: 'Summary должен содержать 1–200 символов' };
    const description = validateDescription(input.description);
    if (!description.ok) return { status: 'invalid', message: 'Description слишком длинный' };
    if (this.state.pending[NEW_TASK_KEY]) return { status: 'in_flight' };
    const offline = this.blockedByOffline();
    if (offline) return offline;

    const body: CreateTaskWireBody = { summary: summary.value };
    if (input.description !== undefined) body.description = description.value;
    if (input.status !== undefined) body.status = input.status;
    if (input.priority !== undefined) body.priority = input.priority;
    if (input.projectId !== undefined) body.projectId = input.projectId;

    const epoch = this.sessionEpoch;
    this.setPending(NEW_TASK_KEY, true);
    try {
      const task = await this.client.createTask(body);
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      this.setState({ offline: false });
      await this.afterWrite();
      // Поздний ответ старой сессии не показывает подтверждение в новой.
      if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
      this.pushNotice({ kind: 'success', message: `Задача ${task.key} создана` });
      return { status: 'created', task };
    } catch (error) {
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.expireSession();
        return { status: 'unauthorized' };
      }
      if (isApiError(error) && error.kind === 'not_found') {
        await this.loadProjects();
        await this.afterWrite();
        if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
        this.pushNotice({
          kind: 'error',
          message: 'Проект больше не существует. Выберите другой проект и повторите.',
        });
        return { status: 'not_found', message: 'Проект не найден' };
      }
      if (isApiError(error) && error.kind === 'network') {
        this.setState({ offline: true, unknownWriteTaskId: NEW_TASK_KEY });
        await this.loadBoard(true);
        if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
        this.pushNotice({
          kind: 'error',
          message:
            'Нет сети: результат создания неизвестен. Проверьте список задач, повтор не выполняется автоматически.',
          needsRefresh: true,
        });
        return { status: 'unknown', message: 'Результат создания неизвестен', task: null };
      }
      const message = errorMessage(error);
      this.pushNotice({ kind: 'error', message });
      return { status: 'error', message };
    } finally {
      if (epoch === this.sessionEpoch) this.setPending(NEW_TASK_KEY, false);
    }
  }

  async saveTask(taskId: string, draft: TaskDraft): Promise<TaskWriteResult> {
    // Черновик сохраняется до успешной записи и переживает конфликт/сбой.
    this.setDraft(taskId, draft);

    const patch = buildTaskPatch(draft);
    if (!patch.ok) return { status: 'invalid', message: patch.message ?? 'Некорректные поля' };
    if (patch.changed === false || !patch.body) return { status: 'unchanged' };
    if (this.state.pending[taskId]) return { status: 'in_flight' };
    if (this.state.session !== 'ready') return { status: 'unauthorized' };
    const offline = this.blockedByOffline();
    if (offline) return offline;

    const epoch = this.sessionEpoch;
    this.setPending(taskId, true);
    try {
      const updated = await this.client.updateTask(taskId, patch.body);
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      this.replaceTaskEverywhere(updated);
      this.clearDraft(taskId);
      this.clearConflict(taskId);
      this.setState({ offline: false });
      await this.afterWrite();
      // Поздний ответ старой сессии не показывает подтверждение в новой.
      if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
      this.pushNotice({ kind: 'success', message: `Задача ${updated.key} сохранена` });
      return { status: 'updated', task: updated };
    } catch (error) {
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      return this.recoverWriteFailure(taskId, error);
    } finally {
      if (epoch === this.sessionEpoch) this.setPending(taskId, false);
    }
  }

  async deleteTask(taskId: string, version?: number): Promise<TaskWriteResult> {
    const task = this.findKnownTask(taskId);
    const targetVersion = version ?? task?.version ?? this.state.drafts[taskId]?.version;
    if (targetVersion === undefined) {
      return { status: 'not_found', message: 'Задача не найдена' };
    }
    if (this.state.pending[taskId]) return { status: 'in_flight' };
    if (this.state.session !== 'ready') return { status: 'unauthorized' };
    const offline = this.blockedByOffline();
    if (offline) return offline;

    const epoch = this.sessionEpoch;
    this.setPending(taskId, true);
    try {
      await this.client.deleteTask(taskId, targetVersion);
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      this.dropTask(taskId);
      this.setState({ offline: false });
      await this.afterWrite();
      // Поздний ответ старой сессии не показывает подтверждение в новой.
      if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
      this.pushNotice({
        kind: 'success',
        message: task ? `Задача ${task.key} удалена` : 'Задача удалена',
      });
      return { status: 'deleted' };
    } catch (error) {
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      return this.recoverWriteFailure(taskId, error);
    } finally {
      if (epoch === this.sessionEpoch) this.setPending(taskId, false);
    }
  }

  /**
   * DnD и меню статуса используют одну операцию: PATCH с version и status.
   * Отмена и drop в исходный статус не создают запрос.
   */
  async changeTaskStatus(taskId: string, status: Status): Promise<TaskWriteResult> {
    const task = this.findKnownTask(taskId);
    if (!task) return { status: 'not_found', message: 'Задача не найдена' };
    if (task.status === status) return { status: 'noop' };
    if (this.state.pending[taskId]) return { status: 'in_flight' };
    if (this.state.session !== 'ready') return { status: 'unauthorized' };
    const offline = this.blockedByOffline();
    if (offline) return offline;

    const epoch = this.sessionEpoch;
    this.setPending(taskId, true);
    try {
      const updated = await this.client.updateTask(taskId, {
        version: task.version,
        status,
      });
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      this.replaceTaskEverywhere(updated);
      this.clearConflict(taskId);
      this.setState({ offline: false });
      await this.afterWrite();
      if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
      return { status: 'updated', task: updated };
    } catch (error) {
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      return this.recoverWriteFailure(taskId, error);
    } finally {
      if (epoch === this.sessionEpoch) this.setPending(taskId, false);
    }
  }

  /**
   * Общая реакция на сбой записи: 401 — выход, 409 — перечитать и сохранить
   * черновик, 404 — снять сущность, сеть — перечитать один раз, без повторной
   * мутации; при недоступном сервере показать неопределённость.
   */
  private async recoverWriteFailure(taskId: string, error: unknown): Promise<TaskWriteResult> {
    const epoch = this.sessionEpoch;
    if (!this.isSessionCurrent(epoch)) return { status: 'stale' };

    if (isApiError(error) && error.kind === 'unauthorized') {
      this.expireSession();
      return { status: 'unauthorized' };
    }

    if (isApiError(error) && error.kind === 'network') {
      this.setState({ offline: true });
      const reread = await this.rereadTaskState(taskId);
      if (reread.stale || !this.isSessionCurrent(epoch)) return { status: 'stale' };
      if (!reread.resolved) {
        this.setState({ unknownWriteTaskId: taskId });
        this.pushNotice({
          kind: 'error',
          message: 'Результат записи не подтверждён: сервер недоступен. Обновите данные, чтобы увидеть актуальное состояние.',
          needsRefresh: true,
        });
        return { status: 'unknown', message: 'Результат записи неизвестен', task: null };
      }
      this.pushNotice({
        kind: 'info',
        message: 'Результат записи не подтверждён. Показано актуальное состояние сервера — при необходимости повторите действие.',
      });
      return {
        status: 'unknown',
        message: 'Результат записи неизвестен',
        task: reread.task ?? this.findKnownTask(taskId),
      };
    }

    if (isApiError(error) && error.kind === 'conflict') {
      const reread = await this.rereadTaskState(taskId);
      // Ответ старой сессии не создаёт конфликт, черновик и уведомления.
      if (reread.stale || !this.isSessionCurrent(epoch)) return { status: 'stale' };
      if (reread.resolved && reread.task === null) {
        // Конфликт версии разрешился удалением задачи в другом месте.
        this.dropTask(taskId);
        this.pushNotice({
          kind: 'error',
          message: 'Задача удалена в другом месте. Черновик больше не актуален.',
        });
        return { status: 'not_found', message: 'Задача не найдена' };
      }
      this.applyTaskConflict(taskId, reread);
      this.setState({ conflictTaskId: taskId });
      this.pushNotice({
        kind: 'error',
        message: reread.resolved
          ? 'Задача изменена в другом месте. Проверьте актуальные поля и повторите сохранение явно.'
          : 'Задача изменена в другом месте, но перечитать её не удалось. Черновик сохранён — повторите чтение.',
        ...(reread.resolved ? {} : { needsRefresh: true }),
      });
      return { status: 'conflict', message: 'Версия устарела' };
    }

    if (isApiError(error) && error.kind === 'not_found') {
      this.dropTask(taskId);
      await this.loadBoard(true);
      if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
      this.pushNotice({ kind: 'error', message: 'Задача не найдена — возможно, она уже удалена.' });
      return { status: 'not_found', message: 'Задача не найдена' };
    }

    if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
    const message = errorMessage(error);
    this.pushNotice({ kind: 'error', message });
    return { status: 'error', message };
  }

  /**
   * Повторное чтение задачи и выборки после сбоя: ровно одно чтение, без
   * повторной записи. `resolved` — актуальное состояние известно; `stale` —
   * сессия сменилась по время ожидания, результат старой сессии не применяется.
   */
  private async rereadTaskState(
    taskId: string,
  ): Promise<{ resolved: boolean; task: Task | null; stale: boolean }> {
    const epoch = this.sessionEpoch;
    let task: Task | null = null;
    let reachable = false;
    try {
      task = await this.client.getTask(taskId);
      if (!this.isSessionCurrent(epoch)) return { resolved: false, task: null, stale: true };
      reachable = true;
      this.replaceTaskEverywhere(task);
    } catch (error) {
      if (!this.isSessionCurrent(epoch)) return { resolved: false, task: null, stale: true };
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.expireSession();
        return { resolved: false, task: null, stale: false };
      }
      if (isApiError(error) && error.kind === 'not_found') {
        reachable = true;
        this.dropTask(taskId);
      }
    }
    const boardOk = await this.loadBoard(true);
    if (!this.isSessionCurrent(epoch)) return { resolved: false, task: null, stale: true };
    await this.reloadHistory();
    if (!this.isSessionCurrent(epoch)) return { resolved: false, task: null, stale: true };
    return { resolved: reachable && boardOk, task, stale: false };
  }

  /**
   * Фиксирует конфликт: актуальную серверную задачу и поля, которые изменили
   * обе стороны. Синхронизирует только версию черновика; введённые значения
   * и снимок `base` остаются, пока пользователь явно не выберет серверные.
   */
  private applyTaskConflict(
    taskId: string,
    reread: { resolved: boolean; task: Task | null },
  ): void {
    const draft = this.state.drafts[taskId] ?? null;
    const server = reread.task;
    const overlapping =
      reread.resolved && draft && server
        ? taskOverlapFields(draft.base, draft, snapshotFieldsOf(server))
        : [];
    if (reread.resolved && server) this.syncDraftVersion(taskId, server);
    this.setState((state) => ({
      taskConflicts: {
        ...state.taskConflicts,
        [taskId]: { taskId, reread: reread.resolved, overlapping, server },
      },
    }));
  }

  /** Явное повторное чтение после неудачного: черновик сохраняется. */
  rereadTaskConflict = async (taskId: string): Promise<boolean> => {
    const epoch = this.sessionEpoch;
    const reread = await this.rereadTaskState(taskId);
    if (reread.stale || !this.isSessionCurrent(epoch)) return false;
    this.applyTaskConflict(taskId, reread);
    if (!reread.resolved) {
      this.pushNotice({
        kind: 'error',
        message: 'Не удалось перечитать задачу. Черновик сохранён — повторите чтение.',
        needsRefresh: true,
      });
      return false;
    }
    this.pushNotice({
      kind: 'info',
      message: 'Актуальное состояние загружено. Проверьте поля перед повторным сохранением.',
    });
    return true;
  };

  /**
   * Решение пользователя по пересекающемуся полю: «моё» отправит значение при
   * повторе, «серверное» заменит ввод и снимет поле из изменённых.
   */
  resolveTaskField = (
    taskId: string,
    field: TaskField,
    choice: 'mine' | 'server',
  ): TaskDraft | null => {
    const draft = this.state.drafts[taskId];
    const conflict = this.state.taskConflicts[taskId];
    const server = conflict?.server;
    if (!draft || !conflict || !server) return null;

    const serverValue = taskFieldValue(server, field);
    const nextBase = withSnapshotFieldValue(draft.base, field, serverValue);
    const nextDraft: TaskDraft =
      choice === 'server'
        ? {
            ...withSnapshotFieldValue(draft, field, serverValue),
            version: draft.version,
            base: nextBase,
          }
        : { ...draft, base: nextBase };
    const overlapping = conflict.overlapping.filter((item) => item !== field);

    this.setState((state) => ({
      drafts: { ...state.drafts, [taskId]: nextDraft },
      taskConflicts: { ...state.taskConflicts, [taskId]: { ...conflict, overlapping } },
    }));
    return nextDraft;
  };

  private syncDraftVersion(taskId: string, server: Task): void {
    const draft = this.state.drafts[taskId];
    if (!draft) return;
    this.setDraft(taskId, { ...draft, version: server.version });
  }

  // ---------------------------------------------------------------- проекты

  private async loadProjects(): Promise<boolean> {
    if (this.state.session !== 'ready') return false;
    const epoch = this.sessionEpoch;
    const seq = ++this.projectSeq;
    this.setState({ projectsStatus: 'loading', projectsError: null });
    try {
      const projects = await this.client.listProjects();
      if (!this.isCurrent(epoch, seq, this.projectSeq)) return false;
      this.setState({ projects: sortProjects(projects), projectsStatus: 'ready', offline: false, connection: 'online' });
      // Успешное чтение подтвердило отсутствие выбранного проекта.
      this.handleMissingFilterProject();
      return true;
    } catch (error) {
      if (!this.isCurrent(epoch, seq, this.projectSeq)) return false;
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.expireSession();
        return false;
      }
      // Временная ошибка чтения не меняет выбранный фильтр.
      if (isApiError(error) && error.kind === 'network') this.setState({ offline: true });
      this.setState({ projectsStatus: 'error', projectsError: errorMessage(error) });
      return false;
    }
  }

  /** Явное повторное чтение проектов (например, после неудачной проверки конфликта). */
  reloadProjects = async (): Promise<Project[] | null> => {
    const ok = await this.loadProjects();
    return ok ? this.state.projects : null;
  };

  /**
   * Сверка сохранённого фильтра проекта (AC-15). Доска запрашивается только
   * после подтверждённого списка своих проектов: пока проверка не удалась,
   * фильтр сохраняется, доска не читается, повтор доступен пользователю.
   * После подтверждения выполняется актуальная выборка с текущим поиском и
   * подтверждённым фильтром (при отсутствии проекта — по «Все задачи»).
   */
  private async verifyRestoredFilter(epoch: number): Promise<void> {
    const ok = await this.loadProjects();
    if (epoch !== this.sessionEpoch || this.state.session !== 'ready') return;
    if (!ok) return;
    this.setState({ restoredFilterPending: false });
    if (this.deferredRead || this.state.board.status === 'idle') {
      // Актуальный запрос (включая поиск) выполняется с подтверждённым фильтром;
      // при отсутствии проекта фильтр уже переведён на «Все задачи».
      this.deferredRead = false;
      void this.loadBoard();
    }
  }

  retryRestoredFilter = async (): Promise<void> => {
    if (this.state.session !== 'ready' || !this.state.restoredFilterPending) return;
    await this.verifyRestoredFilter(this.sessionEpoch);
  };

  /**
   * Если подтверждённое чтение проектов больше не содержит выбранный проект,
   * доска переходит на «Все задачи»: сбрасываются курсоры и перечитывается
   * выдача. Ошибка чтения сюда не приводит.
   */
  private handleMissingFilterProject(): void {
    const filter = this.state.filter;
    if (filter.kind !== 'project') return;
    if (this.state.projects.some((project) => project.id === filter.id)) return;

    const settings: UiSettings = { ...this.state.settings, projectFilter: ALL_TASKS_FILTER };
    this.persistSettings(settings);
    this.historyParams = null;
    this.boardParams = null;
    // Список подтверждён: актуальная выборка (включая поиск) идёт сразу по всем.
    this.deferredRead = false;
    this.setState({
      settings,
      filter: ALL_TASKS_FILTER,
      restoredFilterPending: false,
      history: emptyHistory(),
      board: emptyBoard(),
      projectConflict: null,
    });
    this.pushNotice({
      kind: 'info',
      message: 'Выбранный проект больше не существует. Показаны все задачи.',
    });
    void this.loadBoard();
  }

  async createProject(name: string): Promise<ProjectWriteResult> {
    if (this.state.session !== 'ready') return { status: 'unauthorized' };
    const validated = validateProjectName(name);
    if (!validated.ok) return { status: 'invalid', message: 'Имя проекта: 1–80 символов' };
    if (this.state.pending['project:new']) return { status: 'in_flight' };
    const offline = this.blockedByOffline();
    if (offline) return offline;

    const epoch = this.sessionEpoch;
    this.setPending('project:new', true);
    try {
      const project = await this.client.createProject({ name: validated.value });
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      this.upsertProject(project);
      this.setState({ offline: false });
      return { status: 'created', project };
    } catch (error) {
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.expireSession();
        return { status: 'unauthorized' };
      }
      if (isApiError(error) && error.kind === 'conflict') {
        this.pushNotice({
          kind: 'error',
          message: 'Проект с таким именем уже есть. Выберите существующий или измените имя.',
        });
        return { status: 'name_conflict', message: 'Имя проекта уже занято' };
      }
      if (isApiError(error) && error.kind === 'network') {
        this.setState({ offline: true });
        await this.loadProjects();
        if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
        this.pushNotice({
          kind: 'error',
          message: 'Нет сети: не удалось подтвердить создание проекта. Обновите список проектов.',
          needsRefresh: true,
        });
        return { status: 'unknown', message: 'Результат неизвестен', project: null };
      }
      const message = errorMessage(error);
      this.pushNotice({ kind: 'error', message });
      return { status: 'error', message };
    } finally {
      if (epoch === this.sessionEpoch) this.setPending('project:new', false);
    }
  }

  /**
   * Сохранение формы проекта от снимка редактора: version и только изменённые
   * пользователем поля. Обновление доски по фокусу не подменяет снимок, поэтому
   * молчаливая перезапись чужого переименования исключена.
   */
  async updateProject(
    id: string,
    form: { name: string; color: string },
    base: { name: string; color: string; version: number },
  ): Promise<ProjectWriteResult> {
    if (this.state.session !== 'ready') return { status: 'unauthorized' };
    if (this.state.pending[`project:${id}`]) return { status: 'in_flight' };

    const validated = validateProjectName(form.name);
    if (!validated.ok) return { status: 'invalid', message: 'Имя проекта: 1–80 символов' };
    const normalized = { name: validated.value, color: form.color };
    const dirty = projectDirtyFields(base, normalized);
    if (dirty.length === 0) return { status: 'unchanged' };
    const offline = this.blockedByOffline();
    if (offline) return offline;

    const body: { version: number; name?: string; color?: string } = { version: base.version };
    if (dirty.includes('name')) body.name = normalized.name;
    if (dirty.includes('color')) body.color = normalized.color;

    const epoch = this.sessionEpoch;
    this.setPending(`project:${id}`, true);
    try {
      const updated = await this.client.updateProject(id, body);
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      this.upsertProject(updated);
      this.setState({ offline: false, projectConflict: null });
      await this.loadBoard(true);
      return { status: 'updated', project: updated };
    } catch (error) {
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.expireSession();
        return { status: 'unauthorized' };
      }
      if (isApiError(error) && error.kind === 'conflict') {
        const reloaded = await this.loadProjects();
        // Ответ старой сессии не создаёт конфликт проекта и уведомления.
        if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
        if (error.code === 'PROJECT_NAME_CONFLICT') {
          this.pushNotice({
            kind: 'error',
            message: 'Проект с таким именем уже есть. Измените имя.',
          });
          return { status: 'name_conflict', message: 'Имя проекта уже занято' };
        }
        // Неудачное чтение не подменяет состояние старым снимком списка.
        const server = reloaded
          ? this.state.projects.find((item) => item.id === id) ?? null
          : null;
        if (reloaded && server === null) {
          // Версия не совпала, а проект исчез: это удаление, а не конфликт.
          this.removeProjectFromState(id);
          this.handleMissingFilterProject();
          await this.loadBoard(true);
          if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
          this.pushNotice({
            kind: 'error',
            message: 'Проект удалён в другом месте. Задачи сохранены без проекта.',
          });
          return { status: 'not_found', message: 'Проект удалён' };
        }
        const overlapping = server ? projectOverlapFields(base, normalized, server) : [];
        this.setState({
          projectConflict: {
            projectId: id,
            reread: server !== null,
            overlapping,
            server,
          },
        });
        this.pushNotice({
          kind: 'error',
          message:
            server === null
              ? 'Проект изменён в другом месте, перечитать его не удалось. Ввод сохранён — повторите чтение.'
              : 'Проект изменён в другом месте. Проверьте актуальные значения перед повтором.',
          ...(server === null ? { needsRefresh: true } : {}),
        });
        return {
          status: 'conflict',
          message: 'Версия устарела',
          server,
          overlapping,
        };
      }
      if (isApiError(error) && error.kind === 'not_found') {
        this.removeProjectFromState(id);
        this.handleMissingFilterProject();
        await this.loadBoard(true);
        if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
        this.pushNotice({ kind: 'error', message: 'Проект не найден — возможно, он удалён.' });
        return { status: 'not_found', message: 'Проект не найден' };
      }
      const message = errorMessage(error);
      if (isApiError(error) && error.kind === 'network') this.setState({ offline: true });
      this.pushNotice({ kind: 'error', message });
      return { status: 'error', message };
    } finally {
      if (epoch === this.sessionEpoch) this.setPending(`project:${id}`, false);
    }
  }

  async deleteProject(id: string): Promise<ProjectWriteResult> {
    if (this.state.session !== 'ready') return { status: 'unauthorized' };
    const project = this.state.projects.find((item) => item.id === id) ?? null;
    if (!project) return { status: 'not_found', message: 'Проект не найден' };
    if (this.state.pending[`project:${id}`]) return { status: 'in_flight' };
    const offline = this.blockedByOffline();
    if (offline) return offline;

    const epoch = this.sessionEpoch;
    this.setPending(`project:${id}`, true);
    try {
      await this.client.deleteProject(id, project.version);
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      this.removeProjectFromState(id);
      if (this.state.filter.kind === 'project' && this.state.filter.id === id) {
        const settings: UiSettings = {
          ...this.state.settings,
          projectFilter: ALL_TASKS_FILTER,
        };
        this.persistSettings(settings);
        this.historyParams = null;
        this.setState(() => ({
          settings,
          filter: ALL_TASKS_FILTER,
          history: emptyHistory(),
          board: emptyBoard(),
          offline: false,
        }));
        this.pushNotice({
          kind: 'info',
          message: 'Проект удалён, его задачи сохранены. Показаны все задачи.',
        });
        await this.loadBoard();
      } else {
        this.pushNotice({ kind: 'success', message: 'Проект удалён, его задачи сохранены' });
        await this.afterWrite();
      }
      await this.loadProjects();
      return { status: 'deleted' };
    } catch (error) {
      if (epoch !== this.sessionEpoch) return { status: 'stale' };
      if (isApiError(error) && error.kind === 'unauthorized') {
        this.expireSession();
        return { status: 'unauthorized' };
      }
      if (isApiError(error) && error.kind === 'not_found') {
        this.removeProjectFromState(id);
        this.handleMissingFilterProject();
        await this.afterWrite();
        return { status: 'not_found', message: 'Проект не найден' };
      }
      if (isApiError(error) && error.kind === 'conflict') {
        await this.loadProjects();
        await this.afterWrite();
        if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
        this.pushNotice({
          kind: 'error',
          message: 'Проект изменён в другом месте. Проверьте список и повторите удаление.',
        });
        return { status: 'conflict', message: 'Версия устарела', server: null, overlapping: [] };
      }
      const message = errorMessage(error);
      if (isApiError(error) && error.kind === 'network') {
        this.setState({ offline: true });
        await this.loadProjects();
        if (!this.isSessionCurrent(epoch)) return { status: 'stale' };
      }
      this.pushNotice({ kind: 'error', message });
      return { status: 'error', message };
    } finally {
      if (epoch === this.sessionEpoch) this.setPending(`project:${id}`, false);
    }
  }

  private upsertProject(project: Project): void {
    this.setState((state) => {
      const exists = state.projects.some((item) => item.id === project.id);
      const projects = exists
        ? state.projects.map((item) => (item.id === project.id ? project : item))
        : [...state.projects, project];
      return { projects: sortProjects(projects) };
    });
  }

  private removeProjectFromState(id: string): void {
    this.setState((state) => {
      const drafts: Record<string, TaskDraft> = {};
      for (const [key, draft] of Object.entries(state.drafts)) {
        drafts[key] =
          draft.projectId === id
            ? { ...draft, projectId: null, base: { ...draft.base, projectId: null } }
            : draft;
      }
      return {
        projects: state.projects.filter((project) => project.id !== id),
        drafts,
        projectConflict:
          state.projectConflict?.projectId === id ? null : state.projectConflict,
      };
    });
  }

  // --------------------------------------------------------------- обновление

  /**
   * Единый процесс обновления (PWA-05): события возврата, восстановление сети
   * и ручная кнопка используют один запуск. Повторный вызов во время
   * выполняющегося обновления присоединяется к нему, поэтому близкие события
   * и клики не дублируют чтения. Скрытая вкладка событий не получает.
   */
  refresh = (): Promise<void> => {
    if (this.refreshInFlight) return this.refreshInFlight;
    const run = this.runRefresh();
    this.refreshInFlight = run;
    void run.then(
      () => {
        if (this.refreshInFlight === run) this.refreshInFlight = null;
      },
      () => {
        if (this.refreshInFlight === run) this.refreshInFlight = null;
      },
    );
    return run;
  };

  private async runRefresh(): Promise<void> {
    const online = this.isOnline();
    this.setState({ connection: online ? 'online' : 'offline' });

    if (this.state.session === 'loading' || this.sessionRetry) return;
    if (this.state.session === 'error') {
      // Холодный старт офлайн или сбой проверки сессии: повтор только по
      // событию возврата/сети, без автоматического цикла.
      await this.retrySession();
      return;
    }
    if (this.state.session !== 'ready') {
      // Смена сессии в другой вкладке: следующий возврат сам перечитывает /me.
      if (this.pendingSessionRecheck && online) await this.reopenSession();
      return;
    }

    const epoch = this.sessionEpoch;
    if (this.state.restoredFilterPending) {
      // Неподтверждённый фильтр: сначала список своих проектов, потом доска.
      await this.verifyRestoredFilter(epoch);
      return;
    }
    await Promise.all([this.loadProjects(), this.loadBoard(true)]);
    if (epoch !== this.sessionEpoch) return;
    if (this.state.history.expanded) {
      await this.reloadHistory();
      if (epoch !== this.sessionEpoch) return;
    }
    this.setState({ unknownWriteTaskId: null });
  }
}
