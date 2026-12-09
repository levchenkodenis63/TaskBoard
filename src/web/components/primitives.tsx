import type { Priority, Status } from '../../shared/enums';

/** Иконки приоритета и статуса: цвет дополнен формой и подписью (UI_SPEC §3). */

interface PriorityMeta {
  readonly glyph: string;
  readonly label: string;
  readonly color: string;
}

const PRIORITY_META: Readonly<Record<Priority, PriorityMeta>> = {
  BLOCKER: { glyph: '!', label: 'Blocker', color: 'var(--tb-p-blocker)' },
  CRITICAL: { glyph: '»', label: 'Critical', color: 'var(--tb-p-critical)' },
  MAJOR: { glyph: '⌃', label: 'Major', color: 'var(--tb-p-major)' },
  NORMAL: { glyph: '=', label: 'Normal', color: 'var(--tb-p-normal)' },
  LOW: { glyph: '⌄', label: 'Low', color: 'var(--tb-p-low)' },
};

export function PriorityIcon({ priority, className }: { priority: Priority; className?: string }) {
  const meta = PRIORITY_META[priority];
  return (
    <span
      role="img"
      aria-label={`Приоритет: ${meta.label}`}
      title={meta.label}
      className={`inline-block min-w-[13px] text-center text-base font-extrabold leading-none ${className ?? ''}`}
      style={{ color: meta.color }}
    >
      {meta.glyph}
    </span>
  );
}

export function priorityLabel(priority: Priority): string {
  return PRIORITY_META[priority].label;
}

const STATUS_COLORS: Readonly<Record<Status, string>> = {
  BACKLOG: 'var(--tb-status-backlog)',
  IN_PROGRESS: 'var(--tb-accent)',
  DONE: 'var(--tb-status-done)',
};

export function statusColor(status: Status): string {
  return STATUS_COLORS[status];
}

export function StatusDot({ status, className }: { status: Status; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block h-2 w-2 shrink-0 rounded-full ${className ?? ''}`}
      style={{ backgroundColor: STATUS_COLORS[status] }}
    />
  );
}

/** Нейтральная метка проекта: цвет — точка, смысл — текст. */
export function ProjectTag({ name, color }: { name: string; color: string | null }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 overflow-hidden rounded bg-[var(--tb-inset)] px-1.5 py-0.5 text-[11px] text-[var(--tb-muted)]">
      <span
        aria-hidden="true"
        className="inline-block h-[7px] w-[7px] shrink-0 rounded-full border"
        style={
          color
            ? { backgroundColor: color, borderColor: color }
            : { backgroundColor: 'transparent', borderColor: 'var(--tb-muted)' }
        }
      />
      <span className="truncate">{name}</span>
    </span>
  );
}

export const FOCUS_RING =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tb-accent)]';

export const BUTTON_BASE =
  `inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 text-sm transition-colors motion-reduce:transition-none hover:bg-[var(--tb-hover)] ${FOCUS_RING}`;
