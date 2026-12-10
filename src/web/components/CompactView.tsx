import { useMemo, useState } from 'react';
import type { Task } from '../../shared/dto';
import { PRIORITIES, STATUSES } from '../../shared/enums';
import type { BoardController, BoardState } from '../board/controller';
import { NEW_TASK_KEY } from '../board/controller';
import {
  groupTasks,
  indexProjects,
  isGroupOpen,
  isSearchActive,
  projectTagFor,
  statusMatchCounts,
} from '../board/model';
import { STATUS_LABELS } from '../board/types';
import { BoardPager, GroupHeader, HistorySection, PeriodSelector, ReadStateNotices } from './BoardShared';
import { QuickCreate } from './QuickCreate';
import { TaskCard } from './TaskCard';
import { BUTTON_BASE, FOCUS_RING, StatusDot, statusColor } from './primitives';

export interface CompactViewProps {
  controller: BoardController;
  state: BoardState;
  onOpenTask: (task: Task) => void;
  /** Общий редактор: создание с переданным Summary, все переходы и смена приоритета. */
  onCreateTask: (initialSummary: string) => void;
}

/**
 * Compact View (UI_SPEC §2, AC-12—AC-14): три счётчика-переключателя статуса,
 * список выбранного статуса по приоритетам на общем состоянии доски,
 * закреплённый CTA, периоды и история DONE. DnD остаётся только в Board.
 */
