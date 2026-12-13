import type { Project, Task } from '../../shared/dto';
import { PRIORITIES, type Priority, type Status } from '../../shared/enums';
import { DONE_PERIODS } from '../api/types';
import type { BoardController, BoardState } from '../board/controller';
import { groupTasks, isSearchActive, projectTagFor } from '../board/model';
import { STATUS_LABELS } from '../board/types';
import { TaskCard } from './TaskCard';
import { BUTTON_BASE, FOCUS_RING, PriorityIcon, priorityLabel } from './primitives';

/**
 * Общие части Board и Compact (TSK-007): заголовок группы `status:priority`,
 * периоды DONE, история и пагинация. Композиция вида задаётся вызывающим.
 */

export function GroupHeader({
  status,
  priority,
  count,
  matches,
  open,
  onToggle,
  compact = false,
}: {
  status: Status;
  priority: Priority;
  count: number;
  matches: number | null;
  open: boolean;
  onToggle: () => void;
  /** Compact: тот же ключ сворачивания и доступное состояние, мельче вид. */
  compact?: boolean;
}) {
  const label = priorityLabel(priority);
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={`${STATUS_LABELS[status]}, приоритет ${label}: ${count}${matches !== null ? `, совпадений ${matches}` : ''}`}
      onClick={onToggle}
      className={`flex w-full items-center gap-1.5 rounded-md px-1 text-left text-[11px] font-bold uppercase tracking-wide text-[var(--tb-muted)] hover:bg-[var(--tb-hover)] ${
        compact ? 'min-h-[36px] py-1' : 'min-h-[32px] py-1.5'
      } ${FOCUS_RING}`}
    >
      <span aria-hidden="true" className="w-3 text-center text-sm leading-none">
        {open ? '⌄' : '›'}
      </span>
      <PriorityIcon priority={priority} />
      <span>{label}</span>
      {matches !== null ? (
        <span className="rounded bg-[var(--tb-inset)] px-1 text-[10px] font-medium normal-case">
          {`${matches} совпадений`}
        </span>
      ) : null}
      <span className="ml-auto font-medium">{count}</span>
    </button>
  );
}

/** Периоды DONE: один выбор на пользователя в Board и Compact (AC-14). */
export function PeriodSelector({
  controller,
  state,
  compact = false,
}: {
  controller: BoardController;
  state: BoardState;
  compact?: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="Период завершённых задач"
      className={`flex flex-wrap gap-1 ${compact ? 'justify-between' : 'px-1'}`}
    >
      {DONE_PERIODS.map((period) => {
        const active = state.settings.period === period.value;
        return (
          <button
            key={period.value}
            type="button"
            aria-pressed={active}
            onClick={() => controller.setPeriod(period.value)}
            className={`min-h-[36px] flex-1 rounded-md border px-2 text-[11px] ${FOCUS_RING} ${
              active
                ? 'border-[var(--tb-accent)] bg-[var(--tb-inset)] font-semibold text-[var(--tb-fg)]'
                : 'border-transparent text-[var(--tb-muted)] hover:bg-[var(--tb-hover)]'
            }`}
          >
            {period.label}
          </button>
        );
      })}
    </div>
  );
}

