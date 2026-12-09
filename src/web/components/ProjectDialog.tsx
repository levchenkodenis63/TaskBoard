import { useState } from 'react';
import type { Project } from '../../shared/dto';
import { DEFAULT_PROJECT_COLORS } from '../../shared/projects';
import type { BoardController, BoardState } from '../board/controller';
import { projectFieldValue, projectOverlapFields, type ProjectField } from '../board/types';
import { Modal } from './Modal';
import { BUTTON_BASE, FOCUS_RING } from './primitives';

export interface ProjectDialogProps {
  mode: 'create' | 'edit';
  project?: Project;
  controller: BoardController;
  state: BoardState;
  onClose: () => void;
}

const FIELD =
  'w-full min-h-[38px] rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 text-sm';

interface ProjectConflict {
  server: Project | null;
  reread: boolean;
  overlapping: ProjectField[];
}

/**
 * Создание, переименование, перекраска и удаление проекта. Правки считаются от
 * снимка, открытого в редакторе: обновление доски по фокусу не подменяет
 * version, а сохраняются только изменённые поля. Конфликт сохраняет ввод и
 * показывает актуальные значения перед явным повтором.
 */
export function ProjectDialog({ mode, project, controller, state, onClose }: ProjectDialogProps) {
  const [base, setBase] = useState(() => ({
    name: project?.name ?? '',
    color: project?.color ?? DEFAULT_PROJECT_COLORS[0],
    version: project?.version ?? 1,
  }));
  const [form, setForm] = useState(() => ({
    name: project?.name ?? '',
    color: project?.color ?? DEFAULT_PROJECT_COLORS[0],
  }));
  const [error, setError] = useState<string | null>(null);
  const [nameConflict, setNameConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [conflict, setConflict] = useState<ProjectConflict | null>(null);

  const close = () => {
    controller.clearProjectConflict();
    onClose();
  };

  if (mode === 'edit' && !project) {
    return (
      <Modal key="unavailable" title="Проект недоступен" onClose={close}>
        <p className="text-sm">
          Проект удалён или недоступен. Закройте диалог и обновите список проектов.
        </p>
        <div className="mt-4">
          <button type="button" className={BUTTON_BASE} onClick={close}>
            Закрыть
          </button>
        </div>
      </Modal>
    );
  }

  const submit = async () => {
    setError(null);
    setNameConflict(false);
    setBusy(true);
    try {
      if (mode === 'create') {
        const result = await controller.createProject(form.name);
        if (result.status === 'created') {
          controller.selectProject({ kind: 'project', id: result.project.id });
          close();
          return;
        }
        if (result.status === 'name_conflict') {
          setNameConflict(true);
          setError('Проект с таким именем уже есть. Измените имя или выберите существующий.');
          return;
        }
        if (result.status === 'invalid') setError(result.message);
        else if (result.status !== 'in_flight' && result.status !== 'stale') {
          setError('message' in result ? result.message : 'Не удалось создать проект');
        }
        return;
      }

      if (!project) return;
      const result = await controller.updateProject(project.id, form, base);
      if (result.status === 'updated' || result.status === 'unchanged') {
        close();
        return;
      }
      if (result.status === 'name_conflict') {
        setNameConflict(true);
        setError('Проект с таким именем уже есть. Измените имя.');
        return;
      }
      if (result.status === 'conflict') {
        if (result.server) {
          setBase((current) => ({ ...current, version: result.server?.version ?? current.version }));
        }
        setConflict({
          server: result.server,
          reread: result.server !== null,
          overlapping: result.overlapping,
        });
        return;
      }
      if (result.status === 'invalid') setError(result.message);
      else if (result.status === 'not_found') {
        setError('Проект удалён или недоступен.');
      } else if (result.status !== 'in_flight' && result.status !== 'stale') {
        setError('message' in result ? result.message : 'Не удалось сохранить проект');
      }
    } finally {
      setBusy(false);
    }
  };

  const resolveField = (field: ProjectField, choice: 'mine' | 'server') => {
    const server = conflict?.server;
    if (!server) return;
    const serverValue = projectFieldValue(server, field);
    if (choice === 'server') setForm((current) => ({ ...current, [field]: serverValue }));
    setBase((current) => ({ ...current, [field]: serverValue, version: server.version }));
    setConflict((current) =>
      current
        ? { ...current, overlapping: current.overlapping.filter((item) => item !== field) }
        : current,
    );
    setError(null);
  };

  const takeServerValues = () => {
    const server = conflict?.server;
    if (!server) return;
    const values = { name: server.name, color: server.color };
    setForm(values);
    setBase({ ...values, version: server.version });
    setConflict((current) => (current ? { ...current, overlapping: [] } : current));
    setError(null);
  };

  const rereadConflict = async () => {
    if (!project) return;
    setBusy(true);
    try {
      const projects = await controller.reloadProjects();
      if (!projects) {
        setError('Не удалось перечитать проекты. Ввод сохранён, повторите чтение.');
        return;
      }
      const server = projects.find((item) => item.id === project.id) ?? null;
      if (!server) {
        setError('Проект удалён в другом месте. Задачи сохранены, обновите список.');
        return;
      }
      const overlapping = projectOverlapFields(base, form, server);
      setBase((current) => ({ ...current, version: server.version }));
      setConflict({ server, reread: true, overlapping });
      setError(null);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!project) return;
    setBusy(true);
    setError(null);
    try {
      const result = await controller.deleteProject(project.id);
      if (result.status === 'deleted' || result.status === 'not_found') close();
      else if (result.status !== 'in_flight' && result.status !== 'stale') {
        setError('message' in result ? result.message : 'Не удалось удалить проект');
      }
    } finally {
      setBusy(false);
    }
  };

  const title = mode === 'create' ? 'Новый проект' : `Проект «${project?.name ?? ''}»`;

  if (confirmDelete && project) {
    return (
      <Modal key="confirm-delete" title="Удалить проект?" onClose={close}>
        <p className="text-sm">
          {`Удалить проект «${project.name}»? Задачи сохранятся и станут задачами без проекта.`}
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
            Удалить проект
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

  const conflictServer = conflict?.server ?? null;
  const overlappingCount = conflict?.overlapping.length ?? 0;
  const canRetry = conflict?.reread === true && overlappingCount === 0;

  return (
    <Modal title={title} onClose={close}>
      {conflict ? (
        <div
          role="alert"
          className="mb-3 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-inset)] p-2 text-xs"
        >
          <p className="mb-1 font-semibold">
            {conflict.reread
              ? 'Проект изменён в другом месте.'
              : 'Не удалось перечитать актуальные значения проекта.'}
          </p>
          {conflict.reread && conflict.server ? (
            <>
              <p className="mb-2 text-[var(--tb-muted)] [overflow-wrap:anywhere]">
                {`На сервере: «${conflict.server.name}», цвет ${conflict.server.color}.`}
                {' '}Ваш ввод сохранён.
              </p>
              {overlappingCount > 0 ? (
                <ul className="mb-2 space-y-2">
                  {conflict.overlapping.map((field) => (
                    <li key={field} className="rounded border border-[var(--tb-line)] p-2">
                      <p className="mb-1 font-semibold">
                        {field === 'name' ? 'Название' : 'Цвет'}
                      </p>
                      <p className="mb-1 text-[var(--tb-muted)]">
                        {`На сервере: ${conflictServer ? projectFieldValue(conflictServer, field) : ''}`}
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
              ) : null}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || !canRetry}
                  onClick={() => void submit()}
                  className={`${BUTTON_BASE} min-h-[30px] px-2 text-xs`}
                >
                  Повторить сохранение
                </button>
                <button
                  type="button"
                  onClick={takeServerValues}
                  className={`${BUTTON_BASE} min-h-[30px] px-2 text-xs`}
                >
                  Взять актуальные значения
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
        <label htmlFor="project-name" className="mb-1 block text-xs font-semibold text-[var(--tb-muted)]">
          Название
        </label>
        <input
          id="project-name"
          value={form.name}
          onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
          maxLength={80}
          className={FIELD}
          data-modal-initial-focus
        />
      </div>

      {mode === 'edit' ? (
        <fieldset className="mb-3">
          <legend className="mb-1 text-xs font-semibold text-[var(--tb-muted)]">Цвет</legend>
          <div className="flex flex-wrap gap-2">
            {DEFAULT_PROJECT_COLORS.map((swatch) => {
              const active = swatch.toLowerCase() === form.color.toLowerCase();
              return (
                <button
                  key={swatch}
                  type="button"
                  aria-pressed={active}
                  aria-label={`Цвет ${swatch}`}
                  onClick={() => setForm((current) => ({ ...current, color: swatch }))}
                  className={`h-7 w-7 rounded-full border-2 ${FOCUS_RING} ${
                    active ? 'border-[var(--tb-fg)]' : 'border-transparent'
                  }`}
                  style={{ backgroundColor: swatch }}
                />
              );
            })}
          </div>
          <p className="mt-1 text-[11px] text-[var(--tb-muted)]">
            Цвет проекта виден в навигации и на карточках.
          </p>
        </fieldset>
      ) : null}

      {error ? (
        <p role="alert" className="mb-2 text-xs text-[var(--tb-danger)]">
          {error}
        </p>
      ) : null}

      {nameConflict ? (
        <div className="mb-2 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-inset)] p-2 text-xs">
          <p className="mb-1 text-[var(--tb-muted)]">Выбрать существующий проект:</p>
          <ul className="flex flex-col gap-1">
            {state.projects.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => {
                    controller.selectProject({ kind: 'project', id: item.id });
                    close();
                  }}
                  className={`flex w-full items-center gap-2 rounded px-1 py-1 text-left hover:bg-[var(--tb-hover)] ${FOCUS_RING}`}
                >
                  <span
                    aria-hidden="true"
                    className="inline-block h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: item.color }}
                  />
                  {item.name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy || form.name.trim().length === 0}
          onClick={() => void submit()}
          className={`${BUTTON_BASE} border-[var(--tb-accent)] bg-[var(--tb-accent)] font-semibold text-white hover:brightness-110 disabled:opacity-50`}
        >
          {mode === 'create' ? 'Создать проект' : 'Сохранить'}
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

      {mode === 'create' ? (
        <p className="mt-2 text-[11px] text-[var(--tb-muted)]">
          Цвет по умолчанию назначит сервер. Изменить цвет можно после создания.
        </p>
      ) : null}
    </Modal>
  );
}
