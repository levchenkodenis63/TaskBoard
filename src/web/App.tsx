import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Task } from '../shared/dto';
import { createApiClient } from './api/client';
import { createBoardController, type BoardController, type BoardState } from './board/controller';
import { resolveView, type StorageLike } from './board/settings';
import { isSearchActive } from './board/model';
import { useBoardState } from './board/useBoard';
import { BoardView } from './components/BoardView';
import { CompactView } from './components/CompactView';
import { ConnectionStatus } from './components/BoardShared';
import { Modal } from './components/Modal';
import { ProjectsPanel, ProjectSelect } from './components/ProjectsPanel';
import { QuickCreate } from './components/QuickCreate';
import { TaskEditorDialog } from './components/TaskEditorDialog';
import { ProjectDialog } from './components/ProjectDialog';
import { ViewSettings } from './components/ViewSettings';
import { BUTTON_BASE, FOCUS_RING } from './components/primitives';
import { createNoticeTimers, shouldAutoDismissNotice } from './components/useNoticeTimeout';
import { startSync } from './pwa/sync';
import { createSessionChannel } from './pwa/session-channel';

function browserStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Ширина окна в CSS px: только для адаптивного default и подсказок. */
function useViewportWidth(): number {
  const [width, setWidth] = useState(() =>
    typeof window === 'undefined' ? 1024 : window.innerWidth,
  );
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);
  return width;
}

type EditorState =
  | { mode: 'create'; summary?: string }
  | { mode: 'edit'; task: Task }
  | null;
type ProjectDialogState = { mode: 'create' } | { mode: 'edit'; id: string } | null;

/**
 * Web-ссылка «Открыть задачу» из бота (TSK-008, BOT-06): `/tasks/{uuid}`.
 * Принимается только ровно один сегмент с UUID, без query, хэша и потомков,
 * поэтому из URL нельзя передать чужой путь или параметры.
 */
const TASK_DEEP_LINK_RE =
  /^\/tasks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;

export function parseTaskDeepLink(pathname: string): string | null {
  if (typeof pathname !== 'string') return null;
  const match = TASK_DEEP_LINK_RE.exec(pathname);
  const id = match?.[1];
  return id ? id.toLowerCase() : null;
}

/** Возврат в существующий OIDC — только проверенный относительный путь. */
export function deepLinkLoginPath(taskId: string): string {
  return `/auth/telegram/start?return=${encodeURIComponent(`/tasks/${taskId}`)}`;
}

/** Метка однократного авто-перехода, чтобы прямой вход не зацикливался. */
const DEEP_LINK_REDIRECT_KEY = 'taskboard:deep-link-redirect';
/** Флаг без данных задачи: в sessionStorage не остаётся идентификатор ссылки. */
const DEEP_LINK_REDIRECTED = '1';

export type DeepLinkStatus = 'none' | 'idle' | 'loading' | 'ready' | 'unavailable';

export interface DeepLinkState {
  readonly status: DeepLinkStatus;
  readonly task: Task | null;
}

export type SessionStatusLike = 'loading' | 'anonymous' | 'expired' | 'ready' | 'error';

export interface DeepLinkRequest {
  readonly taskId: string;
  readonly userId: string | null;
  /** Номер попытки: смена сессии или новая загрузка делают ответ устаревшим. */
  readonly epoch: number;
}

export interface DeepLinkContext {
  readonly session: SessionStatusLike;
  readonly userId: string | null;
}

/**
 * Можно ли применить прочитанную задачу к экрану (TSK-008, BOT-06).
 * Поздний ответ не открывает карточку, если сессия уже не готова (logout, 401,
 * истёкшая сессия), сменился пользователь или запрос заменён новым.
 */
export function canApplyDeepLinkTask(
  request: DeepLinkRequest,
  context: DeepLinkContext,
  currentEpoch: number,
): boolean {
  if (request.epoch !== currentEpoch) return false;
  if (context.session !== 'ready') return false;
  if (context.userId === null || context.userId !== request.userId) return false;
  return true;
}

/**
 * Задача для штатного редактора: только успешно загруженная карточка.
 * Загрузка, недоступность и закрытая ссылка редактор не открывают.
 */
