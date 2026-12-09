import type { CreateTaskInput, UpdateTaskInput } from './dto';
import { DEFAULT_PRIORITY, DEFAULT_STATUS, isPriority, isStatus } from './enums';

/**
 * Общая валидация входа без секретов и без побочных эффектов: API.md §1–2.
 * Ограничения 1–200 / 0–10 000 считаются в Unicode code points.
 */

export const SUMMARY_MAX_LENGTH = 200;
export const DESCRIPTION_MAX_LENGTH = 10_000;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const ok = <T>(value: T): ValidationResult<T> => ({ ok: true, value });
const fail = <T>(error: string): ValidationResult<T> => ({ ok: false, error });

const CREATE_TASK_FIELDS = ['summary', 'description', 'status', 'priority', 'projectId'] as const;
const UPDATE_TASK_FIELDS = ['summary', 'description', 'status', 'priority', 'projectId', 'version'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function codePointLength(value: string): number {
  return [...value].length;
}

function hasUnknownFields(
  input: object,
  allowed: readonly string[],
): string | undefined {
  const unknown = Object.keys(input).find((field) => !(allowed as readonly string[]).includes(field));
  return unknown ? `unknown_field:${unknown}` : undefined;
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
 * projectId: UUID либо null. Для PATCH undefined означает «поле не передано»,
 * null — «снять проект». Существование и владение проверяет сервер в SQL.
 */
export function validateProjectId(
  value: unknown,
  options: { readonly allowUndefined: boolean } = { allowUndefined: false },
): ValidationResult<string | null | undefined> {
  if (value === undefined && options.allowUndefined) return ok(undefined);
  if (value === undefined || value === null) return ok(null);
  if (typeof value !== 'string') return fail('project_id_must_be_string');
  if (!UUID_RE.test(value)) return fail('project_id_invalid');
  return ok(value);
}

/** Version: положительное целое, старт 1. */
export function validateVersion(value: unknown): ValidationResult<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return fail('version_invalid');
  }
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

  const unknown = hasUnknownFields(input, CREATE_TASK_FIELDS);
  if (unknown) return fail(unknown);

  const record = input as Record<string, unknown>;
  const summary = validateSummary(record.summary);
  if (!summary.ok) return fail(summary.error);

  const description = validateDescription(record.description);
  if (!description.ok) return fail(description.error);

  const status = validateStatus(record.status);
  if (!status.ok) return fail(status.error);

  const priority = validatePriority(record.priority);
  if (!priority.ok) return fail(priority.error);

  const projectId = validateProjectId(record.projectId);
  if (!projectId.ok) return fail(projectId.error);

  return ok({
    summary: summary.value,
    description: description.value,
    status: status.value,
    priority: priority.value,
    projectId: projectId.value as string | null,
  });
}

/**
 * Разбор тела PATCH /api/v1/tasks/{id}. version обязателен, минимум одно
 * редактируемое поле; projectId: null снимает связь, отсутствие сохраняет её.
 */
export function parseUpdateTaskInput(input: unknown): ValidationResult<UpdateTaskInput> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('body_must_be_object');
  }

  const unknown = hasUnknownFields(input, UPDATE_TASK_FIELDS);
  if (unknown) return fail(unknown);

  const record = input as Record<string, unknown>;
  const version = validateVersion(record.version);
  if (!version.ok) return fail(version.error);

  const result: UpdateTaskInput = { version: version.value };
  let edits = 0;

  if ('summary' in record) {
    const summary = validateSummary(record.summary);
    if (!summary.ok) return fail(summary.error);
    result.summary = summary.value;
    edits += 1;
  }

  if ('description' in record) {
    const description = validateDescription(record.description);
    if (!description.ok) return fail(description.error);
    result.description = description.value;
    edits += 1;
  }

  if ('status' in record) {
    const status = validateStatus(record.status);
    if (!status.ok) return fail(status.error);
    result.status = status.value;
    edits += 1;
  }

  if ('priority' in record) {
    const priority = validatePriority(record.priority);
    if (!priority.ok) return fail(priority.error);
    result.priority = priority.value;
    edits += 1;
  }

  if ('projectId' in record) {
    const projectId = validateProjectId(record.projectId, { allowUndefined: true });
    if (!projectId.ok) return fail(projectId.error);
    result.projectId = projectId.value as string | null;
    edits += 1;
  }

  if (edits === 0) return fail('no_editable_fields');
  return ok(result);
}
