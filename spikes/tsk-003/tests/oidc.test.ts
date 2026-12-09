import {
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { sha256Base64Url } from '../src/crypto';
import {
  IdTokenError,
  OidcFlowError,
  OidcStateStore,
  buildAuthorizationUrl,
  completeAuthorizationCodeLogin,
  verifyIdToken,
  type IdTokenErrorCode,
  type OidcConfig,
  type RsaJwk,
} from '../src/oidc';

const NOW = 1_800_000_000;
const ISSUER = 'https://issuer.example.test';
const CLIENT_ID = 'test-client-id';
const REDIRECT_URI = 'https://app.example.test/auth/callback';
const BROWSER_BINDING = 'browser-binding-value-for-tests';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const { privateKey: otherPrivateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const exportedPublicJwk = publicKey.export({ format: 'jwk' }) as {
  kty: 'RSA';
  n: string;
  e: string;
};
const jwk: RsaJwk = {
  ...exportedPublicJwk,
  kid: 'test-key',
  alg: 'RS256',
  use: 'sig',
};

const config: OidcConfig = {
  issuer: ISSUER,
  clientId: CLIENT_ID,
  redirectUri: REDIRECT_URI,
  authorizationEndpoint: 'https://issuer.example.test/authorize',
};

function baseClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: 'oidc-subject-synthetic',
    id: 424242,
    exp: NOW + 300,
    iat: NOW,
    nonce: 'synthetic-nonce',
    ...overrides,
  };
}

function encodeJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signToken(
  claims: Record<string, unknown>,
  options: {
    key?: KeyObject;
    kid?: string;
    alg?: string;
  } = {},
): string {
  const header = {
    alg: options.alg ?? 'RS256',
    typ: 'JWT',
    kid: options.kid ?? 'test-key',
  };
  const unsigned = `${encodeJson(header)}.${encodeJson(claims)}`;
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(unsigned),
    options.key ?? privateKey,
  );
  return `${unsigned}.${signature.toString('base64url')}`;
}

function expectIdTokenError(
  action: () => unknown,
  code: IdTokenErrorCode,
): void {
  try {
    action();
    throw new Error('expected id_token rejection');
  } catch (error) {
    expect(error).toBeInstanceOf(IdTokenError);
    expect((error as IdTokenError).code).toBe(code);
  }
}

function verify(token: string, expectedNonce?: string) {
  return verifyIdToken({
    token,
    jwks: [jwk],
    issuer: ISSUER,
    audience: CLIENT_ID,
    nowSeconds: NOW,
    expectedNonce,
  });
}

describe('OIDC id_token: положительный сценарий', () => {
  it('принимает корректную RS256-подпись и claims', () => {
    const verified = verify(signToken(baseClaims()), 'synthetic-nonce');
    expect(verified.sub).toBe('oidc-subject-synthetic');
    expect(verified.nonce).toBe('synthetic-nonce');
    expect(verified.claims['id']).toBe(424242);
  });
});

describe('OIDC id_token: негативные сценарии', () => {
  it('отклоняет неверную подпись', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims(), { key: otherPrivateKey })),
      'bad_signature',
    );
  });

  it('отклоняет неизвестный kid', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims(), { kid: 'unknown-key' })),
      'unknown_key',
    );
  });

  it('отклоняет неверный alg', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims(), { alg: 'none' })),
      'unsupported_alg',
    );
  });

  it('отклоняет неверный issuer', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims({ iss: 'https://evil.example.test' }))),
      'issuer',
    );
  });

  it('отклоняет неверный audience', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims({ aud: 'another-client' }))),
      'audience',
    );
  });

  it('принимает одноэлементный audience-массив с целевым client_id', () => {
    const verified = verify(
      signToken(baseClaims({ aud: [CLIENT_ID] })),
      'synthetic-nonce',
    );
    expect(verified.sub).toBe('oidc-subject-synthetic');
  });

  it('отклоняет audience-массив с дополнительным получателем', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims({ aud: ['another-client', CLIENT_ID] }))),
      'audience',
    );
  });

  it('отклоняет audience некорректного типа', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims({ aud: 123 }))),
      'audience',
    );
    expectIdTokenError(
      () => verify(signToken(baseClaims({ aud: [] }))),
      'audience',
    );
  });

  it('отклоняет токен без iat', () => {
    const claims = baseClaims();
    delete claims['iat'];
    expectIdTokenError(() => verify(signToken(claims)), 'malformed');
  });

  it('отклоняет iat из будущего сверх допуска', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims({ iat: NOW + 61 }))),
      'issued_in_future',
    );
  });

  it('отклоняет истёкший токен', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims({ exp: NOW - 1 }))),
      'expired',
    );
  });

  it('отклоняет неверный nonce', () => {
    expectIdTokenError(
      () => verify(signToken(baseClaims()), 'different-nonce'),
      'nonce',
    );
  });

  it('отклоняет токен без sub', () => {
    const claims = baseClaims();
    delete claims['sub'];
    expectIdTokenError(() => verify(signToken(claims)), 'malformed');
  });

  it('отклоняет повреждённый JWT', () => {
    expectIdTokenError(() => verify('not-a-jwt'), 'malformed');
  });
});

