/**
 * Проверки входящего запроса: точный MIME-тип и ограничение тела по байтам
 * во время чтения (в том числе без Content-Length).
 */

export const MAX_JSON_BODY_BYTES = 16 * 1024;

/**
 * Принимает только `application/json` (без суффиксов вида `+json`).
 * Параметры допустимы; если charset указан, он должен быть UTF-8.
 */
export function isJsonContentType(header: string | null | undefined): boolean {
  if (typeof header !== 'string' || header.length === 0) {
    return false;
  }
  const parts = header.split(';');
  const mediaType = (parts[0] ?? '').trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return false;
  }
  for (const rawParameter of parts.slice(1)) {
    const parameter = rawParameter.trim();
    if (parameter.length === 0) {
      continue;
    }
    const separator = parameter.indexOf('=');
    if (separator <= 0) {
      return false;
    }
    const name = parameter.slice(0, separator).trim().toLowerCase();
    const value = parameter
      .slice(separator + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .toLowerCase();
    if (name === 'charset' && value !== 'utf-8' && value !== 'utf8') {
      return false;
    }
  }
  return true;
}

export type JsonBodyResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: 'empty' | 'invalid_json' | 'too_large' };

/**
 * Читает тело потоком и прерывает чтение при превышении лимита.
 * Content-Length используется только как ранняя подсказка и не заменяет подсчёт.
 */
export async function readJsonBody(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<JsonBodyResult> {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const trimmed = declaredLength.trim();
    if (!/^[0-9]+$/.test(trimmed)) {
      return { ok: false, reason: 'invalid_json' };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      return { ok: false, reason: 'invalid_json' };
    }
    if (parsed > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  }

  const body = request.body;
  if (!body) {
    return { ok: false, reason: 'empty' };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, reason: 'too_large' };
    }
    chunks.push(value);
  }

  if (total === 0) {
    return { ok: false, reason: 'empty' };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }

  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
}
