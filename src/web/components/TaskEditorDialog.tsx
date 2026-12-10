import { useState } from 'react';
import type { Task } from '../../shared/dto';
import { PRIORITIES, STATUSES, type Priority, type Status } from '../../shared/enums';
import { DESCRIPTION_MAX_LENGTH, SUMMARY_MAX_LENGTH } from '../../shared/validation';
import type { BoardController, BoardState } from '../board/controller';
import { findTask } from '../board/model';
import {
  STATUS_LABELS,
  TASK_FIELD_LABELS,
  draftFromTask,
  emptyTaskDraft,
  taskFieldValue,
  type TaskDraft,
  type TaskField,
} from '../board/types';
import { Modal } from './Modal';
import { BUTTON_BASE, FOCUS_RING, PriorityIcon, priorityLabel } from './primitives';

export interface TaskEditorDialogProps {
  mode: 'create' | 'edit';
  task?: Task;
  controller: BoardController;
  state: BoardState;
  initialProjectId?: string | null;
  /** Summary из быстрого ввода: подставляется в новую задачу как есть. */
  initialSummary?: string;
  onClose: () => void;
}

const FIELD =
  'w-full min-h-[38px] rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 text-sm';

const PROJECT_PLACEHOLDER = 'Без проекта';

/**
 * Полный редактор задачи: Summary, Description, статус, приоритет, проект,
 * сохранение, отмена и удаление с подтверждением. Ключ только для чтения.
 * Конфликт версии показывает актуальные поля сервера и решение по каждому
 * пересекающемуся полю; запись повторяется только явным действием.
 */
