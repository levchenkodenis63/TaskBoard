import { Hono } from 'hono';
import type { Env } from './env';

/**
 * Префиксы, которые всегда обслуживает Worker и которые не должны попадать
 * в SPA fallback (ARCHITECTURE.md §1).
 */
export const WORKER_ONLY_PREFIXES = ['/api', '/auth', '/telegram'] as const;

/** Префиксы статических ресурсов: отсутствующий файл — 404, не index.html. */
export const STATIC_PREFIXES = ['/assets'] as const;

function hasPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function createApp() {
  const app = new Hono<{ Bindings: Env }>();

  // API/auth ответы не кэшируются (ARCHITECTURE.md §3).
  for (const prefix of WORKER_ONLY_PREFIXES) {
    for (const path of [prefix, `${prefix}/*`]) {
      app.use(path, async (c, next) => {
        await next();
        c.header('Cache-Control', 'no-store');
      });
    }
  }

  // Health: 200 {"ok":true}, без данных инфраструктуры (API.md §2).
  app.get('/api/v1/health', (c) => c.json({ ok: true }));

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
    if (hasPrefix(pathname, STATIC_PREFIXES)) {
      return c.text('Not Found', 404);
    }
    const assets = c.env?.ASSETS;
    if (!assets) return c.text('Not Found', 404);
    return assets.fetch(new URL('/index.html', c.req.url));
  });

  return app;
}

export const app = createApp();

export default app;
