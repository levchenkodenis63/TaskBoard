export interface VerifiedOidcIdentity {
  oidcSub: string;
  telegramId: string;
  phoneNumber: string;
  phoneVerified: true;
}

export type IdentityErrorCode =
  | 'missing_sub'
  | 'missing_telegram_id'
  | 'missing_phone'
  | 'phone_not_verified';

export type IdentityDecision =
  | { ok: true; identity: VerifiedOidcIdentity }
  | { ok: false; reason: IdentityErrorCode };

function readTelegramId(claims: Readonly<Record<string, unknown>>): string | undefined {
  const raw = claims['id'];
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw)) {
    return raw;
  }
  return undefined;
}

export function extractVerifiedOidcIdentity(
  claims: Readonly<Record<string, unknown>>,
): IdentityDecision {
  const rawSub = claims['sub'];
  if (typeof rawSub !== 'string' || rawSub.length === 0) {
    return { ok: false, reason: 'missing_sub' };
  }

  const telegramId = readTelegramId(claims);
  if (!telegramId) {
    return { ok: false, reason: 'missing_telegram_id' };
  }

  const phoneNumber = claims['phone_number'];
  if (typeof phoneNumber !== 'string' || phoneNumber.length === 0) {
    return { ok: false, reason: 'missing_phone' };
  }
  if (claims['phone_number_verified'] !== true) {
    return { ok: false, reason: 'phone_not_verified' };
  }

  return {
    ok: true,
    identity: {
      oidcSub: rawSub,
      telegramId,
      phoneNumber,
      phoneVerified: true,
    },
  };
}

export interface ExistingIdentityLink {
  oidcSub: string;
  telegramId: string;
}

export interface IdentityLinkInput {
  identity: VerifiedOidcIdentity;
  botApiFromId?: string;
  miniAppUserId?: string;
  existingBySub?: ExistingIdentityLink;
  existingByTelegramId?: ExistingIdentityLink;
}

export type LinkErrorCode =
  | 'bot_api_id_mismatch'
  | 'init_data_id_mismatch'
  | 'identity_conflict';

export type LinkDecision =
  | { ok: true; action: 'create_new' | 'use_existing'; link: ExistingIdentityLink }
  | { ok: false; reason: LinkErrorCode };

export function decideIdentityLink(input: IdentityLinkInput): LinkDecision {
  const { identity } = input;

  if (
    input.botApiFromId !== undefined &&
    input.botApiFromId !== identity.telegramId
  ) {
    return { ok: false, reason: 'bot_api_id_mismatch' };
  }
  if (
    input.miniAppUserId !== undefined &&
    input.miniAppUserId !== identity.telegramId
  ) {
    return { ok: false, reason: 'init_data_id_mismatch' };
  }

  const bySub = input.existingBySub;
  const byTelegramId = input.existingByTelegramId;

  if (bySub && byTelegramId) {
    if (
      bySub.oidcSub !== byTelegramId.oidcSub ||
      bySub.telegramId !== byTelegramId.telegramId
    ) {
      return { ok: false, reason: 'identity_conflict' };
    }
    if (
      bySub.oidcSub !== identity.oidcSub ||
      bySub.telegramId !== identity.telegramId
    ) {
      return { ok: false, reason: 'identity_conflict' };
    }
    return { ok: true, action: 'use_existing', link: bySub };
  }

  if (bySub) {
    if (bySub.oidcSub !== identity.oidcSub) {
      return { ok: false, reason: 'identity_conflict' };
    }
    if (bySub.telegramId !== identity.telegramId) {
      return { ok: false, reason: 'identity_conflict' };
    }
    return { ok: true, action: 'use_existing', link: bySub };
  }

  if (byTelegramId) {
    if (byTelegramId.telegramId !== identity.telegramId) {
      return { ok: false, reason: 'identity_conflict' };
    }
    if (byTelegramId.oidcSub !== identity.oidcSub) {
      return { ok: false, reason: 'identity_conflict' };
    }
    return { ok: true, action: 'use_existing', link: byTelegramId };
  }

  return {
    ok: true,
    action: 'create_new',
    link: {
      oidcSub: identity.oidcSub,
      telegramId: identity.telegramId,
    },
  };
}
