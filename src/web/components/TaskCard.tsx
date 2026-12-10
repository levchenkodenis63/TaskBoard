import type { ReactNode } from 'react';
import type { Task } from '../../shared/dto';
import { STATUSES, type Status } from '../../shared/enums';
import { quickStatusAction } from '../board/model';
import { STATUS_LABELS } from '../board/types';
import { FOCUS_RING, PriorityIcon, ProjectTag } from './primitives';

export interface TaskCardProps {
  task: Task;
  tag: { name: string; color: string | null } | null;
  pending: boolean;
  dragging: boolean;
  dragHandle?: ReactNode;
  onOpen: (task: Task) => void;
  onChangeStatus: (task: Task, status: Status) => void;
  /**
   * compact — карточка Compact View: Summary сверху, ID и приоритет вторичной
   * строкой, быстрый переход только статуса. Полный набор переходов и смена
   * приоритета — в общем редакторе.
   */
  variant?: 'board' | 'compact';
}

/** Компактная карточка: Summary, TSK-номер, приоритет, проект и смена статуса. */
export function TaskCard({
  task,
  tag,
  pending,
  dragging,
  dragHandle,
  onOpen,
  onChangeStatus,
  variant = 'board',
}: TaskCardProps) {
  const quick = quickStatusAction(task.status);

  return (
    <article
      aria-busy={pending || undefined}
      className={`rounded-lg border border-[var(--tb-line)] bg-[var(--tb-card)] px-3 ${
        variant === 'compact' ? 'py-2' : 'py-2.5'
      } shadow-sm ${dragging ? 'opacity-40' : ''} ${pending ? 'opacity-70' : ''}`}
    >
      {variant === 'board' ? (
        <div className="mb-1 flex items-center gap-2 text-[11px] text-[var(--tb-muted)]">
          <PriorityIcon priority={task.priority} />
          <span className="font-mono tracking-tight">{task.key}</span>
          {tag ? <ProjectTag name={tag.name} color={tag.color} /> : null}
          <span className="ml-auto flex items-center">{dragHandle}</span>
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => onOpen(task)}
        className={`block w-full text-left text-sm font-semibold leading-snug [overflow-wrap:anywhere] rounded ${FOCUS_RING} ${
          variant === 'compact' ? 'min-h-[36px] py-0.5' : ''
        }`}
      >
        {task.summary}
      </button>

      {variant === 'compact' ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--tb-muted)]">
          <PriorityIcon priority={task.priority} />
          <span className="font-mono tracking-tight">{task.key}</span>
          {tag ? <ProjectTag name={tag.name} color={tag.color} /> : null}
          <button
            type="button"
            disabled={pending}
            aria-label={`${quick.label}: ${task.key}`}
            onClick={() => onChangeStatus(task, quick.status)}
            className={`ml-auto min-h-[36px] rounded-md border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 text-xs font-semibold text-[var(--tb-fg)] disabled:opacity-60 hover:bg-[var(--tb-hover)] ${FOCUS_RING}`}
          >
            {pending ? '…' : quick.label}
          </button>
        </div>
      ) : (
        <div className="mt-2 flex items-center gap-2">
          <label className="sr-only" htmlFor={`status-${task.id}`}>
            {`Статус ${task.key}`}
          </label>
          <select
            id={`status-${task.id}`}
            value={task.status}
            disabled={pending}
            onChange={(event) => onChangeStatus(task, event.target.value as Status)}
            className={`min-h-[32px] flex-1 rounded-md border border-[var(--tb-line)] bg-[var(--tb-inset)] px-2 text-xs text-[var(--tb-fg)] disabled:opacity-60 ${FOCUS_RING}`}
          >
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {STATUS_LABELS[status]}
              </option>
            ))}
          </select>
          {pending ? (
            <span className="text-[11px] text-[var(--tb-muted)]" role="status">
              …
            </span>
          ) : null}
        </div>
      )}
    </article>
  );
}
