/**
 * Bindings Worker. Одно окружение = один Worker + одна D1 (ARCHITECTURE.md §1–2).
 * ASSETS предоставляется Static Assets / @cloudflare/vite-plugin.
 * APP_ORIGIN/OIDC_* и TELEGRAM_BOT_TOKEN задаются vars/secrets вне Git
 * (ARCHITECTURE.md §5); без них auth-маршруты отвечают 503.
 */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  APP_ORIGIN?: string;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
}
