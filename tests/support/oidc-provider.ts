import { createHash, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { FetchLike } from '../../src/worker/auth/oidc';

/**
 * Синтетический OIDC-провайдер для тестов Worker: discovery, JWKS и token
 * endpoint с проверкой PKCE. Никаких реальных аккаунтов и секретов.
 * Каждый authorization redirect регистрируется отдельно, поэтому тесты могут
 * вести несколько параллельных flow.
 */

interface KeyPair {
  readonly privateKey: KeyObject;
  readonly publicJwk: Record<string, unknown>;
}

function createKeyPair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  return { privateKey, publicJwk: jwk };
}

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

export type SigningMode = 'valid' | 'foreign-key' | 'unknown-kid';
export type TokenBehavior = 'ok' | 'http-error' | 'invalid-json';

export interface FakeProviderOptions {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly now: () => number;
}

export interface RegisteredAuthorization {
  readonly code: string;
  readonly nonce: string | undefined;
  readonly challenge: string | undefined;
  readonly redirectUri: string | undefined;
}

export class FakeOidcProvider {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetch: FetchLike;

  claimsOverrides: Record<string, unknown> = {};
  includeNonce = true;
  signing: SigningMode = 'valid';
  algorithm = 'RS256';
  tokenBehavior: TokenBehavior = 'ok';
  rotateJwksKid: string | undefined;

  tokenRequests: URLSearchParams[] = [];
  readonly counts = { discovery: 0, jwks: 0, token: 0 };
  readonly authorizations: RegisteredAuthorization[] = [];

  readonly #now: () => number;
  readonly #primary = createKeyPair();
  readonly #foreign = createKeyPair();

  constructor(options: FakeProviderOptions) {
    this.issuer = options.issuer;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.#now = options.now;

    this.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname === '/.well-known/openid-configuration') {
        return this.#discovery();
      }
      if (url.pathname === '/jwks') {
        return this.#jwks();
      }
      if (url.pathname === '/token') {
        return this.#token(init);
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    };
  }

  get discoveryUrl(): string {
    return `${this.issuer}/.well-known/openid-configuration`;
  }

  /** Регистрирует параметры authorization redirect и выдаёт код для callback. */
  expectAuthorization(url: URL): RegisteredAuthorization {
    const authorization: RegisteredAuthorization = {
      code: `code-${this.authorizations.length + 1}-${this.#now()}`,
      nonce: url.searchParams.get('nonce') ?? undefined,
      challenge: url.searchParams.get('code_challenge') ?? undefined,
      redirectUri: url.searchParams.get('redirect_uri') ?? undefined,
    };
    this.authorizations.push(authorization);
    return authorization;
  }

  buildClaims(nonce: string | undefined): Record<string, unknown> {
    const now = this.#now();
    return {
      iss: this.issuer,
      aud: this.clientId,
      sub: 'sub-100500',
      id: 100500,
      phone_number: '+10000000000',
      phone_number_verified: true,
      exp: now + 300,
      iat: now,
      ...(this.includeNonce && nonce ? { nonce } : {}),
      ...this.claimsOverrides,
    };
  }

  idToken(nonce: string | undefined): string {
    const header: Record<string, unknown> = {
      alg: this.algorithm,
      typ: 'JWT',
      kid: this.signing === 'unknown-kid' ? 'missing-kid' : 'test-kid',
    };
    const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(
      JSON.stringify(this.buildClaims(nonce)),
    )}`;
    const key = this.signing === 'foreign-key' ? this.#foreign.privateKey : this.#primary.privateKey;
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    return `${signingInput}.${signer.sign(key).toString('base64url')}`;
  }

  #discovery(): Response {
    this.counts.discovery += 1;
    return Response.json({
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      jwks_uri: `${this.issuer}/jwks`,
      token_endpoint_auth_methods_supported: ['client_secret_post'],
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
    });
  }

  #jwks(): Response {
    this.counts.jwks += 1;
    const jwk = {
      ...this.#primary.publicJwk,
      kid: this.rotateJwksKid ?? 'test-kid',
      alg: 'RS256',
      use: 'sig',
    };
    return Response.json({ keys: [jwk] });
  }

  async #token(init: RequestInit | undefined): Promise<Response> {
    this.counts.token += 1;
    const body = typeof init?.body === 'string' ? init.body : '';
    const params = new URLSearchParams(body);
    this.tokenRequests.push(params);

    if (this.tokenBehavior === 'http-error') {
      return Response.json({ error: 'server_error' }, { status: 500 });
    }
    if (this.tokenBehavior === 'invalid-json') {
      return new Response('not-json', { status: 200 });
    }

    const authorization = this.authorizations.find(
      (candidate) => candidate.code === params.get('code'),
    );
    if (!authorization) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }

    const verifier = params.get('code_verifier') ?? '';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const valid =
      params.get('grant_type') === 'authorization_code' &&
      params.get('client_id') === this.clientId &&
      params.get('client_secret') === this.clientSecret &&
      params.get('redirect_uri') === authorization.redirectUri &&
      challenge === authorization.challenge;

    if (!valid) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    return Response.json({ id_token: this.idToken(authorization.nonce), token_type: 'Bearer' });
  }
}
