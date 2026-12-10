/**
 * Bindings Worker. Одно окружение = один Worker + одна D1 (ARCHITECTURE.md §1–2).
 * ASSETS предоставляется Static Assets / @cloudflare/vite-plugin.
 * APP_ORIGIN, OIDC- и TELEGRAM-настройки задаются vars/secrets вне Git
 * (ARCHITECTURE.md §5); без них auth- и webhook-маршруты отвечают 503.
 * TELEGRAM_WEBHOOK_SECRET — отдельный от bot token секрет заголовка
 * X-Telegram-Bot-Api-Secret-Token (TSK-008).
 */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  APP_ORIGIN?: string;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
}