export function deepLinkEditorTask(state: DeepLinkState): Task | null {
  return state.status === 'ready' ? state.task : null;
}

/**
 * Метка однократного авто-перехода хранится без идентификатора задачи:
 * в sessionStorage не остаётся личных данных из ссылки (PWA-07).
 */
function hasRedirectAttempt(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.sessionStorage.getItem(DEEP_LINK_REDIRECT_KEY) === DEEP_LINK_REDIRECTED;
  } catch {
    return true;
  }
}

function markRedirectAttempt(): void {
  try {
    window.sessionStorage.setItem(DEEP_LINK_REDIRECT_KEY, DEEP_LINK_REDIRECTED);
  } catch {
    // Приватный режим без storage: авто-переход выполняется один раз за загрузку.
  }
}

/** Единственная точка входа SPA: сессия, доска, проекты и редакторы. */
export function App() {
  const sessionChannel = useMemo(
    () =>
      createSessionChannel({
        storage: browserStorage(),
        storageTarget: typeof window === 'undefined' ? null : window,
      }),
    [],
  );
  const controller = useMemo(
    () =>
      createBoardController({
        client: createApiClient(),
        storage: browserStorage(),
        notifySessionChange: () => sessionChannel.publish('logout'),
      }),
    [sessionChannel],
  );
  const state = useBoardState(controller);
  const width = useViewportWidth();

  const deepLinkTaskId = useMemo(
    () => (typeof window === 'undefined' ? null : parseTaskDeepLink(window.location.pathname)),
    [],
  );
  const [deepLink, setDeepLink] = useState<DeepLinkState>(() =>
    deepLinkTaskId ? { status: 'idle', task: null } : { status: 'none', task: null },
  );
  const redirectAttempted = useRef(false);
  const wasReady = useRef(false);
  const deepLinkEpoch = useRef(0);
  const deepLinkRequest = useRef<DeepLinkRequest | null>(null);
  const [deepLinkRetry, setDeepLinkRetry] = useState(0);
  if (state.session === 'ready') wasReady.current = true;
  const sessionRef = useRef({ session: state.session, userId: state.userId });
  sessionRef.current = { session: state.session, userId: state.userId };

  useEffect(() => {
    void controller.start();
  }, [controller]);

  // Тема применяется к корню документа; без ручного выбора действует системная.
  useEffect(() => {
    const root = document.documentElement;
    if (state.settings.theme === 'system') delete root.dataset.theme;
    else root.dataset.theme = state.settings.theme;
  }, [state.settings.theme]);

  // Синхронизация по событиям возврата (TSK-010): visibilitychange, focus,
  // pageshow из BFCache и online объединяются в один процесс обновления.
  // Скрытая вкладка фоновых чтений не инициирует; потеря связи видна сразу.
  useEffect(
    () =>
      startSync({
        // Возвращается фактическое обещание: координатор ждёт сетевые чтения.
        refresh: () => controller.refresh(),
        isBusy: () => controller.isRefreshing(),
        isVisible: () => document.visibilityState === 'visible',
        windowTarget: window,
        documentTarget: document,
        onOffline: () => controller.markOffline(),
      }),
    [controller],
  );

  // Смена сессии в соседней вкладке: приватный снимок скрывается сразу,
  // текущая сессия перечитывается без данных прежнего пользователя.
  useEffect(() => sessionChannel.subscribe(() => controller.invalidateSession()), [
    sessionChannel,
    controller,
  ]);

  // Возврат из BFCache: сессия подтверждается до показа прежнего снимка.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void controller.revalidateSession();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [controller]);

  // Прямой переход по ссылке без сессии: один переход в существующий OIDC
  // с проверенным относительным return; повторно не перенаправляем.
  useEffect(() => {
    if (!deepLinkTaskId || redirectAttempted.current) return;
    if (state.session !== 'anonymous' && state.session !== 'expired') return;
    // После выхода авто-переход не повторяется: ссылка остаётся в кнопке входа.
    if (wasReady.current) return;
    if (hasRedirectAttempt()) return;
    redirectAttempted.current = true;
    markRedirectAttempt();
    window.location.assign(deepLinkLoginPath(deepLinkTaskId));
  }, [deepLinkTaskId, state.session]);

  // Чтение задачи: одна попытка на пару «ссылка + пользователь». Ответ
  // применяется только к той же сессии, тому же пользователю и той же попытке,
  // поэтому поздний ответ после logout/401/смены пользователя карточку не
  // открывает, а неудачная загрузка не зацикливается.
  useEffect(() => {
    if (!deepLinkTaskId) return;

    if (state.session !== 'ready' || state.userId === null) {
      deepLinkEpoch.current += 1;
      deepLinkRequest.current = null;
      setDeepLink((current) =>
        current.status === 'idle' || current.status === 'none'
          ? current
          : { status: 'idle', task: null },
      );
      return;
    }

    const active = deepLinkRequest.current;
    if (active && active.userId === state.userId && active.taskId === deepLinkTaskId) {
      return;
    }

    deepLinkEpoch.current += 1;
    const request: DeepLinkRequest = {
      taskId: deepLinkTaskId,
      userId: state.userId,
      epoch: deepLinkEpoch.current,
    };
    deepLinkRequest.current = request;
    setDeepLink({ status: 'loading', task: null });

    void controller.loadTask(deepLinkTaskId).then((task) => {
      if (deepLinkRequest.current !== request) return;
      if (!canApplyDeepLinkTask(request, sessionRef.current, deepLinkEpoch.current)) return;
      setDeepLink(task ? { status: 'ready', task } : { status: 'unavailable', task: null });
    });
  }, [controller, deepLinkRetry, deepLinkTaskId, state.session, state.userId]);

  const retryDeepLink = useCallback(() => {
    deepLinkRequest.current = null;
    setDeepLink({ status: 'idle', task: null });
    setDeepLinkRetry((attempt) => attempt + 1);
  }, []);

  if (state.session === 'loading') {
    return (
      <SessionFrame>
        <p role="status" className="text-sm text-[var(--tb-muted)]">
          Загрузка…
        </p>
      </SessionFrame>
    );
  }

  if (state.session === 'anonymous' || state.session === 'expired') {
    const loginHref = deepLinkTaskId
      ? deepLinkLoginPath(deepLinkTaskId)
      : '/auth/telegram/start';
    return (
      <SessionFrame>
        <p className="mb-2 text-sm text-[var(--tb-muted)]">
          {state.session === 'expired'
            ? 'Сессия истекла. Войдите снова, чтобы увидеть свою доску.'
            : state.logoutPending
              ? 'Приватные данные убраны с экрана, но сервер не подтвердил выход.'
              : deepLinkTaskId
                ? 'Чтобы открыть задачу из Telegram, войдите снова.'
                : 'Войдите через Telegram, чтобы открыть свою доску задач.'}
        </p>
        {state.logoutPending ? (
          <div className="mb-4 flex flex-col items-center gap-2">
            <p role="alert" className="text-xs text-[var(--tb-danger)]">
              {state.logoutError ?? 'Выход не подтверждён сервером.'}
            </p>
            <button
              type="button"
              className={BUTTON_BASE}
              onClick={() => void controller.retryLogout()}
            >
              Повторить выход
            </button>
          </div>
        ) : null}
        <a
          href={loginHref}
          className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[var(--tb-accent)] px-4 text-sm font-semibold text-white"
        >
          Войти через Telegram
        </a>
      </SessionFrame>
    );
  }

  if (state.session === 'error') {
    return (
      <SessionFrame>
        <p role="alert" className="mb-4 text-sm text-[var(--tb-danger)]">
          {state.sessionMessage ?? 'Не удалось проверить сессию'}
        </p>
        <button type="button" className={BUTTON_BASE} onClick={() => void controller.retrySession()}>
          Повторить
        </button>
      </SessionFrame>
    );
  }

  // Возврат из BFCache: до подтверждения сессии прежний снимок не показывается.
  if (state.sessionCheck === 'pending') {
    return (
      <SessionFrame>
        <p role="status" className="text-sm text-[var(--tb-muted)]">
          Проверяем сессию…
        </p>
      </SessionFrame>
    );
  }

  return (
    <BoardScreen
      key={state.userId ?? 'anonymous'}
      controller={controller}
      state={state}
      width={width}
      deepLink={deepLink}
      onRetryDeepLink={retryDeepLink}
    />
  );
}

