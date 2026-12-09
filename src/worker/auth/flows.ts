import { bestEffortCleanup } from './best-effort';
import { randomToken, sha256Base64Url, sha256Hex, timingSafeEqualHex } from './crypto';

/**
 * Одноразовый OIDC state с привязкой к браузеру (ARCHITECTURE.md §3).
 * Хранится в D1: погашение переживает перезапуск и параллельные запросы.
 */

export const AUTH_FLOW_TTL_SECONDS = 10 * 60;

export interface PendingFlow {
  readonly state: string;
  /** Значение cookie привязки браузера; в БД попадает только его хэш. */
  readonly binding: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly expiresAt: string;
}

export interface ConsumedFlow {
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly returnPath: string;
}

export type ConsumeFailure = 'invalid_state' | 'state_replayed' | 'browser_mismatch';

export type ConsumeResult =
  | { readonly ok: true; readonly flow: ConsumedFlow }
  | { readonly ok: false; readonly reason: ConsumeFailure };

export interface CreateFlowInput {
  readonly redirectUri: string;
  readonly returnPath: string;
  readonly nowSeconds: number;
}

export function sanitizeReturnPath(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    return undefined;
  }
  if (!value.startsWith('/') || value.startsWith('//')) {
    return undefined;
  }
  if (value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) {
    return undefined;
  }
  return value;
}

export async function createAuthFlow(
  db: D1Database,
  input: CreateFlowInput,
): Promise<PendingFlow> {
  const state = randomToken(32);
  const binding = randomToken(32);
  const nonce = randomToken(32);
  const codeVerifier = randomToken(32);
  const nowIso = new Date(input.nowSeconds * 1000).toISOString();
  const expiresAt = new Date(
    (input.nowSeconds + AUTH_FLOW_TTL_SECONDS) * 1000,
  ).toISOString();

  await db
    .prepare(
      `INSERT INTO auth_flows
         (state_hash, binding_hash, nonce, code_verifier, redirect_uri, return_path, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      await sha256Hex(state),
      await sha256Hex(binding),
      nonce,
      codeVerifier,
      input.redirectUri,
      input.returnPath,
      nowIso,
      expiresAt,
    )
    .run();

  // State уже записан: уборка истёкших flow не должна отменять redirect
  // и cookie привязки браузера.
  await bestEffortCleanup(() =>
    db.prepare('DELETE FROM auth_flows WHERE expires_at <= ?').bind(nowIso).run(),
  );

  return {
    state,
    binding,
    nonce,
    codeVerifier,
    codeChallenge: await sha256Base64Url(codeVerifier),
    expiresAt,
  };
}

interface FlowRow {
  readonly bindingHash: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly returnPath: string | null;
  readonly expiresAt: string;
  readonly usedAt: string | null;
}

export async function consumeAuthFlow(
  db: D1Database,
  input: { readonly state: string; readonly binding: string; readonly nowSeconds: number },
): Promise<ConsumeResult> {
  const stateHash = await sha256Hex(input.state);
  const nowIso = new Date(input.nowSeconds * 1000).toISOString();

  const row = await db
    .prepare(
      `SELECT binding_hash AS bindingHash, nonce, code_verifier AS codeVerifier,
              redirect_uri AS redirectUri, return_path AS returnPath,
              expires_at AS expiresAt, used_at AS usedAt
       FROM auth_flows WHERE state_hash = ? LIMIT 1`,
    )
    .bind(stateHash)
    .first<FlowRow>();

  if (!row || row.expiresAt <= nowIso) {
    return { ok: false, reason: 'invalid_state' };
  }
  if (row.usedAt !== null) {
    return { ok: false, reason: 'state_replayed' };
  }

  const bindingHash = await sha256Hex(input.binding);
  if (!timingSafeEqualHex(row.bindingHash, bindingHash)) {
    return { ok: false, reason: 'browser_mismatch' };
  }

  // Атомарное погашение: из параллельных callback выигрывает ровно один.
  const consumed = await db
    .prepare(
      `UPDATE auth_flows SET used_at = ?
       WHERE state_hash = ? AND binding_hash = ? AND used_at IS NULL AND expires_at > ?`,
    )
    .bind(nowIso, stateHash, bindingHash, nowIso)
    .run();

  if (consumed.meta.changes !== 1) {
    return { ok: false, reason: 'state_replayed' };
  }

  return {
    ok: true,
    flow: {
      nonce: row.nonce,
      codeVerifier: row.codeVerifier,
      redirectUri: row.redirectUri,
      returnPath: row.returnPath ?? '/',
    },
  };
}
