#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStandServer } from '../src/server.ts';
import { sha256Base64Url } from '../src/crypto.ts';

const NOW = 1_800_000_000;
const USER_ID = 424242;
const ISSUER = 'https://provider.test';
const CLIENT_ID = 'synthetic-client';
const CLIENT_SECRET = 'synthetic-client-secret';
const BOT_TOKEN = 'synthetic-bot-token';
const WEBHOOK_SECRET = 'synthetic-webhook-secret';
const PHONE = '+10000000000';
const CHROME =
  process.env['CHROME_BIN'] ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CDP_PORT = Number(process.env['CDP_PORT'] ?? 9223);

const config = {
  publicOrigin: 'https://stand.test',
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  botToken: BOT_TOKEN,
  webhookSecret: WEBHOOK_SECRET,
  discoveryUrl: `${ISSUER}/.well-known/openid-configuration`,
};

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' });
const jwk = { ...publicJwk, kid: 'visual-key', alg: 'RS256', use: 'sig' };

let expectedChallenge = '';
let expectedNonce = '';

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function signIdToken() {
  const header = { alg: 'RS256', typ: 'JWT', kid: 'visual-key' };
  const claims = {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: 'visual-oidc-subject',
    id: USER_ID,
    exp: NOW + 300,
    iat: NOW,
    nonce: expectedNonce,
    phone_number: PHONE,
    phone_number_verified: true,
  };
  const unsigned = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  const signature = sign('RSA-SHA256', Buffer.from(unsigned), privateKey);
  return `${unsigned}.${signature.toString('base64url')}`;
}

const fetchImpl = async (input, init) => {
  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  if (rawUrl === config.discoveryUrl) {
    return jsonResponse({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      token_endpoint_auth_methods_supported: ['client_secret_post'],
    });
  }
  if (rawUrl === `${ISSUER}/jwks`) {
    return jsonResponse({ keys: [jwk] });
  }
  if (rawUrl === `${ISSUER}/token`) {
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
    if (
      form.get('code') !== 'visual-code' ||
      form.get('client_id') !== CLIENT_ID ||
      form.get('client_secret') !== CLIENT_SECRET ||
      sha256Base64Url(form.get('code_verifier') ?? '') !== expectedChallenge
    ) {
      return jsonResponse({ error: 'invalid_grant' }, 400);
    }
    return jsonResponse({ id_token: signIdToken() });
  }
  return jsonResponse({ error: 'not_found' }, 404);
};

function cookiePair(response, name) {
  for (const value of response.headers.getSetCookie()) {
    const pair = value.split(';')[0];
    if (pair?.startsWith(`${name}=`)) {
      return pair;
    }
  }
  return undefined;
}

async function startStand() {
  const server = createStandServer(config, {
    fetchImpl,
    now: () => NOW,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('stand did not bind');
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function createReportCookie(baseUrl) {
  const start = await fetch(`${baseUrl}/auth/start`, { redirect: 'manual' });
  const location = start.headers.get('location');
  const authorizationUrl = new URL(location ?? '');
  expectedChallenge = authorizationUrl.searchParams.get('code_challenge') ?? '';
  expectedNonce = authorizationUrl.searchParams.get('nonce') ?? '';
  const binding = cookiePair(start, '__Host-tb_oidc_binding');
  const state = authorizationUrl.searchParams.get('state');
  if (!binding || !state) {
    throw new Error('authorization request incomplete');
  }
  const callback = await fetch(
    `${baseUrl}/auth/callback?code=visual-code&state=${encodeURIComponent(state)}`,
    { headers: { cookie: binding }, redirect: 'manual' },
  );
  const report = cookiePair(callback, '__Host-tb_oidc_report');
  const session = cookiePair(callback, '__Host-taskboard');
  if (!report || !session) {
    throw new Error(`auth callback incomplete: ${callback.status}`);
  }
  return { report, session };
}

class Cdp {
  #socket;
  #nextId = 1;
  #pending = new Map();

  constructor(url) {
    this.#socket = new WebSocket(url);
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.#socket.addEventListener('open', resolve, { once: true });
      this.#socket.addEventListener('error', reject, { once: true });
    });
    this.#socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (typeof message.id !== 'number') {
        return;
      }
      const pending = this.#pending.get(message.id);
      if (!pending) {
        return;
      }
      this.#pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(message.error.message));
      } else {
        pending.resolve(message.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.#socket.close();
  }
}

async function waitForJson(url, attempts = 60) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return await response.json();
      }
    } catch {
      // Chrome ещё стартует.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`CDP endpoint did not start: ${url}`);
}

async function openPageTarget() {
  const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, {
    method: 'PUT',
  });
  if (!response.ok) {
    throw new Error(`cannot create Chrome target: ${response.status}`);
  }
  return response.json();
}

async function navigate(cdp, url) {
  await cdp.send('Page.navigate', { url });
  await new Promise((resolve) => setTimeout(resolve, 700));
}

