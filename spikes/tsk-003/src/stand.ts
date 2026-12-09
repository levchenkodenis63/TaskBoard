import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomToken, secureEqualText, sha256Hex } from './crypto.ts';
import {
  decideIdentityLink,
  extractVerifiedOidcIdentity,
  type ExistingIdentityLink,
} from './identity.ts';
import {
  IdTokenError,
  OidcFlowError,
  OidcStateStore,
  buildAuthorizationUrl,
  completeAuthorizationCodeLogin,
  type OidcConfig,
  type RsaJwk,
  type TokenExchangeRequest,
} from './oidc.ts';
import {
  SessionStore,
} from './session.ts';
import {
  InitDataError,
  InitDataExchangeStore,
} from './telegram.ts';

const OIDC_BINDING_COOKIE = '__Host-tb_oidc_binding';
const OIDC_REPORT_COOKIE = '__Host-tb_oidc_report';
const BINDING_TTL_SECONDS = 10 * 60;
const REPORT_TTL_SECONDS = 5 * 60;
const BODY_LIMIT_BYTES = 64 * 1024;
const METADATA_TTL_SECONDS = 10 * 60;
const JWKS_TTL_SECONDS = 10 * 60;
const ALLOWED_RETURN_TARGETS = new Set(['/', '/miniapp']);
const DEFAULT_RETURN_TARGET = '/';

export interface StandConfig {
  publicOrigin: string;
  clientId: string;
  clientSecret: string;
  botToken: string;
  webhookSecret: string;
  discoveryUrl: string;
}

export interface StandOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface ProviderMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  tokenAuthMethods: readonly string[];
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface JsonWebKeySet {
  keys?: unknown;
}

interface FieldObservation {
  present: boolean;
  type: string;
}

interface ClaimsObservation {
  id: FieldObservation;
  sub: FieldObservation;
  phoneNumber: FieldObservation;
  phoneNumberVerified: FieldObservation & { verified: boolean };
  nonce: FieldObservation & { checked: boolean; verified: boolean };
  sessionIssued: boolean;
  identityReason?: string;
}

interface ReportEntry {
  observation: ClaimsObservation;
  returnTo: string;
  expiresAt: number;
}

interface ReturnTargetEntry {
  returnTo: string;
  expiresAt: number;
}

interface AccountObservation {
  oidcId?: string;
  botApiId?: string;
  miniAppId?: string;
}

class HttpError extends Error {
  override readonly name = 'HttpError';
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(502, 'provider_invalid_metadata');
  }
  return value;
}

function requireHttpsUrl(value: unknown): string {
  const raw = requireString(value);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(502, 'provider_invalid_metadata');
  }
  if (parsed.protocol !== 'https:') {
    throw new HttpError(502, 'provider_invalid_metadata');
  }
  return raw;
}

function normalizePublicOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('PUBLIC_ORIGIN must be a valid absolute URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('PUBLIC_ORIGIN must use https');
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('PUBLIC_ORIGIN must not include a path, query or fragment');
  }
  return parsed.origin;
}

export function validateStandConfig(config: StandConfig): StandConfig {
  for (const [name, value] of Object.entries(config)) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`${name} must be non-empty`);
    }
  }
  return {
    ...config,
    publicOrigin: normalizePublicOrigin(config.publicOrigin),
    discoveryUrl: requireHttpsUrl(config.discoveryUrl),
  };
}

function cookieHeader(
  name: string,
  value: string,
  maxAgeSeconds: number,
): string {
  return [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}

function readCookie(cookieHeaderValue: string | undefined, name: string): string | undefined {
  if (!cookieHeaderValue) {
    return undefined;
  }
  for (const part of cookieHeaderValue.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) {
      continue;
    }
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return undefined;
}

function isBindingToken(value: string | undefined): value is string {
  return value !== undefined && /^[A-Za-z0-9_-]{43}$/.test(value);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > BODY_LIMIT_BYTES) {
      throw new HttpError(413, 'body_too_large');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonBody(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new HttpError(400, 'invalid_json');
    }
    return parsed;
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(400, 'invalid_json');
  }
}

