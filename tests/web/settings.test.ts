import { describe, expect, it } from 'vitest';
import {
  COMPACT_BREAKPOINT,
  defaultUiSettings,
  loadUiSettings,
  parseUiSettings,
  resolveView,
  saveUiSettings,
  serializeUiSettings,
  uiSettingsKey,
} from '../../src/web/board/settings';
import { ALL_TASKS_FILTER, NO_PROJECT_FILTER } from '../../src/web/board/types';
import { createMemoryStorage } from './support/harness';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';

describe('UI-настройки на устройстве', () => {
  it('по умолчанию: группы открыты, период 7 дней, системная тема, адаптивный вид', () => {
    expect(defaultUiSettings()).toEqual({
      collapsed: {},
      period: '7d',
      theme: 'system',
      view: 'auto',
      compactStatus: 'IN_PROGRESS',
      projectFilter: ALL_TASKS_FILTER,
    });
    const storage = createMemoryStorage();
    expect(loadUiSettings(storage, 'user-1')).toEqual(defaultUiSettings());
  });

  it('сохраняются отдельно по user.id и переживают перезагрузку', () => {
    const storage = createMemoryStorage();
    saveUiSettings(storage, 'user-1', {
      ...defaultUiSettings(),
      collapsed: { 'BACKLOG:MAJOR': true },
      period: '30d',
      theme: 'dark',
      view: 'compact',
      compactStatus: 'DONE',
      projectFilter: { kind: 'project', id: PROJECT_ID },
    });
    saveUiSettings(storage, 'user-2', {
      ...defaultUiSettings(),
      collapsed: { 'DONE:LOW': true },
      period: 'all',
    });

    expect(loadUiSettings(storage, 'user-1')).toEqual({
      collapsed: { 'BACKLOG:MAJOR': true },
      period: '30d',
      theme: 'dark',
      view: 'compact',
      compactStatus: 'DONE',
      projectFilter: { kind: 'project', id: PROJECT_ID },
    });
    expect(loadUiSettings(storage, 'user-2')).toEqual({
      ...defaultUiSettings(),
      collapsed: { 'DONE:LOW': true },
      period: 'all',
    });
    expect(uiSettingsKey('user-1')).not.toBe(uiSettingsKey('user-2'));
  });

  it('на диск попадают только перечисленные настройки', () => {
    const storage = createMemoryStorage();
    saveUiSettings(storage, 'user-1', {
      ...defaultUiSettings(),
      collapsed: { 'DONE:NORMAL': true },
      period: 'today',
      projectFilter: NO_PROJECT_FILTER,
    });
    const raw = storage.getItem(uiSettingsKey('user-1'));
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      'collapsed',
      'compactStatus',
      'period',
      'projectFilter',
      'theme',
      'view',
    ]);
    // Черновики, задачи, поисковые строки и токены не сохраняются.
    expect(raw).not.toContain('draft');
    expect(raw).not.toContain('query');
    expect(raw).not.toContain('token');
    expect(parsed.projectFilter).toBe('none');
  });

  it('прежние значения v1 сохраняются, новые поля получают defaults', () => {
    const legacy = JSON.stringify({ collapsed: { 'IN_PROGRESS:LOW': true }, period: '30d' });
    expect(parseUiSettings(legacy)).toEqual({
      ...defaultUiSettings(),
      collapsed: { 'IN_PROGRESS:LOW': true },
      period: '30d',
    });
  });

  it('невалидные поля заменяются defaults независимо друг от друга', () => {
    const raw = JSON.stringify({
      collapsed: { a: 'yes', b: true },
      period: 'year',
      theme: 'neon',
      view: 'wide',
      compactStatus: 'ARCHIVED',
      projectFilter: 'not-a-uuid',
    });
    expect(parseUiSettings(raw)).toEqual({
      collapsed: { b: true },
      period: '7d',
      theme: 'system',
      view: 'auto',
      compactStatus: 'IN_PROGRESS',
      projectFilter: ALL_TASKS_FILTER,
    });

    // Валидные поля не откатываются из-за соседних невалидных.
    const partial = JSON.stringify({
      collapsed: { 'BACKLOG:BLOCKER': true },
      period: 'today',
      theme: 'light',
      view: 'board',
      compactStatus: 'BACKLOG',
      projectFilter: 'none',
    });
    expect(parseUiSettings(partial)).toEqual({
      collapsed: { 'BACKLOG:BLOCKER': true },
      period: 'today',
      theme: 'light',
      view: 'board',
      compactStatus: 'BACKLOG',
      projectFilter: NO_PROJECT_FILTER,
    });
  });

  it('повреждённые и чужие значения игнорируются', () => {
    expect(parseUiSettings('not json')).toEqual(defaultUiSettings());
    expect(parseUiSettings(JSON.stringify(['x']))).toEqual(defaultUiSettings());
    expect(parseUiSettings(JSON.stringify({ projectFilter: 'all' })).projectFilter).toEqual(
      ALL_TASKS_FILTER,
    );
    expect(serializeUiSettings(defaultUiSettings())).toContain('"projectFilter":"all"');
  });
});

describe('вид и тема', () => {
  it('без ручного выбора вид адаптивный: уже 900 px — Compact', () => {
    expect(resolveView('auto', COMPACT_BREAKPOINT - 1)).toBe('compact');
    expect(resolveView('auto', 360)).toBe('compact');
    expect(resolveView('auto', COMPACT_BREAKPOINT)).toBe('board');
    expect(resolveView('auto', 1440)).toBe('board');
  });

  it('ручной выбор имеет приоритет над шириной экрана', () => {
    expect(resolveView('compact', 1440)).toBe('compact');
    expect(resolveView('board', 360)).toBe('board');
  });
});