export function CompactView({ controller, state, onOpenTask, onCreateTask }: CompactViewProps) {
  const [quickOpen, setQuickOpen] = useState(false);
  // Текст быстрого ввода живёт здесь, чтобы передать его в полный редактор.
  const [quickSummary, setQuickSummary] = useState('');
  const grouped = useMemo(() => groupTasks(state.board.tasks), [state.board.tasks]);
  const projectsById = useMemo(() => indexProjects(state.projects), [state.projects]);
  const searchActive = isSearchActive(state.query);
  const status = state.settings.compactStatus;
  const tasks = grouped[status];
  const visible = PRIORITIES.reduce((total, priority) => total + tasks[priority].length, 0);
  const matches = statusMatchCounts(state.board.tasks);
  const hidden = state.board.hiddenDone;
  // Пока быстрый ввод сохраняется, форма остаётся открытой, а выход — закрытым.
  const quickPending = state.pending[NEW_TASK_KEY] === true;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div
        role="group"
        aria-label="Статус задач в компактном виде"
        className="grid grid-cols-3 gap-1 rounded-xl border border-[var(--tb-line)] bg-[var(--tb-surface)] p-1"
      >
        {STATUSES.map((value) => {
          const active = status === value;
          const count = state.board.counts[value] ?? 0;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={active}
              onClick={() => controller.setCompactStatus(value)}
              className={`flex min-h-[56px] flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[11px] font-semibold uppercase tracking-wide ${FOCUS_RING} ${
                active
                  ? 'bg-[var(--tb-inset)] text-[var(--tb-fg)] outline outline-2 outline-[var(--tb-accent)]'
                  : 'text-[var(--tb-muted)] hover:bg-[var(--tb-hover)]'
              }`}
            >
              <span className="flex items-center gap-1">
                <StatusDot status={value} />
                {STATUS_LABELS[value]}
              </span>
              <span className="text-xl font-bold" style={{ color: statusColor(value) }}>
                {count}
              </span>
              <span className="sr-only">{`задач: ${count}`}</span>
            </button>
          );
        })}
      </div>

      {status === 'DONE' ? (
        <div className="rounded-xl border border-[var(--tb-line)] bg-[var(--tb-surface)] p-2">
          <PeriodSelector controller={controller} state={state} compact />
          <p className="mt-1 px-1 text-[11px] text-[var(--tb-muted)]">
            {`За период: ${state.board.counts.DONE ?? 0}`}
            {' · '}
            {`Вне периода: ${hidden}`}
          </p>
        </div>
      ) : null}

      {searchActive ? (
        <div
          role="status"
          className="rounded-xl border border-[var(--tb-line)] bg-[var(--tb-surface)] p-2 text-xs"
        >
          <p>
            {`Совпадений: ${state.board.matched}`}
            {state.board.tasks.length < state.board.matched
              ? ` · показано ${state.board.tasks.length}`
              : ''}
          </p>
          <p className="mt-0.5 text-[11px] text-[var(--tb-muted)]">
            Совпадения ищутся по всем статусам и датам; счётчики выше — общие.
          </p>
          {STATUSES.filter((value) => value !== status && matches[value] > 0).length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {STATUSES.filter((value) => value !== status && matches[value] > 0).map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => controller.setCompactStatus(value)}
                  className={`min-h-[36px] rounded-md border border-[var(--tb-line)] px-2 text-[11px] hover:bg-[var(--tb-hover)] ${FOCUS_RING}`}
                >
                  {`${STATUS_LABELS[value]}: ${matches[value]}`}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="sticky top-0 z-20 -mx-1 bg-[var(--tb-bg)] px-1 py-1">
        {quickOpen ? (
          <div className="rounded-xl border border-[var(--tb-line)] bg-[var(--tb-surface)] p-2">
            <QuickCreate
              controller={controller}
              state={state}
              onOpenTask={onOpenTask}
              summary={quickSummary}
              onSummaryChange={setQuickSummary}
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={`${BUTTON_BASE} min-h-[44px] flex-1 disabled:opacity-50`}
                disabled={quickPending}
                onClick={() => {
                  // Пустой ввод не подставляет пробелы; иначе текст передаётся как есть.
                  const summary = quickSummary.trim().length > 0 ? quickSummary : '';
                  setQuickOpen(false);
                  setQuickSummary('');
                  onCreateTask(summary);
                }}
              >
                Полный редактор
              </button>
              <button
                type="button"
                className={`${BUTTON_BASE} min-h-[44px] disabled:opacity-50`}
                disabled={quickPending}
                onClick={() => {
                  setQuickOpen(false);
                  setQuickSummary('');
                }}
              >
                Отмена
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setQuickSummary('');
              setQuickOpen(true);
            }}
            className={`min-h-[44px] w-full rounded-xl bg-[var(--tb-accent)] px-4 text-sm font-semibold text-white ${FOCUS_RING}`}
          >
            <span aria-hidden="true">＋</span> Новая задача
          </button>
        )}
      </div>

      <ReadStateNotices controller={controller} state={state} />

      {state.board.status === 'ready' && visible === 0 && !state.board.nextCursor ? (
        <p className="px-1 text-xs text-[var(--tb-muted)]">
          {searchActive
            ? 'В этом статусе совпадений нет.'
            : status === 'DONE'
              ? 'За выбранный период завершённых задач нет.'
              : state.filter.kind === 'project'
                ? 'В этом проекте таких задач нет.'
                : state.filter.kind === 'none'
                  ? 'Задач без проекта нет.'
                  : 'Здесь пока нет задач — создайте первую.'}
        </p>
      ) : null}

      <section aria-label={`Список задач: ${STATUS_LABELS[status]}`} className="min-w-0">
        {PRIORITIES.map((priority) => {
          const groupTasksList = tasks[priority];
          const total = state.board.groupCounts[status]?.[priority] ?? 0;
          const open = isGroupOpen(state.settings, status, priority, {
            searchActive,
            matches: groupTasksList.length,
          });
          return (
            <section key={priority} className="mb-0.5">
              <GroupHeader
                status={status}
                priority={priority}
                count={total}
                matches={searchActive ? groupTasksList.length : null}
                open={open}
                onToggle={() => controller.toggleGroup(status, priority)}
                compact
              />
              {open && groupTasksList.length > 0 ? (
                <ul className="space-y-1.5 pb-1.5">
                  {groupTasksList.map((task) => (
                    <li key={task.id}>
                      <TaskCard
                        task={task}
                        variant="compact"
                        tag={projectTagFor(task, projectsById, state.filter)}
                        pending={state.pending[task.id] === true}
                        dragging={false}
                        onOpen={onOpenTask}
                        onChangeStatus={(value, next) => {
                          void controller.changeTaskStatus(value.id, next);
                        }}
                      />
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          );
        })}
      </section>

      {state.board.nextCursor && visible === 0 ? (
        <p className="px-1 text-[11px] text-[var(--tb-muted)]">
          На этой странице задач выбранного статуса нет — следующая порция может их содержать.
        </p>
      ) : null}

      <BoardPager controller={controller} state={state} />

      {status === 'DONE' ? (
        <HistorySection
          controller={controller}
          state={state}
          projectsById={projectsById}
          onOpenTask={onOpenTask}
          compact
        />
      ) : null}
    </div>
  );
}