async function inspect(cdp) {
  const result = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const body = getComputedStyle(document.body);
      const button = document.querySelector('button');
      const buttonStyle = button ? getComputedStyle(button) : null;
      const link = document.querySelector('a');
      const linkStyle = link ? getComputedStyle(link) : null;
      const pre = document.querySelector('pre');
      const preStyle = pre ? getComputedStyle(pre) : null;
      const status = document.querySelector('.status');
      return {
        title: document.title,
        viewport: document.querySelector('meta[name="viewport"]')?.content ?? null,
        bodyBackground: body.backgroundColor,
        bodyColor: body.color,
        bodyFontSize: body.fontSize,
        bodyLineHeight: body.lineHeight,
        linkColor: linkStyle?.color ?? null,
        buttonHeight: button ? Math.round(button.getBoundingClientRect().height) : null,
        buttonFontSize: buttonStyle?.fontSize ?? null,
        buttonBackground: buttonStyle?.backgroundColor ?? null,
        buttonColor: buttonStyle?.color ?? null,
        preWhiteSpace: preStyle?.whiteSpace ?? null,
        preWordBreak: preStyle?.wordBreak ?? null,
        statusText: status?.textContent ?? null,
        statusColor: status ? getComputedStyle(status).color : null,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        bodyText: document.body.innerText.slice(0, 500),
      };
    })()`,
    returnByValue: true,
  });
  return result.result.value;
}

async function setCookie(cdp, name, value) {
  const result = await cdp.send('Network.setCookie', {
    name,
    value,
    url: 'http://127.0.0.1/',
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
  });
  if (!result.success) {
    throw new Error(`cookie rejected: ${name}`);
  }
}

function parseRgb(value) {
  const match = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(value);
  if (!match) {
    return undefined;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function luminance(rgb) {
  const channels = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(foreground, background) {
  const front = parseRgb(foreground);
  const back = parseRgb(background);
  if (!front || !back) {
    return null;
  }
  const light = Math.max(luminance(front), luminance(back));
  const dark = Math.min(luminance(front), luminance(back));
  return Number(((light + 0.05) / (dark + 0.05)).toFixed(2));
}

async function main() {
  const { server, baseUrl } = await startStand();
  const cookies = await createReportCookie(baseUrl);
  const profile = await mkdtemp(join(tmpdir(), 'tsk003-chrome-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      `--unsafely-treat-insecure-origin-as-secure=${baseUrl}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );

  let cdp;
  try {
    await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const target = await openPageTarget();
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await setCookie(cdp, '__Host-taskboard', cookies.session.slice('__Host-taskboard='.length));
    await setCookie(cdp, '__Host-tb_oidc_report', cookies.report.slice('__Host-tb_oidc_report='.length));

    const pages = [
      ['home', '/'],
      ['miniapp', '/miniapp'],
      ['result', '/auth/result'],
    ];
    const report = [];
    for (const theme of ['light', 'dark']) {
      await cdp.send('Emulation.setEmulatedMedia', {
        media: '',
        features: [{ name: 'prefers-color-scheme', value: theme }],
      });
      for (const [name, path] of pages) {
        await navigate(cdp, `${baseUrl}${path}`);
        const metrics = await inspect(cdp);
        const screenshot = await cdp.send('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: false,
        });
        const screenshotPath = `/tmp/tsk003-${name}-${theme}.png`;
        await writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'));
        report.push({
          theme,
          page: name,
          ...metrics,
          bodyContrast: contrast(metrics.bodyColor, metrics.bodyBackground),
          linkContrast:
            metrics.linkColor === null
              ? null
              : contrast(metrics.linkColor, metrics.bodyBackground),
          buttonContrast:
            metrics.buttonBackground === null || metrics.buttonColor === null
              ? null
              : contrast(metrics.buttonColor, metrics.buttonBackground),
          statusContrast:
            metrics.statusText === null
              ? null
              : contrast(metrics.statusColor, metrics.bodyBackground),
          screenshotPath,
        });
      }
    }
    const failures = [];
    const backgrounds = new Set();
    for (const item of report) {
      backgrounds.add(item.bodyBackground);
      if (!item.viewport?.includes('width=device-width')) {
        failures.push(`${item.theme}/${item.page}: viewport`);
      }
      if (item.bodyFontSize !== '17px') {
        failures.push(`${item.theme}/${item.page}: body font ${item.bodyFontSize}`);
      }
      if (item.bodyContrast === null || item.bodyContrast < 4.5) {
        failures.push(`${item.theme}/${item.page}: body contrast ${item.bodyContrast}`);
      }
      if (item.scrollWidth > item.innerWidth) {
        failures.push(
          `${item.theme}/${item.page}: horizontal overflow ${item.scrollWidth}/${item.innerWidth}`,
        );
      }
      if (item.page === 'home' || item.page === 'result') {
        if (item.linkContrast === null || item.linkContrast < 4.5) {
          failures.push(`${item.theme}/${item.page}: link contrast ${item.linkContrast}`);
        }
      }
      if (item.page === 'miniapp') {
        if (item.buttonHeight === null || item.buttonHeight < 48) {
          failures.push(`${item.theme}/${item.page}: button height ${item.buttonHeight}`);
        }
        if (item.buttonContrast === null || item.buttonContrast < 4.5) {
          failures.push(`${item.theme}/${item.page}: button contrast ${item.buttonContrast}`);
        }
        if (item.preWhiteSpace !== 'pre-wrap') {
          failures.push(`${item.theme}/${item.page}: pre white-space ${item.preWhiteSpace}`);
        }
        if (!item.statusText?.includes('активна')) {
          failures.push(`${item.theme}/${item.page}: session status ${item.statusText}`);
        }
      }
      if (item.page === 'result') {
        if (!item.statusText?.includes('Сессия выдана')) {
          failures.push(`${item.theme}/${item.page}: result status ${item.statusText}`);
        }
        if (item.preWhiteSpace !== 'pre-wrap') {
          failures.push(`${item.theme}/${item.page}: pre white-space ${item.preWhiteSpace}`);
        }
      }
    }
    if (backgrounds.size < 2) {
      failures.push('light and dark themes rendered with the same background');
    }
    if (failures.length > 0) {
      throw new Error(`mobile readability check failed:\n${failures.join('\n')}`);
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (cdp) {
      cdp.close();
    }
    chrome.kill('SIGTERM');
    await new Promise((resolve) => server.close(resolve));
    await rm(profile, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