function SessionFrame({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[var(--tb-bg)] p-4 text-[var(--tb-fg)]">
      <div className="w-full max-w-md rounded-2xl border border-[var(--tb-line)] bg-[var(--tb-surface)] p-6 text-center">
        <h1 className="mb-2 text-2xl font-bold tracking-tight">TaskBoard</h1>
        {children}
      </div>
    </div>
  );
}

function BoardScreen({
  controller,
  state,
  width,
  deepLink,
  onRetryDeepLink,
}: {
  controller: BoardController;
  state: BoardState;
  width: number;
  deepLink: DeepLinkState;
  onRetryDeepLink: () => void;
}) {
  const [editor, setEditor] = useState<EditorState>(null);
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const openedDeepLink = useRef<string | null>(null);

  // Своя задача из ссылки открывается в штатном редакторе ровно один раз и
  // только после успешной загрузки; чужой, отсутствующий UUID и сбой сети
  // нейтрально сообщают о недоступности без редактора.
  const deepLinkTask = deepLinkEditorTask(deepLink);
  useEffect(() => {
    if (!deepLinkTask) return;
    if (openedDeepLink.current === deepLinkTask.id) return;
    openedDeepLink.current = deepLinkTask.id;
    setEditor({ mode: 'edit', task: deepLinkTask });
  }, [deepLinkTask]);

  const openTask = (task: Task) => {
    setEditor({ mode: 'edit', task });
    // Чтение по UUID: карточка может быть вне текущего поиска или страницы.
    void controller.loadTask(task.id);
  };

  const view = resolveView(state.settings.view, width);
  const filter = state.filter;
  const activeProject =
    filter.kind === 'project'
      ? state.projects.find((project) => project.id === filter.id) ?? null
      : null;
  const title =
    filter.kind === 'all'
      ? 'Все задачи'
      : filter.kind === 'none'
        ? 'Без проекта'
        : activeProject?.name ?? 'Проект';
  // Узкий экран и Compact: боковая панель скрыта, нужен компактный выбор.
  const showProjectBar = view === 'compact' || width < 768;

  const dialogProject =
    projectDialog?.mode === 'edit'
      ? state.projects.find((project) => project.id === projectDialog.id)
      : undefined;

  return (
    <div className="flex min-h-screen flex-col bg-[var(--tb-bg)] text-[var(--tb-fg)]">
      <header className="flex min-h-[56px] flex-wrap items-center gap-2 border-b border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 py-2 sm:gap-3 sm:px-5">
        <h1 className="text-lg font-bold tracking-tight">TaskBoard</h1>
        <div className="order-3 w-full min-w-0 sm:order-none sm:w-auto sm:flex-1">
          <SearchField controller={controller} state={state} />
        </div>
        <button
          type="button"
          className={BUTTON_BASE}
          aria-label="Настройки: тема, вид, выход"
          onClick={() => setSettingsOpen(true)}
        >
          <span aria-hidden="true">⚙</span>
          <span className="hidden sm:inline">Настройки</span>
        </button>
        <button type="button" className={BUTTON_BASE} onClick={() => void controller.logout()}>
          Выйти
        </button>
      </header>

      <ConnectionStatus
        connection={state.connection}
        readFailed={state.offline || state.board.status === 'error'}
      />

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <aside className="hidden w-[224px] shrink-0 border-r border-[var(--tb-line)] bg-[var(--tb-surface)] p-3 md:block">
          <ProjectsPanel
            controller={controller}
            state={state}
            onCreateProject={() => setProjectDialog({ mode: 'create' })}
            onEditProject={(project) => setProjectDialog({ mode: 'edit', id: project.id })}
          />
        </aside>

        <main className="min-w-0 flex-1 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:p-5">
          {deepLink.status === 'loading' ? (
            <p role="status" className="mb-3 text-xs text-[var(--tb-muted)]">
              Открываем задачу из ссылки…
            </p>
          ) : null}
          {deepLink.status === 'unavailable' ? (
            <div
              role="alert"
              className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 py-2 text-xs"
            >
              <span>Задача недоступна: возможно, ссылка неверна или задача удалена.</span>
              <button
                type="button"
                className={`${BUTTON_BASE} min-h-[28px] px-2`}
                onClick={onRetryDeepLink}
              >
                Повторить
              </button>
            </div>
          ) : null}
          <div className="mb-3 flex flex-wrap items-start gap-2">
            <div className="min-w-0">
              <h2 className="text-xl font-bold tracking-tight">{title}</h2>
              <p className="text-xs text-[var(--tb-muted)]">
                {isSearchActive(state.query)
                  ? 'Результаты поиска по всем статусам и датам'
                  : 'Завершённые задачи — за выбранный период'}
              </p>
            </div>
            {view === 'board' ? (
              <div className="ml-auto flex flex-wrap gap-2">
                <button
                  type="button"
                  className={BUTTON_BASE}
                  onClick={() => controller.setAllGroupsCollapsed(true)}
                >
                  Свернуть всё
                </button>
                <button
                  type="button"
                  className={BUTTON_BASE}
                  onClick={() => controller.setAllGroupsCollapsed(false)}
                >
                  Развернуть всё
                </button>
                <button
                  type="button"
                  className={BUTTON_BASE}
                  aria-label="Обновить данные"
                  onClick={() => void controller.refresh()}
                >
                  <span aria-hidden="true">⟳</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                className={`${BUTTON_BASE} ml-auto`}
                aria-label="Обновить данные"
                onClick={() => void controller.refresh()}
              >
                <span aria-hidden="true">⟳</span>
              </button>
            )}
          </div>

          {showProjectBar ? (
            <div className="mb-3 flex items-end gap-2">
              <ProjectSelect controller={controller} state={state} />
              <button
                type="button"
                className={`${BUTTON_BASE} min-h-[38px] shrink-0`}
                onClick={() => setProjectsOpen(true)}
              >
                Проекты
              </button>
            </div>
          ) : null}

          {state.restoredFilterPending ? (
            <div
              role="status"
              className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 py-2 text-xs"
            >
              <span>
                {state.projectsStatus === 'error'
                  ? 'Не удалось проверить сохранённый проект. Фильтр сохранён на устройстве.'
                  : 'Проверяем сохранённый фильтр проекта…'}
              </span>
              {state.projectsStatus === 'error' ? (
                <>
                  <span role="alert" className="text-[var(--tb-danger)]">
                    {state.projectsError ?? 'Список проектов недоступен'}
                  </span>
                  <button
                    type="button"
                    className={`${BUTTON_BASE} min-h-[28px] px-2`}
                    onClick={() => void controller.retryRestoredFilter()}
                  >
                    Повторить
                  </button>
                </>
              ) : null}
            </div>
          ) : null}

          {state.restoredFilterPending ? null : view === 'board' ? (
            <>
              <div className="mb-3 flex flex-wrap items-start gap-2">
                <QuickCreate controller={controller} state={state} onOpenTask={openTask} />
                <button
                  type="button"
                  className={`${BUTTON_BASE} min-h-[38px]`}
                  onClick={() => setEditor({ mode: 'create' })}
                >
                  <span aria-hidden="true">＋</span> Задача
                </button>
              </div>
              <BoardView controller={controller} state={state} onOpenTask={openTask} />
            </>
          ) : (
            <CompactView
              controller={controller}
              state={state}
              onOpenTask={openTask}
              onCreateTask={(initialSummary) => setEditor({ mode: 'create', summary: initialSummary })}
            />
          )}
        </main>
      </div>

      <Notices controller={controller} state={state} />

      {settingsOpen ? (
        <ViewSettings
          controller={controller}
          state={state}
          width={width}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

      {projectsOpen ? (
        <Modal title="Проекты" onClose={() => setProjectsOpen(false)}>
          <ProjectsPanel
            controller={controller}
            state={state}
            onCreateProject={() => {
              setProjectsOpen(false);
              setProjectDialog({ mode: 'create' });
            }}
            onEditProject={(project) => {
              setProjectsOpen(false);
              setProjectDialog({ mode: 'edit', id: project.id });
            }}
          />
          <button
            type="button"
            className={`${BUTTON_BASE} mt-3 min-h-[44px] w-full`}
            onClick={() => setProjectsOpen(false)}
          >
            Готово
          </button>
        </Modal>
      ) : null}

      {editor ? (
        <TaskEditorDialog
          mode={editor.mode}
          task={editor.mode === 'edit' ? editor.task : undefined}
          controller={controller}
          state={state}
          initialProjectId={state.filter.kind === 'project' ? state.filter.id : null}
          initialSummary={editor.mode === 'create' ? editor.summary : undefined}
          onClose={() => setEditor(null)}
        />
      ) : null}

      {projectDialog ? (
        <ProjectDialog
          mode={projectDialog.mode}
          project={dialogProject}
          controller={controller}
          state={state}
          onClose={() => setProjectDialog(null)}
        />
      ) : null}
    </div>
  );
}

function SearchField({ controller, state }: { controller: BoardController; state: BoardState }) {
  const hasText = state.searchInput.length > 0 || state.query.length > 0;
  return (
    <div className="relative flex items-center">
      <label htmlFor="board-search" className="sr-only">
        Поиск по задачам
      </label>
      <input
        id="board-search"
        type="search"
        role="searchbox"
        value={state.searchInput}
        placeholder="Поиск по задачам"
        onChange={(event) => controller.setSearchInput(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void controller.submitSearch();
          } else if (event.key === 'Escape') {
            void controller.clearSearch();
          }
        }}
        className={`min-h-[38px] w-full rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 pr-9 text-sm sm:w-[260px] ${FOCUS_RING}`}
      />
      {hasText ? (
        <button
          type="button"
          aria-label="Очистить поиск"
          onClick={() => void controller.clearSearch()}
          className={`absolute right-1 rounded px-2 py-1 text-[var(--tb-muted)] ${FOCUS_RING}`}
        >
          <span aria-hidden="true">×</span>
        </button>
      ) : null}
      {state.searchPending ? (
        <span className="sr-only" role="status">
          Идёт поиск
        </span>
      ) : null}
    </div>
  );
}

function Notices({ controller, state }: { controller: BoardController; state: BoardState }) {
  // Подтверждения успеха скрываются сами через 8 секунд; у каждого свой отсчёт.
  const timers = useMemo(
    () => createNoticeTimers({ onTimeout: (id) => controller.dismissNotice(id) }),
    [controller],
  );
  const autoIds = useMemo(
    () => state.notices.filter(shouldAutoDismissNotice).map((notice) => notice.id),
    [state.notices],
  );
  useEffect(() => {
    timers.sync(autoIds);
  }, [timers, autoIds]);
  // Уход из сессии размонтирует экран доски: отсчёты старой сессии не мешают новой.
  useEffect(() => () => timers.clear(), [timers]);

  if (state.notices.length === 0) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] left-1/2 z-40 flex w-[min(92vw,440px)] -translate-x-1/2 flex-col gap-2"
    >
      {state.notices.map((notice) => (
        <div
          key={notice.id}
          className={`flex flex-wrap items-center gap-2 rounded-lg border bg-[var(--tb-surface)] px-3 py-2 text-xs shadow-lg ${
            notice.kind === 'error' ? 'border-[var(--tb-danger)]' : 'border-[var(--tb-line)]'
          }`}
        >
          <span className={notice.kind === 'error' ? 'text-[var(--tb-danger)]' : undefined}>
            {notice.message}
          </span>
          {notice.needsRefresh ? (
            <button
              type="button"
              className={`${BUTTON_BASE} min-h-[26px] px-2 text-[11px]`}
              onClick={() => void controller.refresh()}
            >
              Обновить
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Скрыть сообщение"
            className={`ml-auto rounded px-1 text-[var(--tb-muted)] ${FOCUS_RING}`}
            onClick={() => controller.dismissNotice(notice.id)}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      ))}
    </div>
  );
}
