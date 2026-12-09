import type { Project } from '../../shared/dto';
import type { BoardController, BoardState } from '../board/controller';
import { ALL_TASKS_FILTER, NO_PROJECT_FILTER, type ProjectFilter } from '../board/types';
import { BUTTON_BASE, FOCUS_RING } from './primitives';

export interface ProjectsPanelProps {
  controller: BoardController;
  state: BoardState;
  onCreateProject: () => void;
  onEditProject: (project: Project) => void;
}

const ROW_BASE = `flex min-h-[38px] w-full items-center gap-2 rounded-md px-2 text-left text-sm ${FOCUS_RING}`;

/** Панель проектов: «Все задачи», конкретные проекты и «Без проекта». */
export function ProjectsPanel({
  controller,
  state,
  onCreateProject,
  onEditProject,
}: ProjectsPanelProps) {
  const { filter } = state;

  const rowClass = (active: boolean) =>
    `${ROW_BASE} ${active ? 'bg-[var(--tb-hover)] font-semibold' : 'hover:bg-[var(--tb-hover)]'}`;

  return (
    <nav aria-label="Проекты" className="flex h-full flex-col gap-1">
      <div className="mb-1 flex items-center justify-between px-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--tb-muted)]">
          Проекты
        </h2>
      </div>

      <button
        type="button"
        aria-current={filter.kind === 'all' ? 'true' : undefined}
        onClick={() => controller.selectProject(ALL_TASKS_FILTER)}
        className={rowClass(filter.kind === 'all')}
      >
        <span aria-hidden="true" className="w-2.5 text-center text-[var(--tb-muted)]">
          ▦
        </span>
        Все задачи
      </button>

      {state.projectsStatus === 'loading' && state.projects.length === 0 ? (
        <p role="status" className="px-2 text-xs text-[var(--tb-muted)]">
          Загрузка проектов…
        </p>
      ) : null}

      {state.projectsStatus === 'error' ? (
        <p role="alert" className="px-2 text-xs text-[var(--tb-danger)]">
          {state.projectsError ?? 'Не удалось загрузить проекты'}
        </p>
      ) : null}

      <ul className="flex flex-col gap-0.5">
        {state.projects.map((project) => {
          const active = filter.kind === 'project' && filter.id === project.id;
          return (
            <li key={project.id} className="flex items-center gap-0.5">
              <button
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => controller.selectProject({ kind: 'project', id: project.id })}
                className={rowClass(active)}
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: project.color }}
                />
                <span className="truncate">{project.name}</span>
              </button>
              <button
                type="button"
                aria-label={`Изменить проект ${project.name}`}
                onClick={() => onEditProject(project)}
                className={`rounded px-1.5 text-[var(--tb-muted)] hover:text-[var(--tb-fg)] ${FOCUS_RING}`}
              >
                <span aria-hidden="true">✎</span>
              </button>
            </li>
          );
        })}
      </ul>

      <button
        type="button"
        aria-current={filter.kind === 'none' ? 'true' : undefined}
        onClick={() => controller.selectProject(NO_PROJECT_FILTER)}
        className={rowClass(filter.kind === 'none')}
      >
        <span
          aria-hidden="true"
          className="inline-block h-2.5 w-2.5 shrink-0 rounded-full border border-[var(--tb-muted)]"
        />
        Без проекта
      </button>

      <button
        type="button"
        onClick={onCreateProject}
        className={`${BUTTON_BASE} mt-2 justify-start`}
      >
        <span aria-hidden="true">＋</span> Новый проект
      </button>
    </nav>
  );
}

/** Выбор проекта для узкого экрана: те же три фильтра, что и в панели. */
export function ProjectSelect({
  controller,
  state,
}: {
  controller: BoardController;
  state: BoardState;
}) {
  const value: ProjectFilter = state.filter;
  const current =
    value.kind === 'all' ? 'all' : value.kind === 'none' ? 'none' : value.id;
  const activeProject =
    value.kind === 'project'
      ? state.projects.find((project) => project.id === value.id) ?? null
      : null;

  return (
    <div className="flex w-full min-w-0 flex-col gap-1">
      <div className="flex w-full min-w-0 items-center gap-2">
        <span
          aria-hidden="true"
          role="presentation"
          className={`inline-block h-3 w-3 shrink-0 rounded-full border ${
            value.kind === 'none' ? 'bg-transparent' : ''
          }`}
          style={
            activeProject
              ? { backgroundColor: activeProject.color, borderColor: activeProject.color }
              : { backgroundColor: 'var(--tb-muted)', borderColor: 'var(--tb-muted)' }
          }
        />
        <label className="sr-only" htmlFor="project-filter">
          Фильтр по проекту
        </label>
        <select
          id="project-filter"
          value={current}
          onChange={(event) => {
            const next = event.target.value;
            if (next === 'all') controller.selectProject(ALL_TASKS_FILTER);
            else if (next === 'none') controller.selectProject(NO_PROJECT_FILTER);
            else controller.selectProject({ kind: 'project', id: next });
          }}
          className={`min-h-[38px] w-full min-w-0 rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-2 text-sm ${FOCUS_RING}`}
        >
          <option value="all">Все задачи</option>
          {state.projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
          <option value="none">Без проекта</option>
        </select>
      </div>
      {state.projectsStatus === 'error' ? (
        <p role="alert" className="px-1 text-[11px] text-[var(--tb-danger)]">
          {state.projectsError ?? 'Не удалось загрузить проекты'}
        </p>
      ) : state.projects.length === 0 && state.projectsStatus === 'ready' ? (
        <p className="px-1 text-[11px] text-[var(--tb-muted)]">
          Проектов пока нет — создайте в «Проекты» или из редактора задачи.
        </p>
      ) : null}
    </div>
  );
}
