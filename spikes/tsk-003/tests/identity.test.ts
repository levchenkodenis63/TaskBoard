import { describe, expect, it } from 'vitest';
import {
  decideIdentityLink,
  extractVerifiedOidcIdentity,
  type ExistingIdentityLink,
  type VerifiedOidcIdentity,
} from '../src/identity';

const TELEGRAM_ID = '424242';
const OIDC_SUB = 'oidc-subject-synthetic';
const PHONE = '+10000000000';

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: OIDC_SUB,
    id: Number(TELEGRAM_ID),
    phone_number: PHONE,
    phone_number_verified: true,
    ...overrides,
  };
}

function verifiedIdentity(): VerifiedOidcIdentity {
  const decision = extractVerifiedOidcIdentity(claims());
  if (!decision.ok) {
    throw new Error(`expected valid synthetic identity, got ${decision.reason}`);
  }
  return decision.identity;
}

describe('Связь идентификаторов: подписанные claims', () => {
  it('принимает sub, Telegram id и подтверждённый телефон', () => {
    const decision = extractVerifiedOidcIdentity(claims());
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.identity.oidcSub).toBe(OIDC_SUB);
      expect(decision.identity.telegramId).toBe(TELEGRAM_ID);
      expect(decision.identity.phoneVerified).toBe(true);
    }
  });

  it('не создаёт аккаунт без телефона', () => {
    expect(
      extractVerifiedOidcIdentity(
        claims({ phone_number: undefined }),
      ),
    ).toEqual({ ok: false, reason: 'missing_phone' });
  });

  it('не создаёт аккаунт при неподтверждённом телефоне', () => {
    expect(
      extractVerifiedOidcIdentity(
        claims({ phone_number_verified: false }),
      ),
    ).toEqual({ ok: false, reason: 'phone_not_verified' });
  });

  it('не подменяет отсутствующий Telegram id значением sub', () => {
    expect(
      extractVerifiedOidcIdentity(claims({ id: undefined })),
    ).toEqual({ ok: false, reason: 'missing_telegram_id' });
  });

  it('принимает Telegram id строкой, сохраняя его как строку', () => {
    const decision = extractVerifiedOidcIdentity(claims({ id: TELEGRAM_ID }));
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.identity.telegramId).toBe(TELEGRAM_ID);
    }
  });
});

describe('Связь идентификаторов: Bot API и initData', () => {
  it('создаёт связь, когда id из подписи, Bot API и initData совпадают', () => {
    const decision = decideIdentityLink({
      identity: verifiedIdentity(),
      botApiFromId: TELEGRAM_ID,
      miniAppUserId: TELEGRAM_ID,
    });
    expect(decision).toEqual({
      ok: true,
      action: 'create_new',
      link: { oidcSub: OIDC_SUB, telegramId: TELEGRAM_ID },
    });
  });

  it('отклоняет несовпадение с Bot API from.id', () => {
    expect(
      decideIdentityLink({
        identity: verifiedIdentity(),
        botApiFromId: '999999',
      }),
    ).toEqual({ ok: false, reason: 'bot_api_id_mismatch' });
  });

  it('отклоняет несовпадение с initData user.id', () => {
    expect(
      decideIdentityLink({
        identity: verifiedIdentity(),
        miniAppUserId: '999999',
      }),
    ).toEqual({ ok: false, reason: 'init_data_id_mismatch' });
  });

  it('использует существующую связь при полном совпадении', () => {
    const existing: ExistingIdentityLink = {
      oidcSub: OIDC_SUB,
      telegramId: TELEGRAM_ID,
    };
    expect(
      decideIdentityLink({
        identity: verifiedIdentity(),
        botApiFromId: TELEGRAM_ID,
        miniAppUserId: TELEGRAM_ID,
        existingBySub: existing,
        existingByTelegramId: existing,
      }),
    ).toEqual({ ok: true, action: 'use_existing', link: existing });
  });

  it('отказывает при конфликте sub и Telegram id, не объединяя аккаунты', () => {
    expect(
      decideIdentityLink({
        identity: verifiedIdentity(),
        existingBySub: {
          oidcSub: OIDC_SUB,
          telegramId: '111111',
        },
      }),
    ).toEqual({ ok: false, reason: 'identity_conflict' });

    expect(
      decideIdentityLink({
        identity: verifiedIdentity(),
        existingByTelegramId: {
          oidcSub: 'another-subject',
          telegramId: TELEGRAM_ID,
        },
      }),
    ).toEqual({ ok: false, reason: 'identity_conflict' });
  });

  it('не использует телефон как ключ объединения', () => {
    const samePhoneOtherIdentity = extractVerifiedOidcIdentity(
      claims({ sub: 'another-subject', id: 777777 }),
    );
    expect(samePhoneOtherIdentity.ok).toBe(true);
    if (!samePhoneOtherIdentity.ok) {
      return;
    }
    expect(
      decideIdentityLink({
        identity: samePhoneOtherIdentity.identity,
      }),
    ).toEqual({
      ok: true,
      action: 'create_new',
      link: { oidcSub: 'another-subject', telegramId: '777777' },
    });
  });
});
