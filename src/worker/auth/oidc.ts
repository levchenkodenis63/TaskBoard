import { base64UrlDecode, sha256Base64Url, timingSafeEqual, utf8, utf8Decode } from './crypto';

/**
 * Telegram OIDC: discovery, JWKS, проверка id_token и обмен authorization code
 * (ARCHITECTURE.md §3). Только RS256, подпись проверяется Web Crypto.
 */

const CLOCK_SKEW_SECONDS = 60;
const METADATA_TTL_SECONDS = 300;
const JWKS_TTL_SECONDS = 300;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RsaJwk {
  readonly kty: 'RSA';
  readonly kid: string;
  readonly n: string;
  readonly e: string;
  readonly alg?: string;
  readonly use?: string;
}

export interface ProviderMetadata {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly tokenAuthMethods: readonly string[];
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

  constructor(readonly code: IdTokenErrorCode) {
    super(`id_token rejected: ${code}`);
  }
}

export class OidcProviderError extends Error {
  override readonly name = 'OidcProviderError';

  constructor(readonly stage: 'discovery' | 'jwks' | 'token') {
    super(`oidc provider failed: ${stage}`);
  }
}

export interface VerifiedIdToken {
  readonly claims: Readonly<Record<string, unknown>>;
  readonly sub: string;
  readonly nonce: string | undefined;
}

export interface VerifyIdTokenInput {
  readonly token: string;
  readonly jwks: readonly RsaJwk[];
  readonly issuer: string;
  readonly audience: string;
  readonly nowSeconds: number;
  readonly expectedNonce?: string;
}

interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

const metadataCache = new Map<string, CacheEntry<ProviderMetadata>>();
const jwksCache = new Map<string, CacheEntry<readonly RsaJwk[]>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireHttpsUrl(value: unknown): string {
  if (typeof value !== 'string') {
    throw new OidcProviderError('discovery');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OidcProviderError('discovery');
  }
  if (url.protocol !== 'https:') {
    throw new OidcProviderError('discovery');
  }
  return url.toString();
}

