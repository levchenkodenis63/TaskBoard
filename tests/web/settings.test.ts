import { describe, expect, it } from 'vitest';
import {
  defaultUiSettings,
  loadUiSettings,
  parseUiSettings,
  saveUiSettings,
  uiSettingsKey,
} from '../../src/web/board/settings';
import { createMemoryStorage } from './support/harness';

describe('UI-настройки на устройстве', () => {
  it('по умолчанию все группы открыты и период 7 дней', () => {
    expect(defaultUiSettings()).toEqual({ collapsed: {}, period: '7d' });
    const storage = createMemoryStorage();
    expect(loadUiSettings(storage, 'user-1')).toEqual({ collapsed: {}, period: '7d' });
  });

  it('сохраняются отдельно по user.id и переживают перезагрузку', () => {
    const storage = createMemoryStorage();
    saveUiSettings(storage, 'user-1', { collapsed: { 'BACKLOG:MAJOR': true }, period: '30d' });
    saveUiSettings(storage, 'user-2', { collapsed: { 'DONE:LOW': true }, period: 'all' });

    expect(loadUiSettings(storage, 'user-1')).toEqual({
      collapsed: { 'BACKLOG:MAJOR': true },
      period: '30d',
    });
    expect(loadUiSettings(storage, 'user-2')).toEqual({
      collapsed: { 'DONE:LOW': true },
      period: 'all',
    });
    expect(uiSettingsKey('user-1')).not.toBe(uiSettingsKey('user-2'));
  });

  it('на диск попадают только свёрнутость и период', () => {
    const storage = createMemoryStorage();
    saveUiSettings(storage, 'user-1', { collapsed: { 'DONE:NORMAL': true }, period: 'today' });
    const raw = storage.getItem(uiSettingsKey('user-1'));
    expect(raw).not.toBeNull();
    expect(Object.keys(JSON.parse(raw ?? '{}') as object).sort()).toEqual([
      'collapsed',
      'period',
    ]);
  });

  it('повреждённые и чужие значения игнорируются', () => {
    expect(parseUiSettings('not json')).toEqual({ collapsed: {}, period: '7d' });
    expect(parseUiSettings(JSON.stringify({ period: 'year', collapsed: { a: 'yes', b: true } })))
      .toEqual({ collapsed: { b: true }, period: '7d' });
    expect(parseUiSettings(JSON.stringify(['x']))).toEqual({ collapsed: {}, period: '7d' });
  });
});