function safeId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return undefined;
}

function describeField(value: unknown): FieldObservation {
  if (value === undefined) {
    return { present: false, type: 'absent' };
  }
  if (value === null) {
    return { present: true, type: 'null' };
  }
  if (Array.isArray(value)) {
    return { present: true, type: 'array' };
  }
  return { present: true, type: typeof value };
}

function observeClaims(
  claims: Readonly<Record<string, unknown>>,
  sessionIssued: boolean,
  identityReason: string | undefined,
  nonceCheck: 'matched' | 'mismatched' | 'not_checked',
): ClaimsObservation {
  return {
    id: describeField(claims['id']),
    sub: describeField(claims['sub']),
    phoneNumber: describeField(claims['phone_number']),
    phoneNumberVerified: {
      ...describeField(claims['phone_number_verified']),
      verified: claims['phone_number_verified'] === true,
    },
    nonce: {
      ...describeField(claims['nonce']),
      checked: nonceCheck !== 'not_checked',
      verified: nonceCheck === 'matched',
    },
    sessionIssued,
    ...(identityReason === undefined ? {} : { identityReason }),
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderPage(options: {
  title: string;
  content: string;
  script?: string;
}): string {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(options.title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f4f7fb;
      --surface: #ffffff;
      --text: #111827;
      --muted: #4b5563;
      --border: #cbd5e1;
      --link: #0b57d0;
      --button-bg: #0b57d0;
      --button-text: #ffffff;
      --success: #166534;
      --error: #b42318;
      --code-bg: #eef2f7;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1220;
        --surface: #111a2b;
        --text: #f3f6fc;
        --muted: #c0cadb;
        --border: #3b4a63;
        --link: #8ab4ff;
        --button-bg: #8ab4ff;
        --button-text: #08101f;
        --success: #7ee2a8;
        --error: #ffb4ab;
        --code-bg: #0a1322;
      }
    }
    * { box-sizing: border-box; }
    html { -webkit-text-size-adjust: 100%; }
    body {
      margin: 0;
      padding: max(16px, env(safe-area-inset-top)) 16px max(24px, env(safe-area-inset-bottom));
      background: var(--bg);
      color: var(--text);
      font: 17px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main { max-width: 44rem; margin: 0 auto; }
    h1 { margin: 0 0 1rem; font-size: 1.6rem; line-height: 1.2; }
    p { margin: 0.75rem 0; }
    a {
      color: var(--link);
      font-weight: 600;
      text-decoration: underline;
      text-underline-offset: 0.15em;
      overflow-wrap: anywhere;
    }
    button {
      width: 100%;
      min-height: 52px;
      padding: 14px 18px;
      border: 2px solid var(--button-bg);
      border-radius: 14px;
      background: var(--button-bg);
      color: var(--button-text);
      font: inherit;
      font-weight: 700;
      cursor: pointer;
    }
    button:active { transform: scale(0.99); }
    button:focus-visible, a:focus-visible { outline: 3px solid var(--link); outline-offset: 3px; }
    .card {
      margin: 1rem 0;
      padding: 1rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
    }
    .status { font-size: 1.05rem; font-weight: 700; }
    .status[data-state="ok"] { color: var(--success); }
    .status[data-state="error"] { color: var(--error); }
    .small { color: var(--muted); font-size: 1rem; }
    ul { padding-left: 1.25rem; }
    li { margin: 0.5rem 0; }
    pre {
      max-width: 100%;
      margin: 1rem 0 0;
      padding: 1rem;
      overflow-wrap: anywhere;
      word-break: break-word;
      white-space: pre-wrap;
      background: var(--code-bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 12px;
      font: 15px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
    }
  </style>
</head>
<body>
  <main>${options.content}</main>
  ${options.script === undefined ? '' : `<script>${options.script}</script>`}
</body>
</html>`;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

function sendRedirect(
  res: ServerResponse,
  location: string,
  cookies: readonly string[] = [],
): void {
  res.statusCode = 302;
  res.setHeader('location', location);
  res.setHeader('cache-control', 'no-store');
  if (cookies.length > 0) {
    res.setHeader('set-cookie', cookies);
  }
  res.end();
}

class StandApp {
  readonly #config: StandConfig;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #stateStore = new OidcStateStore();
  readonly #sessions = new SessionStore();
  readonly #initDataExchanges = new InitDataExchangeStore();
  readonly #linksBySub = new Map<string, ExistingIdentityLink>();
  readonly #linksByTelegramId = new Map<string, ExistingIdentityLink>();
  readonly #accountObservations = new Map<string, AccountObservation>();
  readonly #oidcReports = new Map<string, ReportEntry>();
  readonly #returnTargets = new Map<string, ReturnTargetEntry>();
  #metadata: CacheEntry<ProviderMetadata> | undefined;
  #jwks: CacheEntry<readonly RsaJwk[]> | undefined;

  constructor(config: StandConfig, options: StandOptions = {}) {
    this.#config = validateStandConfig(config);
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  get handler(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      void this.#handle(req, res);
    };
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');

    try {
      const url = new URL(req.url ?? '/', this.#config.publicOrigin);
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'GET' && url.pathname === '/') {
        this.#sendHome(res);
        return;
      }
      if (method === 'GET' && url.pathname === '/auth/start') {
        await this.#startOidc(req, res, url);
        return;
      }
      if (method === 'GET' && url.pathname === '/auth/callback') {
        await this.#finishOidc(req, res, url);
        return;
      }
      if (
        method === 'GET' &&
        (url.pathname === '/auth/result' || url.pathname === '/auth/complete')
      ) {
        this.#sendOidcResult(req, res);
        return;
      }
      if (method === 'GET' && url.pathname === '/me') {
        this.#sendMe(req, res);
        return;
      }
      if (method === 'GET' && url.pathname === '/miniapp') {
        this.#sendMiniApp(res);
        return;
      }
      if (method === 'POST' && url.pathname === '/telegram/webhook') {
        await this.#handleTelegramWebhook(req, res);
        return;
      }
      if (method === 'POST' && url.pathname === '/api/miniapp/session') {
        await this.#handleMiniAppSession(req, res);
        return;
      }
      if (method === 'GET' && url.pathname === '/api/identity/compare') {
        this.#sendIdentityComparison(req, res);
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      this.#sendError(res, error);
    }
  }

  #sendError(res: ServerResponse, error: unknown): void {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof HttpError) {
      sendJson(res, error.status, { error: error.code });
      return;
    }
    if (error instanceof OidcFlowError) {
      const status = error.code === 'exchange_failed' ? 502 : 400;
      sendJson(res, status, { error: error.code });
      return;
    }
    if (error instanceof IdTokenError) {
      sendJson(res, 401, { error: `id_token_${error.code}` });
      return;
    }
    if (error instanceof InitDataError) {
      const status = error.code === 'replayed_init_data' ? 409 : 401;
      sendJson(res, status, { error: error.code });
      return;
    }
    sendJson(res, 500, { error: 'internal_error' });
  }

  #sendHome(res: ServerResponse): void {
    res.statusCode = 200;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(
      renderPage({
        title: 'TSK-003 auth stand',
        content: `<h1>TSK-003 auth stand</h1>
  <div class="card">
    <p>Синтетический/тестовый стенд. Не production.</p>
    <p class="small">Для живого прогона используйте тестового бота и HTTPS-origin.</p>
  </div>
  <div class="card">
    <ul>
      <li><a href="/auth/start">Начать Telegram OIDC</a></li>
      <li><a href="/auth/start?returnTo=%2Fminiapp">Войти и вернуться в Mini App</a></li>
      <li><a href="/miniapp">Открыть тестовую Mini App</a></li>
      <li><a href="/me">Проверить cookie-сессию</a></li>
      <li><a href="/api/identity/compare">Сравнить три ID без вывода значений</a></li>
    </ul>
  </div>`,
      }),
    );
  }

  #sendMe(req: IncomingMessage, res: ServerResponse): void {
    const session = this.#sessions.authenticate(req.headers.cookie, this.#now());
    if (!session) {
      sendJson(res, 401, { authenticated: false });
      return;
    }
    sendJson(res, 200, { authenticated: true });
  }

  #sendOidcResult(req: IncomingMessage, res: ServerResponse): void {
    const reportId = readCookie(req.headers.cookie, OIDC_REPORT_COOKIE);
    const report = reportId ? this.#oidcReports.get(reportId) : undefined;
    if (!report || this.#now() >= report.expiresAt) {
      if (reportId) {
        this.#oidcReports.delete(reportId);
      }
      throw new HttpError(404, 'oidc_report_not_found');
    }

    const returnHref = report.returnTo === '/miniapp' ? '/miniapp' : '/';
    const returnLabel =
      report.returnTo === '/miniapp' ? 'Вернуться в Mini App' : 'На главную';
    const retryUrl = `/auth/start?returnTo=${encodeURIComponent(report.returnTo)}`;
    const reportJson = escapeHtml(JSON.stringify(report.observation, null, 2));
    const sessionState = report.observation.sessionIssued ? 'ok' : 'error';
    const sessionText = report.observation.sessionIssued
      ? 'Сессия выдана'
      : 'Сессия не выдана';
    const reasonText =
      report.observation.identityReason === undefined
        ? ''
        : `<p class="small">Причина отказа: ${escapeHtml(report.observation.identityReason)}</p>`;
    res.statusCode = 200;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(
      renderPage({
        title: 'TSK-003 OIDC result',
        content: `<h1>Результат проверки OIDC claims</h1>
  <div class="card">
    <p class="status" data-state="${sessionState}">${sessionText}</p>
    ${reasonText}
    <p class="small">Показаны только наличие, тип и безопасные булевы результаты. Значения токена, телефона, sub и ID не выводятся.</p>
  </div>
  <pre>${reportJson}</pre>
  <div class="card">
    <p><a href="/me">Проверить cookie-сессию (/me)</a></p>
    <p><a href="${escapeHtml(returnHref)}">${escapeHtml(returnLabel)}</a></p>
    <p><a href="${escapeHtml(retryUrl)}">Повторить вход</a></p>
  </div>`,
      }),
    );
  }

  #sendMiniApp(res: ServerResponse): void {
    res.statusCode = 200;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(
      renderPage({
        title: 'TaskBoard TSK-003 Mini App',
        content: `<h1>TaskBoard TSK-003 Mini App</h1>
  <div class="card">
    <p>Откройте эту страницу как тестовую Mini App в Telegram.</p>
    <p class="status" id="session" data-state="checking">Текущая сессия: проверяется…</p>
  </div>
  <button id="login" type="button">Проверить initData и получить сессию</button>
  <pre id="out" aria-live="polite"></pre>
  <script async src="https://telegram.org/js/telegram-web-app.js"></script>`,
        script: `function currentWebApp() {
      return window.Telegram && window.Telegram.WebApp;
    }
    function initWebApp() {
      const app = currentWebApp();
      if (app) { app.ready(); app.expand(); }
    }
    async function waitForWebApp() {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const app = currentWebApp();
        if (app) { initWebApp(); return app; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return undefined;
    }
    const out = document.getElementById('out');
    const session = document.getElementById('session');

    function setSession(text, state) {
      session.textContent = 'Текущая сессия: ' + text;
      session.dataset.state = state;
    }

    async function checkSession() {
      try {
        const response = await fetch('/me', { cache: 'no-store' });
        setSession(response.ok ? 'активна' : 'нет', response.ok ? 'ok' : 'error');
        return response.ok;
      } catch {
        setSession('ошибка проверки', 'error');
        return false;
      }
    }

    async function exchangeInitData() {
      try {
        const webApp = await waitForWebApp();
        const response = await fetch('/api/miniapp/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ initData: webApp ? webApp.initData : '' }),
        });
        const result = await response.json();
        if (response.status === 403 && result.loginUrl) {
          out.textContent = 'Нужен первый вход через Telegram OIDC. Перехожу…';
          setSession('требуется вход', 'error');
          window.location.assign(result.loginUrl);
          return;
        }
        if (!response.ok || !result.authenticated) {
          out.textContent = 'Отказ: ' + result.error;
          await checkSession();
          return;
        }
        out.textContent = 'Сессия установлена. Обмен initData выполнен один раз.';
        await checkSession();
      } catch {
        out.textContent = 'Ошибка запроса';
        setSession('ошибка проверки', 'error');
      }
    }

    document.getElementById('login').addEventListener('click', exchangeInitData);
    window.addEventListener('load', initWebApp);
    initWebApp();
    checkSession();`,
      }),
    );
  }

  async #startOidc(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const returnTo = this.#readReturnTarget(url);
    const metadata = await this.#getMetadata();
    const existingBinding = readCookie(req.headers.cookie, OIDC_BINDING_COOKIE);
    const browserBinding = isBindingToken(existingBinding)
      ? existingBinding
      : randomToken(32);
    const pending = this.#stateStore.create({
      browserBinding,
      redirectUri: `${this.#config.publicOrigin}/auth/callback`,
      nowSeconds: this.#now(),
    });
    this.#rememberReturnTarget(pending.state, returnTo, pending.expiresAt);
    const location = buildAuthorizationUrl(this.#oidcConfig(metadata), pending);
    const cookies = isBindingToken(existingBinding)
      ? []
      : [cookieHeader(OIDC_BINDING_COOKIE, browserBinding, BINDING_TTL_SECONDS)];
    sendRedirect(res, location, cookies);
  }

  #readReturnTarget(url: URL): string {
    const raw = url.searchParams.get('returnTo');
    if (raw === null) {
      return DEFAULT_RETURN_TARGET;
    }
    if (!ALLOWED_RETURN_TARGETS.has(raw)) {
      throw new HttpError(400, 'invalid_return_to');
    }
    return raw;
  }

  #rememberReturnTarget(state: string, returnTo: string, expiresAt: number): void {
    for (const [key, entry] of this.#returnTargets) {
      if (this.#now() >= entry.expiresAt) {
        this.#returnTargets.delete(key);
      }
    }
    this.#returnTargets.set(sha256Hex(state), { returnTo, expiresAt });
  }

  #takeReturnTarget(state: string): string | undefined {
    const key = sha256Hex(state);
    const entry = this.#returnTargets.get(key);
    if (!entry || this.#now() >= entry.expiresAt) {
      this.#returnTargets.delete(key);
      return undefined;
    }
    this.#returnTargets.delete(key);
    return entry.returnTo;
  }

  async #finishOidc(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const browserBinding = readCookie(req.headers.cookie, OIDC_BINDING_COOKIE);
    if (!isBindingToken(browserBinding)) {
      throw new HttpError(400, 'missing_browser_binding');
    }
    if (url.searchParams.has('error')) {
      throw new HttpError(400, 'oidc_denied');
    }
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code || !state) {
      throw new HttpError(400, 'invalid_callback');
    }
    const returnTo = this.#takeReturnTarget(state) ?? DEFAULT_RETURN_TARGET;

    const metadata = await this.#getMetadata();
    const jwks = await this.#getJwks(metadata);
    let result: Awaited<ReturnType<typeof completeAuthorizationCodeLogin>>;
    try {
      result = await completeAuthorizationCodeLogin({
        config: this.#oidcConfig(metadata),
        stateStore: this.#stateStore,
        code,
        state,
        browserBinding,
        nowSeconds: this.#now(),
        jwks,
        exchangeAuthorizationCode: (request) => this.#exchangeCode(request, metadata),
      });
    } catch (error) {
      if (error instanceof IdTokenError && error.claims) {
        this.#finishOidcAttempt(
          res,
          error.claims,
          false,
          returnTo,
          `id_token_${error.code}`,
          [],
          error.code === 'nonce' ? 'mismatched' : 'not_checked',
        );
        return;
      }
      throw error;
    }

    const identityDecision = extractVerifiedOidcIdentity(result.claims);
    if (!identityDecision.ok) {
      this.#finishOidcAttempt(
        res,
        result.claims,
        false,
        returnTo,
        identityDecision.reason,
      );
      return;
    }
    const { identity } = identityDecision;
    const linkDecision = decideIdentityLink({
      identity,
      existingBySub: this.#linksBySub.get(identity.oidcSub),
      existingByTelegramId: this.#linksByTelegramId.get(identity.telegramId),
    });
    if (!linkDecision.ok) {
      this.#finishOidcAttempt(
        res,
        result.claims,
        false,
        returnTo,
        linkDecision.reason,
      );
      return;
    }
    if (linkDecision.action === 'create_new') {
      this.#linksBySub.set(identity.oidcSub, linkDecision.link);
      this.#linksByTelegramId.set(identity.telegramId, linkDecision.link);
    }

    this.#observeAccount(identity.telegramId).oidcId = identity.telegramId;
    const session = this.#sessions.issue(identity.telegramId, this.#now());
    this.#finishOidcAttempt(res, result.claims, true, returnTo, undefined, [
      session.setCookie,
    ]);
  }

  #finishOidcAttempt(
    res: ServerResponse,
    claims: Readonly<Record<string, unknown>>,
    sessionIssued: boolean,
    returnTo: string,
    identityReason?: string,
    sessionCookies: readonly string[] = [],
    nonceCheck: 'matched' | 'mismatched' | 'not_checked' = 'matched',
  ): void {
    const reportId = randomToken(32);
    this.#oidcReports.set(reportId, {
      observation: observeClaims(claims, sessionIssued, identityReason, nonceCheck),
      returnTo,
      expiresAt: this.#now() + REPORT_TTL_SECONDS,
    });
    for (const [key, entry] of this.#oidcReports) {
      if (this.#now() >= entry.expiresAt) {
        this.#oidcReports.delete(key);
      }
    }
    sendRedirect(res, '/auth/result', [
      ...sessionCookies,
      cookieHeader(OIDC_REPORT_COOKIE, reportId, REPORT_TTL_SECONDS),
      cookieHeader(OIDC_BINDING_COOKIE, '', 0),
    ]);
  }

  #observeAccount(telegramId: string): AccountObservation {
    let observation = this.#accountObservations.get(telegramId);
    if (!observation) {
      observation = {};
      this.#accountObservations.set(telegramId, observation);
    }
    return observation;
  }

  async #handleTelegramWebhook(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const providedSecret = req.headers['x-telegram-bot-api-secret-token'];
    if (
      typeof providedSecret !== 'string' ||
      !secureEqualText(providedSecret, this.#config.webhookSecret)
    ) {
      throw new HttpError(401, 'invalid_webhook_secret');
    }

    const update = parseJsonBody(await readBody(req));
    const message = update['message'];
    if (!isRecord(message)) {
      sendJson(res, 200, { ok: true });
      return;
    }
    const chat = message['chat'];
    const from = message['from'];
    if (!isRecord(chat) || chat['type'] !== 'private' || !isRecord(from)) {
      throw new HttpError(400, 'private_chat_required');
    }

    const fromId = safeId(from['id']);
    if (!fromId) {
      throw new HttpError(400, 'invalid_from_id');
    }
    this.#observeAccount(fromId).botApiId = fromId;
    sendJson(res, 200, { ok: true });
  }

  async #handleMiniAppSession(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      throw new HttpError(415, 'json_required');
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== this.#config.publicOrigin) {
      throw new HttpError(403, 'origin_rejected');
    }

    const body = parseJsonBody(await readBody(req));
    const rawInitData = body['initData'];
    if (typeof rawInitData !== 'string' || rawInitData.length === 0) {
      throw new HttpError(400, 'init_data_required');
    }

    const validated = this.#initDataExchanges.exchange(
      rawInitData,
      this.#config.botToken,
      this.#now(),
    );
    if (!this.#linksByTelegramId.has(validated.userId)) {
      sendJson(res, 403, {
        error: 'telegram_account_not_linked',
        loginUrl: '/auth/start?returnTo=%2Fminiapp',
      });
      return;
    }

    this.#observeAccount(validated.userId).miniAppId = validated.userId;
    const session = this.#sessions.issue(validated.userId, this.#now());
    res.setHeader('set-cookie', session.setCookie);
    sendJson(res, 200, { authenticated: true });
  }

  #sendIdentityComparison(req: IncomingMessage, res: ServerResponse): void {
    const session = this.#sessions.authenticate(req.headers.cookie, this.#now());
    if (!session) {
      throw new HttpError(401, 'authentication_required');
    }

    const observation = this.#accountObservations.get(session.userId) ?? {};
    const oidc = observation.oidcId;
    const botApi = observation.botApiId;
    const miniApp = observation.miniAppId;
    const equal = (left: string | undefined, right: string | undefined): boolean =>
      left !== undefined && right !== undefined && left === right;

    sendJson(res, 200, {
      oidcPresent: oidc !== undefined,
      botApiPresent: botApi !== undefined,
      miniAppPresent: miniApp !== undefined,
      oidcEqualsBotApi: equal(oidc, botApi),
      oidcEqualsMiniApp: equal(oidc, miniApp),
      botApiEqualsMiniApp: equal(botApi, miniApp),
      allMatch: equal(oidc, botApi) && equal(oidc, miniApp),
    });
  }

  #oidcConfig(metadata: ProviderMetadata): OidcConfig {
    return {
      issuer: metadata.issuer,
      clientId: this.#config.clientId,
      redirectUri: `${this.#config.publicOrigin}/auth/callback`,
      authorizationEndpoint: metadata.authorizationEndpoint,
    };
  }

  async #getMetadata(): Promise<ProviderMetadata> {
    if (this.#metadata && this.#metadata.expiresAt > this.#now()) {
      return this.#metadata.value;
    }

    let payload: unknown;
    try {
      const response = await this.#fetch(this.#config.discoveryUrl, {
        headers: { accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error('discovery status');
      }
      payload = await response.json();
    } catch {
      throw new HttpError(502, 'provider_discovery_failed');
    }
    if (!isRecord(payload)) {
      throw new HttpError(502, 'provider_invalid_metadata');
    }

    const rawMethods = payload['token_endpoint_auth_methods_supported'];
    const tokenAuthMethods = Array.isArray(rawMethods)
      ? rawMethods.filter((value): value is string => typeof value === 'string')
      : [];
    const metadata: ProviderMetadata = {
      issuer: requireHttpsUrl(payload['issuer']),
      authorizationEndpoint: requireHttpsUrl(payload['authorization_endpoint']),
      tokenEndpoint: requireHttpsUrl(payload['token_endpoint']),
      jwksUri: requireHttpsUrl(payload['jwks_uri']),
      tokenAuthMethods,
    };
    this.#metadata = {
      value: metadata,
      expiresAt: this.#now() + METADATA_TTL_SECONDS,
    };
    return metadata;
  }

  async #getJwks(metadata: ProviderMetadata): Promise<readonly RsaJwk[]> {
    if (this.#jwks && this.#jwks.expiresAt > this.#now()) {
      return this.#jwks.value;
    }

    let payload: unknown;
    try {
      const response = await this.#fetch(metadata.jwksUri, {
        headers: { accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error('jwks status');
      }
      payload = await response.json();
    } catch {
      throw new HttpError(502, 'provider_jwks_failed');
    }
    if (!isRecord(payload)) {
      throw new HttpError(502, 'provider_invalid_jwks');
    }

    const rawKeys = (payload as JsonWebKeySet).keys;
    if (!Array.isArray(rawKeys)) {
      throw new HttpError(502, 'provider_invalid_jwks');
    }
    const keys: RsaJwk[] = [];
    for (const candidate of rawKeys) {
      if (!isRecord(candidate)) {
        continue;
      }
      if (
        candidate['kty'] === 'RSA' &&
        typeof candidate['kid'] === 'string' &&
        typeof candidate['n'] === 'string' &&
        typeof candidate['e'] === 'string'
      ) {
        keys.push({
          kty: 'RSA',
          kid: candidate['kid'],
          n: candidate['n'],
          e: candidate['e'],
          alg: typeof candidate['alg'] === 'string' ? candidate['alg'] : undefined,
          use: typeof candidate['use'] === 'string' ? candidate['use'] : undefined,
        });
      }
    }
    if (keys.length === 0) {
      throw new HttpError(502, 'provider_invalid_jwks');
    }

    this.#jwks = {
      value: keys,
      expiresAt: this.#now() + JWKS_TTL_SECONDS,
    };
    return keys;
  }

  async #exchangeCode(
    request: TokenExchangeRequest,
    metadata: ProviderMetadata,
  ): Promise<string> {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: request.code,
      redirect_uri: request.redirectUri,
      client_id: this.#config.clientId,
      code_verifier: request.codeVerifier,
    });
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    };

    if (
      !metadata.tokenAuthMethods.includes('client_secret_post') &&
      metadata.tokenAuthMethods.includes('client_secret_basic')
    ) {
      headers['authorization'] = `Basic ${Buffer.from(
        `${this.#config.clientId}:${this.#config.clientSecret}`,
      ).toString('base64')}`;
    } else {
      form.set('client_secret', this.#config.clientSecret);
    }

    let payload: unknown;
    try {
      const response = await this.#fetch(metadata.tokenEndpoint, {
        method: 'POST',
        headers,
        body: form.toString(),
      });
      if (!response.ok) {
        throw new Error('token endpoint status');
      }
      payload = await response.json();
    } catch {
      throw new Error('token endpoint failed');
    }
    if (!isRecord(payload) || typeof payload['id_token'] !== 'string') {
      throw new Error('token endpoint invalid response');
    }
    return payload['id_token'];
  }
}

export function createStandApp(
  config: StandConfig,
  options: StandOptions = {},
): { handler: (req: IncomingMessage, res: ServerResponse) => void } {
  return new StandApp(config, options);
}

export function loadStandConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): StandConfig {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) {
      throw new Error(`missing required environment variable: ${name}`);
    }
    return value;
  };

  return validateStandConfig({
    publicOrigin: required('PUBLIC_ORIGIN'),
    clientId: required('TELEGRAM_OIDC_CLIENT_ID'),
    clientSecret: required('TELEGRAM_OIDC_CLIENT_SECRET'),
    botToken: required('TELEGRAM_BOT_TOKEN'),
    webhookSecret: required('TELEGRAM_WEBHOOK_SECRET'),
    discoveryUrl:
      env['OIDC_DISCOVERY_URL'] ??
      'https://oauth.telegram.org/.well-known/openid-configuration',
  });
}