export function discoveryUrlFor(issuer: string): string {
  return `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
}

export async function loadProviderMetadata(
  fetchImpl: FetchLike,
  issuer: string,
  nowSeconds: number,
): Promise<ProviderMetadata> {
  const cached = metadataCache.get(issuer);
  if (cached && cached.expiresAt > nowSeconds) {
    return cached.value;
  }

  let payload: unknown;
  try {
    const response = await fetchImpl(discoveryUrlFor(issuer), {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error('discovery status');
    }
    payload = await response.json();
  } catch {
    throw new OidcProviderError('discovery');
  }
  if (!isRecord(payload) || payload['issuer'] !== issuer) {
    throw new OidcProviderError('discovery');
  }

  const rawMethods = payload['token_endpoint_auth_methods_supported'];
  const metadata: ProviderMetadata = {
    issuer,
    authorizationEndpoint: requireHttpsUrl(payload['authorization_endpoint']),
    tokenEndpoint: requireHttpsUrl(payload['token_endpoint']),
    jwksUri: requireHttpsUrl(payload['jwks_uri']),
    tokenAuthMethods: Array.isArray(rawMethods)
      ? rawMethods.filter((method): method is string => typeof method === 'string')
      : [],
  };

  metadataCache.set(issuer, {
    value: metadata,
    expiresAt: nowSeconds + METADATA_TTL_SECONDS,
  });
  return metadata;
}

export async function loadJwks(
  fetchImpl: FetchLike,
  metadata: ProviderMetadata,
  nowSeconds: number,
  options: { readonly force?: boolean } = {},
): Promise<readonly RsaJwk[]> {
  if (!options.force) {
    const cached = jwksCache.get(metadata.jwksUri);
    if (cached && cached.expiresAt > nowSeconds) {
      return cached.value;
    }
  }

  let payload: unknown;
  try {
    const response = await fetchImpl(metadata.jwksUri, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error('jwks status');
    }
    payload = await response.json();
  } catch {
    throw new OidcProviderError('jwks');
  }
  if (!isRecord(payload) || !Array.isArray(payload['keys'])) {
    throw new OidcProviderError('jwks');
  }

  const keys: RsaJwk[] = [];
  for (const candidate of payload['keys']) {
    if (!isRecord(candidate)) {
      continue;
    }
    if (
      candidate['kty'] === 'RSA' &&
      typeof candidate['kid'] === 'string' &&
      typeof candidate['n'] === 'string' &&
      typeof candidate['e'] === 'string' &&
      candidate['kid'].length > 0
    ) {
      keys.push({
        kty: 'RSA',
        kid: candidate['kid'],
        n: candidate['n'],
        e: candidate['e'],
        ...(typeof candidate['alg'] === 'string' ? { alg: candidate['alg'] } : {}),
        ...(typeof candidate['use'] === 'string' ? { use: candidate['use'] } : {}),
      });
    }
  }
  if (keys.length === 0) {
    throw new OidcProviderError('jwks');
  }

  jwksCache.set(metadata.jwksUri, {
    value: keys,
    expiresAt: nowSeconds + JWKS_TTL_SECONDS,
  });
  return keys;
}

function parseJsonObject(encoded: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(base64UrlDecode(encoded)));
  } catch {
    throw new IdTokenError('malformed');
  }
  if (!isRecord(parsed)) {
    throw new IdTokenError('malformed');
  }
  return parsed;
}

function numericDate(value: unknown): number {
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

async function verifySignature(
  jwk: RsaJwk,
  signingInput: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  } catch {
    throw new IdTokenError('bad_signature');
  }
  try {
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signingInput);
  } catch {
    throw new IdTokenError('bad_signature');
  }
}

export async function verifyIdToken(input: VerifyIdTokenInput): Promise<VerifiedIdToken> {
  const parts = input.token.split('.');
  if (parts.length !== 3) {
    throw new IdTokenError('malformed');
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new IdTokenError('malformed');
  }

  const header = parseJsonObject(encodedHeader);
  if (header['alg'] !== 'RS256') {
    throw new IdTokenError('unsupported_alg');
  }
  const kid = header['kid'];
  if (typeof kid !== 'string' || kid.length === 0) {
    throw new IdTokenError('malformed');
  }

  const jwk = input.jwks.find(
    (candidate) =>
      candidate.kid === kid &&
      (candidate.alg === undefined || candidate.alg === 'RS256') &&
      (candidate.use === undefined || candidate.use === 'sig'),
  );
  if (!jwk) {
    throw new IdTokenError('unknown_key');
  }

  const signingInput = utf8(`${encodedHeader}.${encodedPayload}`);
  let signature: Uint8Array;
  try {
    signature = base64UrlDecode(encodedSignature);
  } catch {
    throw new IdTokenError('malformed');
  }
  if (!(await verifySignature(jwk, signingInput, signature))) {
    throw new IdTokenError('bad_signature');
  }

  const claims = parseJsonObject(encodedPayload);

  if (claims['iss'] !== input.issuer) {
    throw new IdTokenError('issuer');
  }
  if (!audienceMatches(claims['aud'], input.audience)) {
    throw new IdTokenError('audience');
  }

  if (numericDate(claims['exp']) <= input.nowSeconds) {
    throw new IdTokenError('expired');
  }
  if (numericDate(claims['iat']) > input.nowSeconds + CLOCK_SKEW_SECONDS) {
    throw new IdTokenError('issued_in_future');
  }
  if (claims['nbf'] !== undefined && numericDate(claims['nbf']) > input.nowSeconds + CLOCK_SKEW_SECONDS) {
    throw new IdTokenError('not_yet_valid');
  }

  const sub = claims['sub'];
  if (typeof sub !== 'string' || sub.length === 0) {
    throw new IdTokenError('malformed');
  }

  const nonce = claims['nonce'];
  if (nonce !== undefined && typeof nonce !== 'string') {
    throw new IdTokenError('malformed');
  }
  if (input.expectedNonce !== undefined) {
    if (typeof nonce !== 'string' || !timingSafeEqual(utf8(nonce), utf8(input.expectedNonce))) {
      throw new IdTokenError('nonce');
    }
  }

  return { claims, sub, nonce };
}

export interface VerifyWithProviderInput {
  readonly fetch: FetchLike;
  readonly metadata: ProviderMetadata;
  readonly token: string;
  readonly audience: string;
  readonly nowSeconds: number;
  readonly expectedNonce: string;
}

/** Проверка id_token по JWKS провайдера с однократным обновлением ключей. */
export async function verifyIdTokenWithProvider(
  input: VerifyWithProviderInput,
): Promise<VerifiedIdToken> {
  const baseInput = {
    token: input.token,
    issuer: input.metadata.issuer,
    audience: input.audience,
    nowSeconds: input.nowSeconds,
    expectedNonce: input.expectedNonce,
  };

  const jwks = await loadJwks(input.fetch, input.metadata, input.nowSeconds);
  try {
    return await verifyIdToken({ ...baseInput, jwks });
  } catch (error) {
    if (error instanceof IdTokenError && error.code === 'unknown_key') {
      const refreshed = await loadJwks(input.fetch, input.metadata, input.nowSeconds, {
        force: true,
      });
      return verifyIdToken({ ...baseInput, jwks: refreshed });
    }
    throw error;
  }
}

export interface AuthorizationRequest {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
}

export function buildAuthorizationUrl(request: AuthorizationRequest): string {
  const url = new URL(request.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', request.clientId);
  url.searchParams.set('redirect_uri', request.redirectUri);
  url.searchParams.set('scope', 'openid profile phone');
  url.searchParams.set('state', request.state);
  url.searchParams.set('nonce', request.nonce);
  url.searchParams.set('code_challenge', request.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export interface TokenExchangeInput {
  readonly code: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly codeVerifier: string;
}

export async function exchangeAuthorizationCode(
  fetchImpl: FetchLike,
  metadata: ProviderMetadata,
  input: TokenExchangeInput,
): Promise<string> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.codeVerifier,
  });
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/x-www-form-urlencoded',
  };

  const supportsPost = metadata.tokenAuthMethods.includes('client_secret_post');
  const supportsBasic = metadata.tokenAuthMethods.includes('client_secret_basic');
  if (supportsBasic && !supportsPost) {
    headers['authorization'] = `Basic ${btoa(`${input.clientId}:${input.clientSecret}`)}`;
  } else {
    form.set('client_secret', input.clientSecret);
  }

  let payload: unknown;
  try {
    const response = await fetchImpl(metadata.tokenEndpoint, {
      method: 'POST',
      headers,
      body: form.toString(),
    });
    if (!response.ok) {
      throw new Error('token status');
    }
    payload = await response.json();
  } catch {
    throw new OidcProviderError('token');
  }
  if (!isRecord(payload) || typeof payload['id_token'] !== 'string') {
    throw new OidcProviderError('token');
  }
  return payload['id_token'];
}

/** PKCE S256: challenge = base64url(SHA-256(verifier)). */
export async function pkceChallenge(codeVerifier: string): Promise<string> {
  return sha256Base64Url(codeVerifier);
}
