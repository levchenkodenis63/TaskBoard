import type { CreateProjectInput, UpdateProjectInput } from './dto';
import type { ValidationResult } from './validation';
import { foldCase } from './unicode-case-fold';
import { validateVersion } from './validation';

/**
 * Валидация и нормализация личных проектов: API.md §2, PRODUCT P13.
 * Имя: NFKC, удаление крайних и свёртка внутренних Unicode White_Space в один
 * пробел, 1–80 code points. Ключ уникальности: default case folding + NFC.
 */

export const PROJECT_NAME_MAX_LENGTH = 80;

export const DEFAULT_PROJECT_COLORS = [
  '#8b5cf6',
  '#3b82f6',
  '#06b6d4',
  '#16a34a',
  '#eab308',
  '#ea580c',
  '#dc2626',
  '#ec4899',
  '#9ca3af',
] as const;

const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const CREATE_PROJECT_FIELDS = ['name', 'color'] as const;
const UPDATE_PROJECT_FIELDS = ['version', 'name', 'color'] as const;

/** Свойство White_Space из Unicode (включая NBSP, NEL, LINE/PARAGRAPH SEPARATOR). */
const WHITE_SPACE_RUN =
  /[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+/gu;

function ok<T>(value: T): ValidationResult<T> {
  return { ok: true, value };
}

function fail<T>(error: string): ValidationResult<T> {
  return { ok: false, error };
}

function codePointLength(value: string): number {
  return [...value].length;
}

/**
 * Нормализация отображаемого имени: NFKC, крайние пробелы удаляются, внутренние
 * последовательности Unicode White_Space сворачиваются в один пробел. Регистр
 * сохраняется для отображения.
 */
export function normalizeProjectName(value: string): string {
  return value
    .normalize('NFKC')
    .replace(WHITE_SPACE_RUN, ' ')
    .trim();
}

/**
 * Полное default case folding (C + F) + NFC. Составные формы нормализуются
 * перед сравнением (Ё/Ё), многосимвольные foldings покрыты таблицей
 * unicode-case-fold.ts (Straße/STRASSE, ΟΣ/οσ и др.).
 */
export function projectNameKey(value: string): string {
  return foldCase(value.normalize('NFKC')).normalize('NFC');
}

export function validateProjectName(value: unknown): ValidationResult<string> {
  if (typeof value !== 'string') return fail('name_must_be_string');
  const normalized = normalizeProjectName(value);
  if (normalized.length === 0) return fail('name_required');
  if (codePointLength(normalized) > PROJECT_NAME_MAX_LENGTH) return fail('name_too_long');
  return ok(normalized);
}

export function validateColor(value: unknown): ValidationResult<string> {
  if (typeof value !== 'string' || !COLOR_RE.test(value)) return fail('color_invalid');
  return ok(value);
}

export function parseCreateProjectInput(input: unknown): ValidationResult<CreateProjectInput> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('body_must_be_object');
  }
  const record = input as Record<string, unknown>;
  for (const field of Object.keys(record)) {
    if (!(CREATE_PROJECT_FIELDS as readonly string[]).includes(field)) {
      return fail(`unknown_field:${field}`);
    }
  }

  const name = validateProjectName(record.name);
  if (!name.ok) return fail(name.error);

  const result: CreateProjectInput = { name: name.value, nameKey: projectNameKey(name.value) };
  if (record.color !== undefined) {
    const color = validateColor(record.color);
    if (!color.ok) return fail(color.error);
    result.color = color.value;
  }
  return ok(result);
}

export function parseUpdateProjectInput(input: unknown): ValidationResult<UpdateProjectInput> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('body_must_be_object');
  }
  const record = input as Record<string, unknown>;
  for (const field of Object.keys(record)) {
    if (!(UPDATE_PROJECT_FIELDS as readonly string[]).includes(field)) {
      return fail(`unknown_field:${field}`);
    }
  }

  const version = validateVersion(record.version);
  if (!version.ok) return fail(version.error);

  const result: UpdateProjectInput = { version: version.value };
  let edits = 0;

  if ('name' in record) {
    const name = validateProjectName(record.name);
    if (!name.ok) return fail(name.error);
    result.name = name.value;
    result.nameKey = projectNameKey(name.value);
    edits += 1;
  }

  if ('color' in record) {
    const color = validateColor(record.color);
    if (!color.ok) return fail(color.error);
    result.color = color.value;
    edits += 1;
  }

  if (edits === 0) return fail('no_editable_fields');
  return ok(result);
}
