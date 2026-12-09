import { createApp } from '../../src/worker/app';
import type { Env } from '../../src/worker/env';
import { resolveCookieSettings } from '../../src/worker/auth/cookies';
import { createTestDatabase, createTestEnv, type TestDatabase } from './d1';
import { FakeOidcProvider } from './oidc-provider';

/**
 * Сборка Worker с синтетическим OIDC-провайдером и тестовой D1.
 * Каждый harness получает свой issuer, поэтому кэш discovery/JWKS не влияет
 * на соседние тесты.
 */

let issuerCounter = 0;

export interface HarnessOptions {
  readonly appOrigin?: string;
  readonly now?: number;
  readonly withoutSecrets?: boolean;
}

export function readSetCookies(response: Response): string[] {
  const holder = response.headers as unknown as { getSetCookie?: () => string[] };
  const all = holder.getSetCookie?.();
  if (all && all.length > 0) {
    return all;
  }
  const raw = response.headers.get('set-cookie');
  if (!raw) {
    return [];
  }
  // Значения cookie — base64url без запятых, атрибут Expires не используется.
  return raw.split(/,\s*(?=[^;=,\s]+=)/);
}

export function cookieValue(cookies: readonly string[], name: string): string | undefined {
  for (const cookie of cookies) {
    const pair = cookie.split(';', 1)[0] ?? '';
    const separator = pair.indexOf('=');
    if (separator === -1) {
      continue;
    }
    if (pair.slice(0, separator).trim() === name) {
      return pair.slice(separator + 1).trim();
    }
  }
  return undefined;
}

export function cookieHeader(name: string, value: string): string {
  return `${name}=${value}`;
}

export class Harness {
  readonly database: TestDatabase;
  readonly env: Env;
  readonly provider: FakeOidcProvider;
  readonly app: ReturnType<typeof createApp>;
  readonly origin: string;
  now: number;
  lastState: string | undefined;
  lastCode: string | undefined;

  constructor(options: HarnessOptions = {}) {
    this.now = options.now ?? 1_800_000_000;
    this.origin = options.appOrigin ?? 'https://taskboard.example';
    issuerCounter += 1;
    const issuer = `https://oidc-${issuerCounter}.example`;

    this.database = createTestDatabase();
    this.env = createTestEnv(this.database.db, {
      appOrigin: this.origin,
      oidcIssuer: issuer,
      withoutSecrets: options.withoutSecrets,
    });
    this.provider = new FakeOidcProvider({
      issuer,
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      now: () => this.now,
    });
    this.app = createApp({
      nowSeconds: () => this.now,
      fetch: this.provider.fetch,
    });
  }

  get cookies(): ReturnType<typeof resolveCookieSettings> {
    return resolveCookieSettings(this.origin);
  }

  get botToken(): string {
    return this.env.TELEGRAM_BOT_TOKEN ?? 'test-bot-token';
  }

  async request(path: string, init?: RequestInit): Promise<Response> {
    return this.app.request(`${this.origin}${path}`, init, this.env);
  }

  async start(options: { returnPath?: string } = {}): Promise<{
    response: Response;
    authorization: URL;
    state: string;
    code: string;
    flowCookie: string | undefined;
  }> {
    const query = options.returnPath
      ? `?return=${encodeURIComponent(options.returnPath)}`
      : '';
    const response = await this.request(`/auth/telegram/start${query}`);
    const location = response.headers.get('location');
    if (!location) {
      throw new Error(`start did not redirect: ${response.status}`);
    }
    const authorization = new URL(location);
    const registered = this.provider.expectAuthorization(authorization);
    this.lastState = authorization.searchParams.get('state') ?? undefined;
    this.lastCode = registered.code;
    return {
      response,
      authorization,
      state: this.lastState ?? '',
      code: registered.code,
      flowCookie: cookieValue(readSetCookies(response), this.cookies.flowName),
    };
  }

  callback(options: {
    state?: string;
    code?: string;
    flowCookie?: string;
    extraQuery?: string;
    env?: Env;
  } = {}): Promise<Response> {
    const state = options.state ?? this.lastState ?? '';
    const code = options.code ?? this.lastCode ?? '';
    const query = new URLSearchParams({ code, state });
    const suffix = options.extraQuery ? `&${options.extraQuery}` : '';
    const flowCookie = options.flowCookie;
    return Promise.resolve(
      this.app.request(
        `${this.origin}/auth/telegram/callback?${query.toString()}${suffix}`,
        { headers: flowCookie ? { cookie: cookieHeader(this.cookies.flowName, flowCookie) } : {} },
        options.env ?? this.env,
      ),
    );
  }

  /** Полный положительный вход: start → callback → session cookie. */
  async login(options: { returnPath?: string; env?: Env } = {}): Promise<{
    started: Awaited<ReturnType<Harness['start']>>;
    response: Response;
    sessionCookie: string | undefined;
    sessionToken: string | undefined;
  }> {
    const started = await this.start({ returnPath: options.returnPath });
    const response = await this.callback({
      state: started.state,
      code: started.code,
      flowCookie: started.flowCookie,
      env: options.env,
    });
    const token = cookieValue(readSetCookies(response), this.cookies.sessionName);
    return {
      started,
      response,
      sessionCookie: token ? cookieHeader(this.cookies.sessionName, token) : undefined,
      sessionToken: token,
    };
  }

  sql<T = Record<string, unknown>>(query: string, ...params: unknown[]): T[] {
    return this.database.sqlite.prepare(query).all(...(params as never[])) as T[];
  }

  count(
    table: 'users' | 'sessions' | 'tasks' | 'projects' | 'auth_flows' | 'used_init_data',
  ): number {
    const row = this.database.sqlite
      .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
      .get() as { count: number };
    return row.count;
  }

  close(): void {
    this.database.close();
  }
}

export function createHarness(options: HarnessOptions = {}): Harness {
  return new Harness(options);
}
