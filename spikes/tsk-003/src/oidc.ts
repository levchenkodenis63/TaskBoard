import { createPublicKey, verify } from 'node:crypto';
import {
  randomToken,
  secureEqualHex,
  sha256Base64Url,
  sha256Hex,
} from './crypto.ts';

const CLOCK_SKEW_SECONDS = 60;
const STATE_TTL_SECONDS = 10 * 60;

export interface RsaJwk {
  [key: string]: unknown;
  kty: 'RSA';
  kid: string;
  n: string;
  e: string;
  alg?: string;
  use?: string;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  redirectUri: string;
  authorizationEndpoint: string;
}

export type IdTokenErrorCode =
  | 'malformed'
  | 'unsupported_alg'
  | 'unknown_key'
  | 'bad_signature'
  | 'issuer'
  | 'audience'
  | 'expired'
  | 'not_yet_valid'
  | 'issued_in_future'
  | 'nonce';

export class IdTokenError extends Error {
  override readonly name = 'IdTokenError';

  constructor(
    readonly code: IdTokenErrorCode,
    readonly claims?: Readonly<Record<string, unknown>>,
  ) {
    super(`id_token rejected: ${code}`);
  }
}

export interface VerifiedIdToken {
  readonly claims: Readonly<Record<string, unknown>>;
  readonly sub: string;
  readonly nonce: string | undefined;
}

export interface VerifyIdTokenInput {
  token: string;
  jwks: readonly RsaJwk[];
  issuer: string;
  audience: string;
  nowSeconds: number;
  expectedNonce?: string;
}

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

function parseJsonObject(encoded: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new IdTokenError('malformed');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof IdTokenError) {
      throw error;
    }
    throw new IdTokenError('malformed');
  }
}

function validateNumericDate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new IdTokenError('malformed');
  }
  return value;
}

function audienceMatches(audienceClaim: unknown, expected: string): boolean {
  if (typeof audienceClaim === 'string') {
    return audienceClaim === expected;
  }
  if (Array.isArray(audienceClaim)) {
    return audienceClaim.length === 1 && audienceClaim[0] === expected;
  }
  return false;
}

export function verifyIdToken(input: VerifyIdTokenInput): VerifiedIdToken {
  const parts = input.token.split('.');
  if (parts.length !== 3) {
    throw new IdTokenError('malformed');
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new IdTokenError('malformed');
  }

  const header = parseJsonObject(encodedHeader) as JwtHeader;
  if (header.alg !== 'RS256') {
    throw new IdTokenError('unsupported_alg');
  }
  if (typeof header.kid !== 'string' || header.kid.length === 0) {
    throw new IdTokenError('malformed');
  }

  const jwk = input.jwks.find(
    (candidate) =>
      candidate.kid === header.kid &&
      candidate.kty === 'RSA' &&
      (candidate.alg === undefined || candidate.alg === 'RS256'),
  );
  if (!jwk) {
    throw new IdTokenError('unknown_key');
  }

  let signatureIsValid = false;
  try {
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    signatureIsValid = verify(
      'RSA-SHA256',
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      publicKey,
      Buffer.from(encodedSignature, 'base64url'),
    );
  } catch {
    throw new IdTokenError('bad_signature');
  }
  if (!signatureIsValid) {
    throw new IdTokenError('bad_signature');
  }

  const claims = parseJsonObject(encodedPayload);

  if (claims.iss !== input.issuer) {
    throw new IdTokenError('issuer', claims);
  }
  if (!audienceMatches(claims.aud, input.audience)) {
    throw new IdTokenError('audience', claims);
  }

  const expiresAt = validateNumericDate(claims.exp);
  if (expiresAt <= input.nowSeconds) {
    throw new IdTokenError('expired', claims);
  }
  if (claims.nbf !== undefined) {
    const notBefore = validateNumericDate(claims.nbf);
    if (notBefore > input.nowSeconds + CLOCK_SKEW_SECONDS) {
      throw new IdTokenError('not_yet_valid', claims);
    }
  }
  const issuedAt = validateNumericDate(claims.iat);
  if (issuedAt > input.nowSeconds + CLOCK_SKEW_SECONDS) {
    throw new IdTokenError('issued_in_future', claims);
  }

  if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
    throw new IdTokenError('malformed', claims);
  }

  const nonce = typeof claims.nonce === 'string' ? claims.nonce : undefined;
  if (input.expectedNonce !== undefined && nonce !== input.expectedNonce) {
    throw new IdTokenError('nonce', claims);
  }

  return { claims, sub: claims.sub, nonce };
}

