import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PRIORITY,
  DEFAULT_STATUS,
  PRIORITY_ORDER,
  STATUSES,
  isPriority,
  isStatus,
} from '../src/shared/enums';
import { parseCreateTaskInput, validateSummary } from '../src/shared/validation';

describe('shared enums', () => {
  it('фиксирует три статуса и пять приоритетов в согласованном порядке', () => {
    expect([...STATUSES]).toEqual(['BACKLOG', 'IN_PROGRESS', 'DONE']);
    expect(PRIORITY_ORDER).toEqual({ BLOCKER: 0, CRITICAL: 1, MAJOR: 2, NORMAL: 3, LOW: 4 });
    expect(DEFAULT_STATUS).toBe('BACKLOG');
    expect(DEFAULT_PRIORITY).toBe('NORMAL');
  });

  it('отклоняет неизвестные значения enum', () => {
    expect(isStatus('DONE')).toBe(true);
    expect(isStatus('IN_REVIEW')).toBe(false);
    expect(isStatus(null)).toBe(false);
    expect(isPriority('LOW')).toBe(true);
    expect(isPriority('HIGH')).toBe(false);
  });
});

describe('parseCreateTaskInput', () => {
  it('применяет defaults и trim для summary', () => {
    expect(parseCreateTaskInput({ summary: '  Купить молоко  ' })).toEqual({
      ok: true,
      value: {
        summary: 'Купить молоко',
        description: '',
        status: 'BACKLOG',
        priority: 'NORMAL',
        projectId: null,
      },
    });
  });

  it('принимает полный вход', () => {
    expect(
      parseCreateTaskInput({
        summary: 'Релиз',
        description: 'Описание',
        status: 'IN_PROGRESS',
        priority: 'BLOCKER',
      }),
    ).toEqual({
      ok: true,
      value: {
        summary: 'Релиз',
        description: 'Описание',
        status: 'IN_PROGRESS',
        priority: 'BLOCKER',
        projectId: null,
      },
    });
  });

  it.each([
    [undefined, 'body_must_be_object'],
    [null, 'body_must_be_object'],
    [[], 'body_must_be_object'],
    [{}, 'summary_must_be_string'],
    [{ summary: null }, 'summary_must_be_string'],
    [{ summary: '   ' }, 'summary_required'],
    [{ summary: 'задача', status: 'IN_REVIEW' }, 'status_invalid'],
    [{ summary: 'задача', priority: 'HIGH' }, 'priority_invalid'],
    [{ summary: 'задача', description: 1 }, 'description_must_be_string'],
    [{ summary: 'задача', id: 'client-id' }, 'unknown_field:id'],
    [{ summary: 'задача', version: 5 }, 'unknown_field:version'],
  ])('отклоняет невалидный вход %j', (input, error) => {
    expect(parseCreateTaskInput(input)).toEqual({ ok: false, error });
  });

  it('границы длины: 200 code points допустимы, 201 — нет', () => {
    expect(validateSummary('a'.repeat(200)).ok).toBe(true);
    expect(validateSummary('a'.repeat(201))).toEqual({ ok: false, error: 'summary_too_long' });
    expect(validateSummary('😀'.repeat(200)).ok).toBe(true);
  });
});
