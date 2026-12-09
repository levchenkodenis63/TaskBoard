import { useMemo, type ReactNode } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import type { Project, Task } from '../../shared/dto';
import { PRIORITIES, STATUSES, type Priority, type Status } from '../../shared/enums';
import type { BoardController, BoardState } from '../board/controller';
import {
  findTask,
  groupTasks,
  indexProjects,
  isGroupOpen,
  isSearchActive,
  projectTagFor,
} from '../board/model';
import { STATUS_LABELS } from '../board/types';
import { DONE_PERIODS } from '../api/types';
import { TaskCard } from './TaskCard';
import {
  BUTTON_BASE,
  FOCUS_RING,
  PriorityIcon,
  StatusDot,
  priorityLabel,
  statusColor,
} from './primitives';

const COLUMN_PREFIX = 'column:';

export interface BoardViewProps {
  controller: BoardController;
  state: BoardState;
  onOpenTask: (task: Task) => void;
}

/** Доска: три колонки, группы по приоритетам, DnD и история DONE. */
export function BoardView({ controller, state, onOpenTask }: BoardViewProps) {
  const grouped = useMemo(() => groupTasks(state.board.tasks), [state.board.tasks]);
  const projectsById = useMemo(() => indexProjects(state.projects), [state.projects]);
  const searchActive = isSearchActive(state.query);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const overId = event.over ? String(event.over.id) : '';
    if (!overId.startsWith(COLUMN_PREFIX)) return;
    const target = overId.slice(COLUMN_PREFIX.length);
    if (!(STATUSES as readonly string[]).includes(target)) return;
    const task = findTask(state.board.tasks, String(event.active.id));
    if (!task) return;
    // drop вне цели и в исходный статус не создают запись
    if (task.status === target) return;
    void controller.changeTaskStatus(task.id, target as Status);
  };

  const handleStatusChange = (task: Task, status: Status) => {
    void controller.changeTaskStatus(task.id, status);
  };

  return (
    <div className="flex min-w-0 flex-col">
      <BoardStatusLine controller={controller} state={state} searchActive={searchActive} />

      <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
        <div className="flex items-start gap-3 overflow-x-auto pb-2">
          {STATUSES.map((status) => (
            <BoardColumn
              key={status}
              status={status}
              count={state.board.counts[status] ?? 0}
              showPeriod={status === 'DONE'}
              state={state}
              controller={controller}
            >
              {PRIORITIES.map((priority) => {
                const tasks = grouped[status][priority];
                const total = state.board.groupCounts[status]?.[priority] ?? 0;
                const open = isGroupOpen(state.settings, status, priority, {
                  searchActive,
                  matches: tasks.length,
                });
                return (
                  <section key={priority} className="mb-1">
                    <GroupHeader
                      status={status}
                      priority={priority}
                      count={total}
                      matches={searchActive ? tasks.length : null}
                      open={open}
                      onToggle={() => controller.toggleGroup(status, priority)}
                    />
                    {open ? (
                      tasks.length === 0 ? (
                        <p className="px-1 pb-2 text-[11px] text-[var(--tb-muted)]">Нет задач</p>
                      ) : (
                        <ul className="space-y-1.5 pb-1.5">
                          {tasks.map((task) => (
                            <li key={task.id}>
                              <DraggableTask
                                task={task}
                                tag={projectTagFor(task, projectsById, state.filter)}
                                pending={state.pending[task.id] === true}
                                onOpen={onOpenTask}
                                onChangeStatus={handleStatusChange}
                              />
                            </li>
                          ))}
                        </ul>
                      )
                    ) : null}
                  </section>
                );
              })}

              {status === 'DONE' ? (
                <HistorySection
                  controller={controller}
                  state={state}
                  projectsById={projectsById}
                  onOpenTask={onOpenTask}
                />
              ) : null}
            </BoardColumn>
          ))}
        </div>
      </DndContext>

      <BoardPager controller={controller} state={state} />
    </div>
  );
}

function BoardStatusLine({
  controller,
  state,
  searchActive,
}: {
  controller: BoardController;
  state: BoardState;
  searchActive: boolean;
}) {
  const offline = state.offline;
  return (
    <div className="mb-3 min-h-[24px] text-xs">
      {offline ? (
        <div
          role="alert"
          className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-inset)] px-3 py-2 text-[var(--tb-muted)]"
        >
          <span>Нет сети. Показаны последние полученные данные.</span>
          <button type="button" className={`${BUTTON_BASE} min-h-[28px] px-2`} onClick={() => void controller.refresh()}>
            Обновить
          </button>
        </div>
      ) : null}

      {state.board.status === 'error' ? (
        <div
          role="alert"
          className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-inset)] px-3 py-2"
        >
          <span>{state.board.error ?? 'Не удалось загрузить доску'}</span>
          <button type="button" className={`${BUTTON_BASE} min-h-[28px] px-2`} onClick={() => void controller.refresh()}>
            Повторить
          </button>
        </div>
      ) : null}

      {state.board.status === 'loading' && state.board.tasks.length === 0 ? (
        <p role="status" className="text-[var(--tb-muted)]">
          Загрузка задач…
        </p>
      ) : null}

      {searchActive && state.board.status === 'ready' ? (
        <p className="text-[var(--tb-muted)]">
          {`Совпадений: ${state.board.matched}`}
          {state.board.tasks.length < state.board.matched
            ? ` · показано ${state.board.tasks.length}`
            : ''}
        </p>
      ) : null}

      {!searchActive && state.board.status === 'ready' && state.board.tasks.length === 0 ? (
        <p className="text-[var(--tb-muted)]">
          {state.filter.kind === 'project'
            ? 'В этом проекте ещё нет задач.'
            : state.filter.kind === 'none'
              ? 'Задач без проекта нет.'
              : 'Доска пуста — создайте первую задачу.'}
        </p>
      ) : null}
    </div>
  );
}