export interface PendingAuthorization {
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
  redirectUri: string;
  expiresAt: number;
}

export interface ConsumedAuthorization {
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
}

interface StateRecord {
  browserBindingHash: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  expiresAt: number;
  used: boolean;
}

export type OidcFlowErrorCode =
  | 'invalid_state'
  | 'invalid_browser_binding'
  | 'state_replayed'
  | 'exchange_failed';

export class OidcFlowError extends Error {
  override readonly name = 'OidcFlowError';

  constructor(readonly code: OidcFlowErrorCode) {
    super(`OIDC flow rejected: ${code}`);
  }
}

export interface CreateAuthorizationInput {
  browserBinding: string;
  redirectUri: string;
  nowSeconds: number;
  ttlSeconds?: number;
}

export class OidcStateStore {
  readonly #records = new Map<string, StateRecord>();

  create(input: CreateAuthorizationInput): PendingAuthorization {
    if (input.browserBinding.length < 16) {
      throw new OidcFlowError('invalid_browser_binding');
    }
    const state = randomToken(32);
    const nonce = randomToken(32);
    const codeVerifier = randomToken(32);
    const ttlSeconds = input.ttlSeconds ?? STATE_TTL_SECONDS;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new Error('state TTL must be a positive integer');
    }

    const expiresAt = input.nowSeconds + ttlSeconds;
    this.#records.set(sha256Hex(state), {
      browserBindingHash: sha256Hex(input.browserBinding),
      nonce,
      codeVerifier,
      redirectUri: input.redirectUri,
      expiresAt,
      used: false,
    });

    return {
      state,
      nonce,
      codeVerifier,
      codeChallenge: sha256Base64Url(codeVerifier),
      redirectUri: input.redirectUri,
      expiresAt,
    };
  }

  consume(input: {
    state: string;
    browserBinding: string;
    nowSeconds: number;
  }): ConsumedAuthorization {
    const record = this.#records.get(sha256Hex(input.state));
    if (!record || input.nowSeconds >= record.expiresAt) {
      throw new OidcFlowError('invalid_state');
    }
    if (!secureEqualHex(record.browserBindingHash, sha256Hex(input.browserBinding))) {
      throw new OidcFlowError('invalid_browser_binding');
    }
    if (record.used) {
      throw new OidcFlowError('state_replayed');
    }

    record.used = true;
    return {
      nonce: record.nonce,
      codeVerifier: record.codeVerifier,
      redirectUri: record.redirectUri,
    };
  }
}

export function buildAuthorizationUrl(
  config: OidcConfig,
  pending: PendingAuthorization,
): string {
  const url = new URL(config.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('scope', 'openid profile phone');
  url.searchParams.set('state', pending.state);
  url.searchParams.set('code_challenge', pending.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('nonce', pending.nonce);
  return url.toString();
}

export interface TokenExchangeRequest {
  code: string;
  redirectUri: string;
  clientId: string;
  codeVerifier: string;
}

export type ExchangeAuthorizationCode = (
  request: TokenExchangeRequest,
) => Promise<string>;

export interface CompleteLoginInput {
  config: OidcConfig;
  stateStore: OidcStateStore;
  code: string;
  state: string;
  browserBinding: string;
  nowSeconds: number;
  jwks: readonly RsaJwk[];
  exchangeAuthorizationCode: ExchangeAuthorizationCode;
}

export interface CompletedLogin {
  claims: Readonly<Record<string, unknown>>;
  sub: string;
  nonce: string | undefined;
}

export async function completeAuthorizationCodeLogin(
  input: CompleteLoginInput,
): Promise<CompletedLogin> {
  const pending = input.stateStore.consume({
    state: input.state,
    browserBinding: input.browserBinding,
    nowSeconds: input.nowSeconds,
  });

  let idToken: string;
  try {
    idToken = await input.exchangeAuthorizationCode({
      code: input.code,
      redirectUri: pending.redirectUri,
      clientId: input.config.clientId,
      codeVerifier: pending.codeVerifier,
    });
  } catch {
    throw new OidcFlowError('exchange_failed');
  }

  const verified = verifyIdToken({
    token: idToken,
    jwks: input.jwks,
    issuer: input.config.issuer,
    audience: input.config.clientId,
    nowSeconds: input.nowSeconds,
    expectedNonce: pending.nonce,
  });

  return {
    claims: verified.claims,
    sub: verified.sub,
    nonce: verified.nonce,
  };
}
