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
import type { Task } from '../../shared/dto';
import { PRIORITIES, STATUSES, type Status } from '../../shared/enums';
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
import { BoardPager, GroupHeader, HistorySection, PeriodSelector, ReadStateNotices } from './BoardShared';
import { TaskCard } from './TaskCard';
import { FOCUS_RING, StatusDot, statusColor } from './primitives';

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
  return (
    <div className="mb-3 min-h-[24px] text-xs">
      <ReadStateNotices controller={controller} state={state} />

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
  state,
  controller,
  children,
}: {
  status: Status;
  count: number;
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

      {status === 'DONE' ? (
        <div className="mb-2">
          <PeriodSelector controller={controller} state={state} />
        </div>
      ) : null}

      <div className="min-h-[80px]">{children}</div>
    </section>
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