describe('OIDC state и PKCE S256', () => {
  it('строит authorization URL с PKCE S256, state и scope без verifier/secret', () => {
    const store = new OidcStateStore();
    const pending = store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
    });
    const url = new URL(buildAuthorizationUrl(config, pending));
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('openid profile phone');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(
      sha256Base64Url(pending.codeVerifier),
    );
    expect(url.searchParams.get('state')).toBe(pending.state);
    expect(url.searchParams.get('nonce')).toBe(pending.nonce);
    expect(url.searchParams.has('code_verifier')).toBe(false);
    expect(url.searchParams.has('client_secret')).toBe(false);
  });

  it('завершает flow: state связан с браузером, PKCE проверяется, id_token валиден', async () => {
    const store = new OidcStateStore();
    const pending = store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
    });
    const exchange = vi.fn(
      async (request: {
        code: string;
        redirectUri: string;
        clientId: string;
        codeVerifier: string;
      }) => {
        expect(request.redirectUri).toBe(REDIRECT_URI);
        expect(request.clientId).toBe(CLIENT_ID);
        expect(sha256Base64Url(request.codeVerifier)).toBe(pending.codeChallenge);
        return signToken(baseClaims({ nonce: pending.nonce }));
      },
    );

    const result = await completeAuthorizationCodeLogin({
      config,
      stateStore: store,
      code: 'one-time-code',
      state: pending.state,
      browserBinding: BROWSER_BINDING,
      nowSeconds: NOW,
      jwks: [jwk],
      exchangeAuthorizationCode: exchange,
    });

    expect(result.sub).toBe('oidc-subject-synthetic');
    expect(result.nonce).toBe(pending.nonce);
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('отклоняет callback, если провайдер не вернул отправленный nonce', async () => {
    const store = new OidcStateStore();
    const pending = store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
    });
    await expect(
      completeAuthorizationCodeLogin({
        config,
        stateStore: store,
        code: 'one-time-code',
        state: pending.state,
        browserBinding: BROWSER_BINDING,
        nowSeconds: NOW,
        jwks: [jwk],
        exchangeAuthorizationCode: async () =>
          signToken(baseClaims({ nonce: undefined })),
      }),
    ).rejects.toMatchObject({ code: 'nonce' });
  });

  it('отклоняет callback при несовпадении nonce', async () => {
    const store = new OidcStateStore();
    const pending = store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
    });
    await expect(
      completeAuthorizationCodeLogin({
        config,
        stateStore: store,
        code: 'one-time-code',
        state: pending.state,
        browserBinding: BROWSER_BINDING,
        nowSeconds: NOW,
        jwks: [jwk],
        exchangeAuthorizationCode: async () =>
          signToken(baseClaims({ nonce: 'different-provider-nonce' })),
      }),
    ).rejects.toMatchObject({ code: 'nonce' });
  });

  it('отклоняет неверный state до обмена кода', async () => {
    const store = new OidcStateStore();
    store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
    });
    const exchange = vi.fn(async () => signToken(baseClaims()));

    await expect(
      completeAuthorizationCodeLogin({
        config,
        stateStore: store,
        code: 'one-time-code',
        state: 'wrong-state',
        browserBinding: BROWSER_BINDING,
        nowSeconds: NOW,
        jwks: [jwk],
        exchangeAuthorizationCode: exchange,
      }),
    ).rejects.toMatchObject({ code: 'invalid_state' });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('отклоняет state при другой привязке к браузеру и не сжигает его', async () => {
    const store = new OidcStateStore();
    const pending = store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
    });

    expect(() =>
      store.consume({
        state: pending.state,
        browserBinding: 'another-browser-binding-value',
        nowSeconds: NOW,
      }),
    ).toThrowError(OidcFlowError);

    const consumed = store.consume({
      state: pending.state,
      browserBinding: BROWSER_BINDING,
      nowSeconds: NOW,
    });
    expect(consumed.nonce).toBe(pending.nonce);
  });

  it('отклоняет повторное использование state', async () => {
    const store = new OidcStateStore();
    const pending = store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
    });
    const exchange = vi.fn(async () =>
      signToken(baseClaims({ nonce: pending.nonce })),
    );
    const login = () =>
      completeAuthorizationCodeLogin({
        config,
        stateStore: store,
        code: 'one-time-code',
        state: pending.state,
        browserBinding: BROWSER_BINDING,
        nowSeconds: NOW,
        jwks: [jwk],
        exchangeAuthorizationCode: exchange,
      });

    await expect(login()).resolves.toMatchObject({
      sub: 'oidc-subject-synthetic',
    });
    await expect(login()).rejects.toMatchObject({ code: 'state_replayed' });
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('отклоняет истёкший state', () => {
    const store = new OidcStateStore();
    const pending = store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
      ttlSeconds: 30,
    });
    expect(() =>
      store.consume({
        state: pending.state,
        browserBinding: BROWSER_BINDING,
        nowSeconds: NOW + 30,
      }),
    ).toThrowError(
      expect.objectContaining({ code: 'invalid_state' }),
    );
  });

  it('не выпускает сессию при неверном коде обмена', async () => {
    const store = new OidcStateStore();
    const pending = store.create({
      browserBinding: BROWSER_BINDING,
      redirectUri: REDIRECT_URI,
      nowSeconds: NOW,
    });
    await expect(
      completeAuthorizationCodeLogin({
        config,
        stateStore: store,
        code: 'bad-code',
        state: pending.state,
        browserBinding: BROWSER_BINDING,
        nowSeconds: NOW,
        jwks: [jwk],
        exchangeAuthorizationCode: async () => {
          throw new Error('provider rejected code');
        },
      }),
    ).rejects.toMatchObject({ code: 'exchange_failed' });
  });
});
