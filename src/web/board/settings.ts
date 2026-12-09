import { DEFAULT_DONE_PERIOD, type DonePeriod, isDonePeriod } from '../api/types';
import type { UiSettings } from './types';

/**
 * UI-настройки на устройстве (UI_SPEC §2, AC-10): только свёрнутость групп
 * `status:priority` и период DONE, отдельно по user.id. Черновики и задачи
 * на диск не попадают.
 */

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const UI_SETTINGS_VERSION = 1;

export function uiSettingsKey(userId: string): string {
  return `taskboard.ui.v${UI_SETTINGS_VERSION}.${userId}`;
}

export function defaultUiSettings(): UiSettings {
  return { collapsed: {}, period: DEFAULT_DONE_PERIOD };
}

function sanitizeCollapsed(value: unknown): Record<string, boolean> {
  const collapsed: Record<string, boolean> = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return collapsed;
  for (const [key, flag] of Object.entries(value as Record<string, unknown>)) {
    if (flag === true) collapsed[key] = true;
  }
  return collapsed;
}

/** Повреждённые или чужие значения игнорируются, настройки открыты по умолчанию. */
export function parseUiSettings(raw: string | null): UiSettings {
  if (!raw) return defaultUiSettings();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return defaultUiSettings();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return defaultUiSettings();
  }
  const record = parsed as { collapsed?: unknown; period?: unknown };
  const period: DonePeriod = isDonePeriod(record.period) ? record.period : DEFAULT_DONE_PERIOD;
  return { collapsed: sanitizeCollapsed(record.collapsed), period };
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
    storage.setItem(
      uiSettingsKey(userId),
      JSON.stringify({ collapsed: settings.collapsed, period: settings.period }),
    );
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
