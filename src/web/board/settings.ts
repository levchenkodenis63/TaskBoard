import { STATUSES, type Status } from '../../shared/enums';
import { DEFAULT_DONE_PERIOD, isDonePeriod } from '../api/types';
import {
  ALL_TASKS_FILTER,
  NO_PROJECT_FILTER,
  type ProjectFilter,
  type ThemePreference,
  type UiSettings,
  type ViewPreference,
} from './types';

/**
 * UI-настройки на устройстве (UI_SPEC §2, AC-12, AC-15): свёрнутость групп
 * `status:priority`, период DONE, тема, вид, статус Compact и фильтр проекта,
 * отдельно по user.id. Черновики, задачи, поисковые строки и токены на диск
 * не попадают.
 *
 * Формат остаётся v1: значения прежней версии (свёрнутость и период)
 * сохраняются, отсутствующие и невалидные поля независимо заменяются
 * defaults.
 */

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const UI_SETTINGS_VERSION = 1;

/** Стартовый ориентир UI_SPEC §2: уже 900 CSS px — Compact. */
export const COMPACT_BREAKPOINT = 900;

export function uiSettingsKey(userId: string): string {
  return `taskboard.ui.v${UI_SETTINGS_VERSION}.${userId}`;
}

export function defaultUiSettings(): UiSettings {
  return {
    collapsed: {},
    period: DEFAULT_DONE_PERIOD,
    theme: 'system',
    view: 'auto',
    compactStatus: 'IN_PROGRESS',
    projectFilter: ALL_TASKS_FILTER,
  };
}

/** Ручной выбор вида имеет приоритет, иначе default по ширине экрана. */
export function resolveView(view: ViewPreference, width: number): 'board' | 'compact' {
  if (view === 'board' || view === 'compact') return view;
  return width > 0 && width < COMPACT_BREAKPOINT ? 'compact' : 'board';
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function isViewPreference(value: unknown): value is ViewPreference {
  return value === 'auto' || value === 'board' || value === 'compact';
}

function sanitizeCollapsed(value: unknown): Record<string, boolean> {
  const collapsed: Record<string, boolean> = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return collapsed;
  for (const [key, flag] of Object.entries(value as Record<string, unknown>)) {
    if (flag === true) collapsed[key] = true;
  }
  return collapsed;
}

/** Фильтр на диске: 'all' | 'none' | UUID своего проекта. */
function sanitizeFilter(value: unknown): ProjectFilter {
  if (value === 'all') return ALL_TASKS_FILTER;
  if (value === 'none') return NO_PROJECT_FILTER;
  if (typeof value === 'string' && UUID_PATTERN.test(value)) {
    return { kind: 'project', id: value };
  }
  return ALL_TASKS_FILTER;
}

export function serializeFilter(filter: ProjectFilter): string {
  if (filter.kind === 'all') return 'all';
  if (filter.kind === 'none') return 'none';
  return filter.id;
}

function sanitizeCompactStatus(value: unknown): Status {
  return (STATUSES as readonly string[]).includes(value as string)
    ? (value as Status)
    : 'IN_PROGRESS';
}

/** Повреждённые или чужие значения игнорируются, каждое поле независимо. */
export function parseUiSettings(raw: string | null): UiSettings {
  const defaults = defaultUiSettings();
  if (!raw) return defaults;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return defaults;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return defaults;
  }
  const record = parsed as Record<string, unknown>;
  return {
    collapsed: sanitizeCollapsed(record.collapsed),
    period: isDonePeriod(record.period) ? record.period : defaults.period,
    theme: isThemePreference(record.theme) ? record.theme : defaults.theme,
    view: isViewPreference(record.view) ? record.view : defaults.view,
    compactStatus: sanitizeCompactStatus(record.compactStatus),
    projectFilter: sanitizeFilter(record.projectFilter),
  };
}

export function serializeUiSettings(settings: UiSettings): string {
  return JSON.stringify({
    collapsed: settings.collapsed,
    period: settings.period,
    theme: settings.theme,
    view: settings.view,
    compactStatus: settings.compactStatus,
    projectFilter: serializeFilter(settings.projectFilter),
  });
}

export function loadUiSettings(storage: StorageLike | null, userId: string): UiSettings {
  if (!storage) return defaultUiSettings();
  try {
    return parseUiSettings(storage.getItem(uiSettingsKey(userId)));
  } catch {
    return defaultUiSettings();
  }
}

export function saveUiSettings(
  storage: StorageLike | null,
  userId: string,
  settings: UiSettings,
): void {
  if (!storage) return;
  try {
    storage.setItem(uiSettingsKey(userId), serializeUiSettings(settings));
  } catch {
    // Квота или приватный режим: настройки остаются в памяти до перезагрузки.
  }
}

export function clearUiSettings(storage: StorageLike | null, userId: string): void {
  if (!storage) return;
  try {
    storage.removeItem(uiSettingsKey(userId));
  } catch {
    // noop
  }
}