export function TaskEditorDialog({
  mode,
  task,
  controller,
  state,
  initialProjectId,
  initialSummary,
  onClose,
}: TaskEditorDialogProps) {
  const [draft, setDraft] = useState<TaskDraft>(() => {
    if (task) {
      const stored = controller.getDraft(task.id);
      if (stored) return stored;
      const fresh = findTask(state.board.tasks, task.id) ?? state.fetchedTasks[task.id];
      return draftFromTask(fresh ?? task);
    }
    const empty = emptyTaskDraft(initialProjectId ?? null);
    return initialSummary ? { ...empty, summary: initialSummary } : empty;
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [projectQuery, setProjectQuery] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [projectMessage, setProjectMessage] = useState<string | null>(null);

  const conflict = mode === 'edit' && task ? state.taskConflicts[task.id] : undefined;
  const conflictServer = conflict?.server ?? null;
  const serverTask =
    conflictServer ??
    (mode === 'edit' && task
      ? findTask(state.board.tasks, task.id) ??
        findTask(state.history.tasks, task.id) ??
        state.fetchedTasks[task.id] ??
        task
      : null);
  const pending = task ? state.pending[task.id] === true : false;
  const selectedProject = draft.projectId
    ? state.projects.find((project) => project.id === draft.projectId) ?? null
    : null;

  const query = projectQuery.trim();
  const matches = (
    query
      ? state.projects.filter((project) =>
          project.name.toLowerCase().includes(query.toLowerCase()),
        )
      : state.projects
  ).slice(0, 50);
  const exactMatch = state.projects.some(
    (project) => project.name.trim().toLowerCase() === query.toLowerCase(),
  );
  const canCreateProject = query.length > 0 && !exactMatch;

  const update = (patch: Partial<Omit<TaskDraft, 'base'>>) => {
    const next: TaskDraft = { ...draft, ...patch };
    setDraft(next);
    if (task) controller.setDraft(task.id, next);
  };

  const createProjectFromEditor = async () => {
    setProjectMessage(null);
    const result = await controller.createProject(query);
    if (result.status === 'created') {
      update({ projectId: result.project.id });
      setProjectQuery('');
      setPickerOpen(false);
      setProjectMessage(`Проект «${result.project.name}» создан`);
      return;
    }
    if (result.status === 'name_conflict') {
      setProjectMessage('Проект с таким именем уже есть — выберите его из списка.');
      return;
    }
    if (result.status === 'invalid') {
      setProjectMessage(result.message);
      return;
    }
    if (result.status === 'in_flight' || result.status === 'stale') return;
    setProjectMessage('message' in result ? result.message : 'Не удалось создать проект');
  };

  const save = async (value: TaskDraft) => {
    setError(null);
    if (mode === 'create') {
      const result = await controller.createTask({
        summary: value.summary,
        description: value.description,
        status: value.status,
        priority: value.priority,
        projectId: value.projectId,
      });
      if (result.status === 'created') {
        onClose();
        return;
      }
      if (result.status === 'in_flight' || result.status === 'stale') return;
      setError('message' in result ? result.message : 'Не удалось создать задачу');
      return;
    }
    if (!task) return;
    const result = await controller.saveTask(task.id, value);
    if (result.status === 'updated' || result.status === 'unchanged') {
      onClose();
      return;
    }
    if (result.status === 'in_flight' || result.status === 'stale') return;
    if (result.status === 'conflict') {
      // Актуальные поля и версия приходят из контроллера; ввод остаётся в форме.
      const stored = controller.getDraft(task.id);
      if (stored) setDraft(stored);
      return;
    }
    setError('message' in result ? result.message : 'Не удалось сохранить задачу');
  };

  const submit = async () => {
    setBusy(true);
    try {
      await save(draft);
    } finally {
      setBusy(false);
    }
  };

  const retryAfterConflict = async () => {
    if (!task || !conflict?.reread) return;
    if (conflict.overlapping.length > 0) return;
    const stored = controller.getDraft(task.id) ?? draft;
    setDraft(stored);
    await submit();
  };

  const rereadConflict = async () => {
    if (!task) return;
    setBusy(true);
    try {
      const ok = await controller.rereadTaskConflict(task.id);
      const stored = controller.getDraft(task.id);
      if (stored) setDraft(stored);
      if (!ok) setError('Не удалось перечитать задачу. Ввод сохранён, повторите чтение.');
      else setError(null);
    } finally {
      setBusy(false);
    }
  };

  const resolveField = (field: TaskField, choice: 'mine' | 'server') => {
    if (!task) return;
    const next = controller.resolveTaskField(task.id, field, choice);
    if (next) {
      setDraft(next);
      setError(null);
    }
  };

  const remove = async () => {
    if (!task) return;
    setBusy(true);
    setError(null);
    try {
      const version = conflictServer?.version ?? draft.version;
      const result = await controller.deleteTask(task.id, version);
      if (result.status === 'deleted' || result.status === 'not_found') onClose();
      else if (result.status !== 'in_flight' && result.status !== 'stale') {
        setError('message' in result ? result.message : 'Не удалось удалить задачу');
      }
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    if (task) controller.clearConflict(task.id);
    onClose();
  };

  if (confirmDelete && task) {
    return (
      <Modal key="confirm-delete" title="Удалить задачу?" onClose={close}>
        <p className="text-sm">
          {`Удалить задачу ${task.key} «${task.summary}»? Восстановить её будет нельзя.`}
        </p>
        {error ? (
          <p role="alert" className="mt-2 text-xs text-[var(--tb-danger)]">
            {error}
          </p>
        ) : null}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void remove()}
            className={`${BUTTON_BASE} border-[var(--tb-danger)] font-semibold text-[var(--tb-danger)]`}
          >
            Удалить задачу
          </button>
          <button
            type="button"
            data-modal-initial-focus
            className={BUTTON_BASE}
            onClick={() => setConfirmDelete(false)}
          >
            Отмена
          </button>
        </div>
      </Modal>
    );
  }

  const fieldValueLabel = (field: TaskField): string => {
    const value = serverTask ? taskFieldValue(serverTask, field) : null;
    if (value === null || value === '') {
      return field === 'projectId' ? PROJECT_PLACEHOLDER : '—';
    }
    if (field === 'status') return STATUS_LABELS[value as Status];
    if (field === 'priority') return priorityLabel(value as Priority);
    if (field === 'projectId') {
      return state.projects.find((project) => project.id === value)?.name ?? PROJECT_PLACEHOLDER;
    }
    if (field === 'description' && value.length > 120) return `${value.slice(0, 120)}…`;
    return value;
  };

  const overlappingCount = conflict?.overlapping.length ?? 0;

  return (
    <Modal
      title={mode === 'create' ? 'Новая задача' : `Задача ${task?.key ?? ''}`}
      onClose={close}
    >
      {conflict && task ? (
        <div
          role="alert"
          className="mb-3 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-inset)] p-2 text-xs"
        >
          <p className="mb-1 font-semibold">
            {conflict.reread
              ? 'Задача изменена в другом месте.'
              : 'Не удалось перечитать актуальное состояние задачи.'}
          </p>
          {conflict.reread ? (
            <>
              <p className="mb-2 text-[var(--tb-muted)]">
                {conflictServer
                  ? `Сейчас на сервере: «${conflictServer.summary}», ${STATUS_LABELS[conflictServer.status]}, ${priorityLabel(conflictServer.priority)}.`
                  : 'Актуальные значения загружены.'}{' '}
                Ваш ввод сохранён.
              </p>
              {overlappingCount === 0 ? (
                <p className="mb-2 text-[var(--tb-muted)]">
                  Чужие правки не затронуты: сохранятся только ваши изменённые поля.
                </p>
              ) : (
                <ul className="mb-2 space-y-2">
                  {conflict.overlapping.map((field) => (
                    <li key={field} className="rounded border border-[var(--tb-line)] p-2">
                      <p className="mb-1 font-semibold">{TASK_FIELD_LABELS[field]}</p>
                      <p className="mb-1 text-[var(--tb-muted)] [overflow-wrap:anywhere]">
                        {`На сервере: ${fieldValueLabel(field)}`}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => resolveField(field, 'mine')}
                          className={`${BUTTON_BASE} min-h-[28px] px-2 text-[11px]`}
                        >
                          Оставить моё
                        </button>
                        <button
                          type="button"
                          onClick={() => resolveField(field, 'server')}
                          className={`${BUTTON_BASE} min-h-[28px] px-2 text-[11px]`}
                        >
                          Взять серверное
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || overlappingCount > 0}
                  onClick={() => void retryAfterConflict()}
                  className={`${BUTTON_BASE} min-h-[30px] px-2 text-xs`}
                >
                  Повторить сохранение
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!conflictServer) return;
                    const fresh = draftFromTask(conflictServer);
                    setDraft(fresh);
                    controller.setDraft(task.id, fresh);
                    controller.clearConflict(task.id);
                    setError(null);
                  }}
                  className={`${BUTTON_BASE} min-h-[30px] px-2 text-xs`}
                >
                  Взять актуальные поля
                </button>
              </div>
            </>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void rereadConflict()}
              className={`${BUTTON_BASE} min-h-[30px] px-2 text-xs`}
            >
              Повторить чтение
            </button>
          )}
        </div>
      ) : null}

      <div className="mb-3">
        <label htmlFor="task-key" className="mb-1 block text-xs font-semibold text-[var(--tb-muted)]">
          Ключ
        </label>
        <input
          id="task-key"
          value={mode === 'edit' && task ? task.key : 'Назначит сервер'}
          readOnly
          aria-readonly="true"
          className={`${FIELD} font-mono text-[var(--tb-muted)]`}
        />
      </div>

      <div className="mb-3">
        <label
          htmlFor="task-summary"
          className="mb-1 block text-xs font-semibold text-[var(--tb-muted)]"
        >
          Summary
        </label>
        <input
          id="task-summary"
          value={draft.summary}
          maxLength={SUMMARY_MAX_LENGTH}
          onChange={(event) => update({ summary: event.target.value })}
          className={FIELD}
          data-modal-initial-focus
        />
      </div>

      <div className="mb-3">
        <label
          htmlFor="task-description"
          className="mb-1 flex items-center justify-between text-xs font-semibold text-[var(--tb-muted)]"
        >
          <span>Description (необязательно)</span>
          <span className="font-normal">{`${[...draft.description].length}/${DESCRIPTION_MAX_LENGTH}`}</span>
        </label>
        <textarea
          id="task-description"
          value={draft.description}
          onChange={(event) => update({ description: event.target.value })}
          rows={4}
          className={`${FIELD} py-2`}
        />
      </div>

      <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="task-status" className="mb-1 block text-xs font-semibold text-[var(--tb-muted)]">
            Статус
          </label>
          <select
            id="task-status"
            value={draft.status}
            onChange={(event) => update({ status: event.target.value as Status })}
            className={FIELD}
          >
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {STATUS_LABELS[status]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="task-priority" className="mb-1 block text-xs font-semibold text-[var(--tb-muted)]">
            Приоритет
          </label>
          <select
            id="task-priority"
            value={draft.priority}
            onChange={(event) => update({ priority: event.target.value as Priority })}
            className={FIELD}
          >
            {PRIORITIES.map((priority) => (
              <option key={priority} value={priority}>
                {priorityLabel(priority)}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="mb-3">
        <span className="mb-1 block text-xs font-semibold text-[var(--tb-muted)]">Проект</span>
        <div className="flex items-center gap-2">
          <span className="flex min-h-[38px] flex-1 items-center gap-2 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-inset)] px-3 text-sm">
            {selectedProject ? (
              <>
                <span
                  aria-hidden="true"
                  className="inline-block h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: selectedProject.color }}
                />
                <span className="truncate">{selectedProject.name}</span>
              </>
            ) : (
              <span className="text-[var(--tb-muted)]">{PROJECT_PLACEHOLDER}</span>
            )}
          </span>
          {draft.projectId ? (
            <button
              type="button"
              onClick={() => update({ projectId: null })}
              className={`${BUTTON_BASE} min-h-[38px]`}
            >
              Снять
            </button>
          ) : null}
        </div>

        <label htmlFor="task-project-search" className="sr-only">
          Поиск проекта
        </label>
        <input
          id="task-project-search"
          value={projectQuery}
          placeholder="Поиск или новый проект"
          onChange={(event) => {
            setProjectQuery(event.target.value);
            setPickerOpen(true);
            setProjectMessage(null);
          }}
          onFocus={() => setPickerOpen(true)}
          className={`${FIELD} mt-2`}
          aria-expanded={pickerOpen}
          aria-controls="task-project-options"
        />
        {pickerOpen ? (
          <div
            id="task-project-options"
            className="mt-1 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] p-1"
          >
            <ul className="max-h-[180px] overflow-y-auto">
              <li>
                <button
                  type="button"
                  onClick={() => {
                    update({ projectId: null });
                    setPickerOpen(false);
                  }}
                  aria-pressed={draft.projectId === null}
                  className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-[var(--tb-hover)] ${FOCUS_RING}`}
                >
                  <span
                    aria-hidden="true"
                    className="inline-block h-2.5 w-2.5 rounded-full border border-[var(--tb-muted)]"
                  />
                  {PROJECT_PLACEHOLDER}
                </button>
              </li>
              {matches.map((project) => (
                <li key={project.id}>
                  <button
                    type="button"
                    onClick={() => {
                      update({ projectId: project.id });
                      setPickerOpen(false);
                      setProjectQuery('');
                    }}
                    aria-pressed={draft.projectId === project.id}
                    className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-[var(--tb-hover)] ${FOCUS_RING}`}
                  >
                    <span
                      aria-hidden="true"
                      className="inline-block h-2.5 w-2.5 rounded-full"
                      style={{ backgroundColor: project.color }}
                    />
                    <span className="truncate">{project.name}</span>
                  </button>
                </li>
              ))}
            </ul>
            {canCreateProject ? (
              <button
                type="button"
                onClick={() => void createProjectFromEditor()}
                className={`mt-1 flex w-full items-center gap-1.5 rounded border-t border-[var(--tb-line)] px-2 py-2 text-left text-sm font-semibold text-[var(--tb-accent)] ${FOCUS_RING}`}
              >
                {`Создать проект «${query}»`}
              </button>
            ) : null}
          </div>
        ) : null}
        {projectMessage ? (
          <p role="status" className="mt-1 text-xs text-[var(--tb-muted)]">
            {projectMessage}
          </p>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="mb-2 text-xs text-[var(--tb-danger)]">
          {error}
        </p>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy || pending || draft.summary.trim().length === 0}
          onClick={() => void submit()}
          className={`${BUTTON_BASE} border-[var(--tb-accent)] bg-[var(--tb-accent)] font-semibold text-white hover:brightness-110 disabled:opacity-50`}
        >
          {mode === 'create' ? 'Создать' : 'Сохранить'}
        </button>
        <button type="button" className={BUTTON_BASE} onClick={close}>
          Отмена
        </button>
        {mode === 'edit' ? (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className={`${BUTTON_BASE} ml-auto border-transparent text-[var(--tb-danger)]`}
          >
            Удалить
          </button>
        ) : null}
      </div>

      <p className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--tb-muted)]">
        <PriorityIcon priority={draft.priority} />
        {`Приоритет ${priorityLabel(draft.priority)} · проект ${selectedProject?.name ?? PROJECT_PLACEHOLDER}`}
      </p>
    </Modal>
  );
}
