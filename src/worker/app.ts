import { Hono } from 'hono';
import type { Env } from './env';
import type { AppVariables } from './types';
import { type AppDependencies, defaultDependencies } from './deps';
import { csrfProtection } from './middleware/csrf';
import { registerAuthRoutes } from './routes/auth';
import { registerProjectRoutes } from './routes/projects';
import { registerTaskRoutes } from './routes/tasks';
import { registerTelegramRoutes } from './routes/telegram';

/**
 * Префиксы, которые всегда обслуживает Worker и которые не должны попадать
 * в SPA fallback (ARCHITECTURE.md §1).
 */
export const WORKER_ONLY_PREFIXES = ['/api', '/auth', '/telegram'] as const;

/** Префиксы статических ресурсов: отсутствующий файл — 404, не index.html. */
export const STATIC_PREFIXES = ['/assets', '/icons'] as const;

/**
 * Публичные PWA-файлы (TSK-010): существуют как статика и отдаются ASSETS,
 * а отсутствующие дают 404, а не HTML-оболочку.
 */
export const PWA_FILES = ['/manifest.webmanifest', '/sw.js'] as const;

function hasPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/** Отсутствующий публичный файл не должен подменяться SPA-оболочкой. */
function isMissingStaticFile(pathname: string): boolean {
  if (hasPrefix(pathname, STATIC_PREFIXES)) return true;
  return PWA_FILES.some((file) => file === pathname);
}

export function createApp(overrides: Partial<AppDependencies> = {}) {
  const deps: AppDependencies = { ...defaultDependencies, ...overrides };
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  // API/auth ответы не кэшируются (ARCHITECTURE.md §3).
  for (const prefix of WORKER_ONLY_PREFIXES) {
    for (const path of [prefix, `${prefix}/*`]) {
      app.use(path, async (c, next) => {
        await next();
        c.header('Cache-Control', 'no-store');
      });
    }
  }

  // Unsafe API-запросы: same-origin Origin и JSON content type.
  app.use('/api/*', csrfProtection);

  // Health: 200 {"ok":true}, без данных инфраструктуры (API.md §2).
  app.get('/api/v1/health', (c) => c.json({ ok: true }));

  // Авторизация: OIDC start/callback, Mini App, me, logout (TSK-004).
  registerAuthRoutes(app, deps);

  // CRUD задач и личных проектов (TSK-005).
  registerTaskRoutes(app, deps);
  registerProjectRoutes(app, deps);

  // Telegram webhook: своя проверка секрета, до JSON 404 (TSK-008, API.md §4).
  registerTelegramRoutes(app, deps);

  // Незарегистрированные API/auth/telegram маршруты — JSON 404, не index.html.
  for (const prefix of WORKER_ONLY_PREFIXES) {
    app.all(prefix, (c) => c.json({ error: 'not_found' }, 404));
    app.all(`${prefix}/*`, (c) => c.json({ error: 'not_found' }, 404));
  }

  // SPA fallback: только для клиентских маршрутов; статика не подменяется.
  app.get('*', (c) => {
    const { pathname } = new URL(c.req.url);
    if (hasPrefix(pathname, WORKER_ONLY_PREFIXES)) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (isMissingStaticFile(pathname)) {
      return c.text('Not Found', 404);
    }
    const assets = c.env?.ASSETS;
    if (!assets) return c.text('Not Found', 404);
    return assets.fetch(new URL('/index.html', c.req.url));
  });

  // Ошибки без деталей, SQL, stack trace и PII.
  app.onError((_error, c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Внутренняя ошибка' } }, 500);
  });

  return app;
}

export const app = createApp();

export default app;