export function HistorySection({
  controller,
  state,
  projectsById,
  onOpenTask,
  compact = false,
}: {
  controller: BoardController;
  state: BoardState;
  projectsById: Record<string, Project>;
  onOpenTask: (task: Task) => void;
  compact?: boolean;
}) {
  const searchActive = isSearchActive(state.query);
  // Поиск смотрит все даты через view=board; история с q не совмещается.
  if (searchActive) return null;

  const history = state.history;
  const grouped = groupTasks(history.tasks);
  const hidden = state.board.hiddenDone;

  return (
    <section className="mt-2 border-t border-[var(--tb-line)] pt-2" aria-label="История завершённых задач">
      <div className="flex flex-wrap items-center gap-2 px-1">
        <h3 className="text-[11px] font-bold uppercase tracking-wide text-[var(--tb-muted)]">
          История
        </h3>
        <span className="text-[11px] text-[var(--tb-muted)]">{`${hidden} вне периода`}</span>
        <button
          type="button"
          aria-expanded={history.expanded}
          onClick={() => {
            if (history.expanded) controller.collapseHistory();
            else void controller.expandHistory();
          }}
          className={`ml-auto min-h-[32px] rounded-md border border-[var(--tb-line)] px-2 text-[11px] ${FOCUS_RING} hover:bg-[var(--tb-hover)]`}
        >
          {history.expanded ? 'Свернуть историю' : `Показать историю (${hidden})`}
        </button>
      </div>

      {history.expanded ? (
        <div className="mt-1 px-1">
          {history.status === 'loading' && history.tasks.length === 0 ? (
            <p role="status" className="text-[11px] text-[var(--tb-muted)]">
              Загрузка истории…
            </p>
          ) : null}

          {history.status === 'error' ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-[11px]">
              <span>{history.error ?? 'Не удалось загрузить историю'}</span>
              <button
                type="button"
                className={`${BUTTON_BASE} min-h-[26px] px-2 text-[11px]`}
                onClick={() => void controller.expandHistory()}
              >
                Повторить
              </button>
            </div>
          ) : null}

          {history.status === 'ready' && history.tasks.length === 0 ? (
            <p className="text-[11px] text-[var(--tb-muted)]">Старых завершённых задач нет.</p>
          ) : null}

          {PRIORITIES.map((priority) => {
            const tasks = grouped.DONE[priority];
            if (tasks.length === 0) return null;
            return (
              <section key={priority} className="mb-1">
                <h4 className="flex items-center gap-1.5 py-1 text-[11px] font-bold uppercase tracking-wide text-[var(--tb-muted)]">
                  <PriorityIcon priority={priority} />
                  {priorityLabel(priority)}
                  <span className="ml-auto font-medium">{tasks.length}</span>
                </h4>
                <ul className="space-y-1.5">
                  {tasks.map((task) => (
                    <li key={task.id}>
                      <TaskCard
                        task={task}
                        variant={compact ? 'compact' : 'board'}
                        tag={projectTagFor(task, projectsById, state.filter)}
                        pending={state.pending[task.id] === true}
                        dragging={false}
                        onOpen={onOpenTask}
                        onChangeStatus={(value, status) => {
                          void controller.changeTaskStatus(value.id, status);
                        }}
                      />
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}

          {history.nextCursor ? (
            <button
              type="button"
              disabled={history.loadingMore}
              onClick={() => void controller.loadMoreHistory()}
              className={`${BUTTON_BASE} mt-2 min-h-[36px] w-full text-[11px]`}
            >
              {history.loadingMore ? 'Загрузка…' : 'Показать ещё'}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Следующая порция основной выборки: доступна в обоих видах. */
export function BoardPager({
  controller,
  state,
}: {
  controller: BoardController;
  state: BoardState;
}) {
  if (!state.board.nextCursor) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <button
        type="button"
        disabled={state.board.loadingMore}
        onClick={() => void controller.loadMoreBoard()}
        className={`${BUTTON_BASE} min-h-[44px]`}
      >
        {state.board.loadingMore ? 'Загрузка…' : 'Показать ещё'}
      </button>
      <span className="text-xs text-[var(--tb-muted)]">
        {`Показано ${state.board.tasks.length} из ${state.board.matched}`}
      </span>
    </div>
  );
}

/** Потеря сети, ошибка выборки и загрузка: различимые состояния с повтором. */
export function ReadStateNotices({
  controller,
  state,
}: {
  controller: BoardController;
  state: BoardState;
}) {
  return (
    <>
      {state.offline ? (
        <div
          role="alert"
          className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-inset)] px-3 py-2 text-xs text-[var(--tb-muted)]"
        >
          <span>Нет сети. Показаны последние полученные данные.</span>
          <button
            type="button"
            className={`${BUTTON_BASE} min-h-[28px] px-2`}
            onClick={() => void controller.refresh()}
          >
            Обновить
          </button>
        </div>
      ) : null}

      {state.board.status === 'error' ? (
        <div
          role="alert"
          className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-inset)] px-3 py-2 text-xs"
        >
          <span>{state.board.error ?? 'Не удалось загрузить доску'}</span>
          <button
            type="button"
            className={`${BUTTON_BASE} min-h-[28px] px-2`}
            onClick={() => void controller.refresh()}
          >
            Повторить
          </button>
        </div>
      ) : null}

      {state.board.status === 'loading' && state.board.tasks.length === 0 ? (
        <p role="status" className="text-xs text-[var(--tb-muted)]">
          Загрузка задач…
        </p>
      ) : null}
    </>
  );
}

/**
 * Состояние связи устройства (TSK-010, PWA-04): известная недоступность сети.
 * Запись при этом недоступна, а после восстановления связи обновление
 * запускается событием `online`. Сбой чтения показывает ReadStateNotices.
 */
export function ConnectionStatus({
  connection,
  readFailed,
}: {
  connection: 'online' | 'offline';
  readFailed: boolean;
}) {
  if (connection !== 'offline' || readFailed) return null;
  return (
    <p
      role="status"
      className="border-b border-[var(--tb-line)] bg-[var(--tb-inset)] px-3 py-2 text-xs text-[var(--tb-muted)] sm:px-5"
    >
      Нет сети. Изменения недоступны до восстановления соединения, данные обновятся после него.
    </p>
  );
}