function BoardColumn({
  status,
  count,
  showPeriod,
  state,
  controller,
  children,
}: {
  status: Status;
  count: number;
  showPeriod: boolean;
  state: BoardState;
  controller: BoardController;
  children: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `${COLUMN_PREFIX}${status}` });

  return (
    <section
      ref={setNodeRef}
      aria-label={STATUS_LABELS[status]}
      className={`w-[300px] shrink-0 rounded-xl border bg-[var(--tb-surface)] p-2.5 transition-colors motion-reduce:transition-none md:w-auto md:flex-1 ${
        isOver ? 'border-[var(--tb-accent)] outline outline-2 outline-[var(--tb-accent)]' : 'border-[var(--tb-line)]'
      }`}
    >
      <header className="mb-2 flex items-center gap-2 px-1 pt-1 text-xs font-bold uppercase tracking-wide">
        <StatusDot status={status} />
        <h2 className="text-xs font-bold" style={{ color: statusColor(status) }}>
          {STATUS_LABELS[status]}
        </h2>
        <span
          className="ml-auto rounded bg-[var(--tb-inset)] px-2 py-0.5 text-[11px] font-medium text-[var(--tb-muted)]"
          aria-label={`${STATUS_LABELS[status]}: ${count}`}
        >
          {count}
        </span>
      </header>

      {showPeriod ? (
        <div
          role="group"
          aria-label="Период завершённых задач"
          className="mb-2 flex flex-wrap gap-1 px-1"
        >
          {DONE_PERIODS.map((period) => {
            const active = state.settings.period === period.value;
            return (
              <button
                key={period.value}
                type="button"
                aria-pressed={active}
                onClick={() => controller.setPeriod(period.value)}
                className={`rounded-md border px-2 py-1 text-[11px] ${FOCUS_RING} ${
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
      ) : null}

      <div className="min-h-[80px]">{children}</div>
    </section>
  );
}

function GroupHeader({
  status,
  priority,
  count,
  matches,
  open,
  onToggle,
}: {
  status: Status;
  priority: Priority;
  count: number;
  matches: number | null;
  open: boolean;
  onToggle: () => void;
}) {
  const label = priorityLabel(priority);
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={`${STATUS_LABELS[status]}, приоритет ${label}: ${count}${matches !== null ? `, совпадений ${matches}` : ''}`}
      onClick={onToggle}
      className={`flex w-full items-center gap-1.5 rounded-md px-1 py-1.5 text-left text-[11px] font-bold uppercase tracking-wide text-[var(--tb-muted)] hover:bg-[var(--tb-hover)] ${FOCUS_RING}`}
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

function DraggableTask({
  task,
  tag,
  pending,
  onOpen,
  onChangeStatus,
}: {
  task: Task;
  tag: { name: string; color: string | null } | null;
  pending: boolean;
  onOpen: (task: Task) => void;
  onChangeStatus: (task: Task, status: Status) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: task.id,
    data: { status: task.status },
  });
  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;

  return (
    <div ref={setNodeRef} style={style} className={isDragging ? 'relative z-10' : undefined}>
      <TaskCard
        task={task}
        tag={tag}
        pending={pending}
        dragging={isDragging}
        dragHandle={
          <button
            type="button"
            {...listeners}
            {...attributes}
            aria-label={`Перетащить ${task.key}`}
            className={`cursor-grab rounded px-1 text-[var(--tb-muted)] hover:text-[var(--tb-fg)] ${FOCUS_RING}`}
          >
            <span aria-hidden="true">⠿</span>
          </button>
        }
        onOpen={onOpen}
        onChangeStatus={onChangeStatus}
      />
    </div>
  );
}

function HistorySection({
  controller,
  state,
  projectsById,
  onOpenTask,
}: {
  controller: BoardController;
  state: BoardState;
  projectsById: Record<string, Project>;
  onOpenTask: (task: Task) => void;
}) {
  const searchActive = isSearchActive(state.query);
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
        <span className="text-[11px] text-[var(--tb-muted)]">
          {`${hidden} вне периода`}
        </span>
        <button
          type="button"
          aria-expanded={history.expanded}
          onClick={() => {
            if (history.expanded) controller.collapseHistory();
            else void controller.expandHistory();
          }}
          className={`ml-auto rounded-md border border-[var(--tb-line)] px-2 py-1 text-[11px] ${FOCUS_RING} hover:bg-[var(--tb-hover)]`}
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
              className={`${BUTTON_BASE} mt-2 w-full min-h-[32px] text-[11px]`}
            >
              {history.loadingMore ? 'Загрузка…' : 'Показать ещё'}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function BoardPager({
  controller,
  state,
}: {
  controller: BoardController;
  state: BoardState;
}) {
  if (!state.board.nextCursor) return null;
  return (
    <div className="mt-3 flex items-center gap-3">
      <button
        type="button"
        disabled={state.board.loadingMore}
        onClick={() => void controller.loadMoreBoard()}
        className={BUTTON_BASE}
      >
        {state.board.loadingMore ? 'Загрузка…' : 'Показать ещё'}
      </button>
      <span className="text-xs text-[var(--tb-muted)]">
        {`Показано ${state.board.tasks.length} из ${state.board.matched}`}
      </span>
    </div>
  );
}
