import type { CreateTaskInput } from './dto';
import { DEFAULT_PRIORITY, DEFAULT_STATUS, isPriority, isStatus } from './enums';

/**
 * Общая валидация входа без секретов и без побочных эффектов: API.md §1.
 * Ограничения 1–200 / 0–10 000 считаются в Unicode code points.
 */

export const SUMMARY_MAX_LENGTH = 200;
export const DESCRIPTION_MAX_LENGTH = 10_000;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const ok = <T>(value: T): ValidationResult<T> => ({ ok: true, value });
const fail = <T>(error: string): ValidationResult<T> => ({ ok: false, error });

const CREATE_TASK_FIELDS = ['summary', 'description', 'status', 'priority'] as const;

function codePointLength(value: string): number {
  return [...value].length;
}

/** Summary: trim, 1–200 code points, не обрезается молча. */
export function validateSummary(value: unknown): ValidationResult<string> {
  if (typeof value !== 'string') return fail('summary_must_be_string');
  const trimmed = value.trim();
  if (trimmed.length === 0) return fail('summary_required');
  if (codePointLength(trimmed) > SUMMARY_MAX_LENGTH) return fail('summary_too_long');
  return ok(trimmed);
}

/** Description: необязательное plain text, 0–10 000 code points. */
export function validateDescription(value: unknown): ValidationResult<string> {
  if (value === undefined) return ok('');
  if (typeof value !== 'string') return fail('description_must_be_string');
  if (codePointLength(value) > DESCRIPTION_MAX_LENGTH) return fail('description_too_long');
  return ok(value);
}

/** Status: необязателен, default BACKLOG, неизвестное значение отклоняется. */
export function validateStatus(value: unknown): ValidationResult<CreateTaskInput['status']> {
  if (value === undefined) return ok(DEFAULT_STATUS);
  if (!isStatus(value)) return fail('status_invalid');
  return ok(value);
}

/** Priority: необязателен, default NORMAL, неизвестное значение отклоняется. */
export function validatePriority(value: unknown): ValidationResult<CreateTaskInput['priority']> {
  if (value === undefined) return ok(DEFAULT_PRIORITY);
  if (!isPriority(value)) return fail('priority_invalid');
  return ok(value);
}

/**
 * Разбор тела POST /api/v1/tasks.
 * Отклоняет null, не-объекты, неизвестные поля и client-supplied id/key/version.
 */
export function parseCreateTaskInput(input: unknown): ValidationResult<CreateTaskInput> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('body_must_be_object');
  }

  const record = input as Record<string, unknown>;
  for (const field of Object.keys(record)) {
    if (!(CREATE_TASK_FIELDS as readonly string[]).includes(field)) {
      return fail(`unknown_field:${field}`);
    }
  }

  const summary = validateSummary(record.summary);
  if (!summary.ok) return fail(summary.error);

  const description = validateDescription(record.description);
  if (!description.ok) return fail(description.error);

  const status = validateStatus(record.status);
  if (!status.ok) return fail(status.error);

  const priority = validatePriority(record.priority);
  if (!priority.ok) return fail(priority.error);

  return ok({
    summary: summary.value,
    description: description.value,
    status: status.value,
    priority: priority.value,
  });
}
