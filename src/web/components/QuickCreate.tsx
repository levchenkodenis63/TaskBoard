import { useEffect, useMemo, useRef, useState } from 'react';
import type { Task } from '../../shared/dto';
import { NEW_TASK_KEY, type BoardController, type BoardState } from '../board/controller';
import { BUTTON_BASE, FOCUS_RING } from './primitives';
import { createNoticeTimers } from './useNoticeTimeout';

export interface QuickCreateProps {
  controller: BoardController;
  state: BoardState;
  onOpenTask: (task: Task) => void;
  /** Внешнее значение Summary: Compact передаёт его в полный редактор. */
  summary?: string;
  onSummaryChange?: (value: string) => void;
}

function resultMessage(result: { status: string; message?: string }): string | null {
  if ('message' in result && typeof result.message === 'string') return result.message;
  if (result.status === 'unauthorized') return 'Сессия истекла — войдите снова';
  if (result.status === 'unknown') return 'Результат создания неизвестен';
  return null;
}

/**
 * Быстрый ввод: одно поле Summary, Enter или кнопка. Пустой ввод и Enter во
 * время IME composition не создают задачу; проект наследуется из фильтра.
 * Без внешнего `summary` поле ведёт себя как раньше; с ним ввод можно передать
 * в полный редактор, не создавая задачу.
 * Пока запись в полёте (`state.pending[NEW_TASK_KEY]`), форма остаётся открытой,
 * поле и действия недоступны, виден индикатор «Создаём…»; ошибка возвращает
 * управление и сохраняет введённый текст.
 */
export function QuickCreate({
  controller,
  state,
  onOpenTask,
  summary,
  onSummaryChange,
}: QuickCreateProps) {
  const [localValue, setLocalValue] = useState('');
  // Подтверждение хранит свой номер: таймер старого не закроет новое.
  const [created, setCreated] = useState<{ task: Task; seq: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const composingRef = useRef(false);
  const seqRef = useRef(0);
  const timers = useMemo(
    () =>
      createNoticeTimers({
        onTimeout: (seq) =>
          setCreated((current) => (current !== null && current.seq === seq ? null : current)),
      }),
    [],
  );
  // Строка «Задача создана» скрывается через 8 секунд; «Открыть» и «×» работают до этого.
  useEffect(() => {
    timers.sync(created === null ? [] : [created.seq]);
  }, [timers, created]);
  useEffect(() => () => timers.clear(), [timers]);
  const pending = state.pending[NEW_TASK_KEY] === true;
  const value = summary ?? localValue;
  const canSubmit = value.trim().length > 0 && !pending;

  const setValue = (next: string) => {
    setLocalValue(next);
    onSummaryChange?.(next);
  };

  const submit = async () => {
    if (!canSubmit || composingRef.current) return;
    setError(null);
    const result = await controller.quickCreate(value);
    if (result.status === 'created') {
      setValue('');
      seqRef.current += 1;
      setCreated({ task: result.task, seq: seqRef.current });
      return;
    }
    if (result.status === 'in_flight' || result.status === 'stale') return;
    setError(resultMessage(result) ?? 'Не удалось создать задачу');
  };

  const filter = state.filter;
  const inheritedProject =
    filter.kind === 'project'
      ? state.projects.find((project) => project.id === filter.id) ?? null
      : null;

  return (
    <div className="min-w-[200px] flex-1" aria-busy={pending || undefined}>
      <div className="flex gap-2">
        <label className="sr-only" htmlFor="quick-create-input">
          Новая задача: Summary
        </label>
        <input
          id="quick-create-input"
          value={value}
          disabled={pending}
          placeholder={
            inheritedProject ? `Новая задача в «${inheritedProject.name}»` : 'Новая задача: Summary'
          }
          onChange={(event) => setValue(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            // Enter во время IME composition только подтверждает ввод.
            if (event.nativeEvent.isComposing || composingRef.current) return;
            event.preventDefault();
            void submit();
          }}
          className={`min-h-[38px] w-full min-w-0 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 text-sm disabled:opacity-50 ${FOCUS_RING}`}
        />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!canSubmit}
          className={`${BUTTON_BASE} min-h-[38px] font-semibold disabled:opacity-50`}
        >
          Создать
        </button>
      </div>

      {pending ? (
        <p role="status" className="mt-1 flex items-center gap-1.5 text-xs text-[var(--tb-muted)]">
          <span aria-hidden="true">⟳</span> Создаём…
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="mt-1 text-xs text-[var(--tb-danger)]">
          {error}
        </p>
      ) : null}

      {created ? (
        <p role="status" className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--tb-muted)]">
          <span>{`Задача ${created.task.key} создана`}</span>
          <button
            type="button"
            onClick={() => {
              onOpenTask(created.task);
              setCreated(null);
            }}
            className={`rounded px-1 underline ${FOCUS_RING}`}
          >
            Открыть
          </button>
          <button
            type="button"
            aria-label="Скрыть подтверждение"
            onClick={() => setCreated(null)}
            className={`rounded px-1 ${FOCUS_RING}`}
          >
            ×
          </button>
        </p>
      ) : null}
    </div>
  );
}
