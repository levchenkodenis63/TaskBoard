import type { BoardController, BoardState } from '../board/controller';
import { resolveView } from '../board/settings';
import type { ThemePreference, ViewPreference } from '../board/types';
import { Modal } from './Modal';
import { BUTTON_BASE, FOCUS_RING } from './primitives';

export interface ViewSettingsProps {
  controller: BoardController;
  state: BoardState;
  /** Текущая ширина окна в CSS px — для подсказки об адаптивном виде. */
  width: number;
  onClose: () => void;
}

const FIELD =
  'min-h-[44px] w-full rounded-lg border border-[var(--tb-line)] bg-[var(--tb-surface)] px-3 text-sm text-[var(--tb-fg)]';

const THEMES: readonly { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'Системная' },
  { value: 'light', label: 'Светлая' },
  { value: 'dark', label: 'Тёмная' },
];

const VIEWS: readonly { value: ViewPreference; label: string }[] = [
  { value: 'auto', label: 'Адаптивно (по ширине экрана)' },
  { value: 'board', label: 'Board — колонки и перетаскивание' },
  { value: 'compact', label: 'Compact — список на телефоне' },
];

/**
 * Общие настройки устройства (AC-15): тема и вид. Без ручного выбора тема
 * системная, вид — адаптивный. Выбор сохраняется по user.id и переживает
 * reload; выход доступен здесь же.
 */
export function ViewSettings({ controller, state, width, onClose }: ViewSettingsProps) {
  const effective = resolveView(state.settings.view, width);

  return (
    <Modal title="Настройки" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <div>
          <label htmlFor="settings-theme" className="mb-1 block text-sm font-medium">
            Тема
          </label>
          <select
            id="settings-theme"
            value={state.settings.theme}
            onChange={(event) => controller.setTheme(event.target.value as ThemePreference)}
            className={`${FIELD} ${FOCUS_RING}`}
          >
            {THEMES.map((theme) => (
              <option key={theme.value} value={theme.value}>
                {theme.label}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-[var(--tb-muted)]">
            Без ручного выбора используется системная тема устройства.
          </p>
        </div>

        <div>
          <label htmlFor="settings-view" className="mb-1 block text-sm font-medium">
            Вид
          </label>
          <select
            id="settings-view"
            value={state.settings.view}
            onChange={(event) => controller.setView(event.target.value as ViewPreference)}
            className={`${FIELD} ${FOCUS_RING}`}
          >
            {VIEWS.map((view) => (
              <option key={view.value} value={view.value}>
                {view.label}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-[var(--tb-muted)]">
            {`Сейчас открыт ${effective === 'compact' ? 'Compact' : 'Board'}. Ручной выбор сохраняется на этом устройстве и имеет приоритет после перезагрузки.`}
          </p>
        </div>

        <p className="rounded-lg bg-[var(--tb-inset)] px-3 py-2 text-[11px] text-[var(--tb-muted)]">
          На устройстве хранятся только тема, вид, статус Compact, фильтр проекта, период
          завершённых и свёрнутые группы — отдельно для вашего аккаунта. Задачи и черновики не
          сохраняются.
        </p>

        <div className="flex flex-wrap justify-between gap-2">
          <button
            type="button"
            className={`${BUTTON_BASE} min-h-[44px]`}
            onClick={() => {
              onClose();
              void controller.logout();
            }}
          >
            Выйти
          </button>
          <button type="button" className={`${BUTTON_BASE} min-h-[44px]`} onClick={onClose}>
            Готово
          </button>
        </div>
      </div>
    </Modal>
  );
}
