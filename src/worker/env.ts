/**
 * Bindings Worker. Одно окружение = один Worker + одна D1 (ARCHITECTURE.md §1–2).
 * ASSETS предоставляется Static Assets / @cloudflare/vite-plugin.
 */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}
