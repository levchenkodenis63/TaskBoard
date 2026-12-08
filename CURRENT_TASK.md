# CURRENT_TASK — TSK-002

**Title:** Bootstrap scaffold: Worker + SPA, shared types, local D1, migrations, scripts, health, test harness
**Priority:** BLOCKER
**Status:** BACKLOG — утверждено владельцем, готово к передаче Developer
**Role:** Developer (DeepSeek Flash + Economy Developer)
**Dependencies:** TSK-001 (DONE)
**Scope:** только scaffold по ARCHITECTURE §1–2; не реализация функций MVP

## Цель

Создать исполняемую пустую оболочку TaskBoard: один Cloudflare Worker (Hono) + один React/Vite SPA, общие типы, локальная D1 с начальной миграцией, scripts, health и минимальный test harness. AC-01 должен проходить локально.

## Не-цели

Auth/OIDC, initData, sessions, CSRF, CRUD задач, bot, Mini App, PWA, облачные ресурсы, production secrets, UI-фичи, любые задачи кроме scaffold. Не создавать KV/R2/Durable Objects/очереди/отдельные серверы. Не ослаблять безопасность production cookies.

## Разрешённые пути

- `package.json`, `package-lock.json`
- `tsconfig.json`, `tsconfig.*.json`
- `vite.config.ts`
- `wrangler.jsonc`
- `eslint.config.*`
- `index.html` (корневой или `src/web/index.html` по выбранной структуре Vite)
- `src/shared/**`
- `src/worker/**`
- `src/web/**`
- `migrations/0001_init.sql`
- `tests/**`
- `public/**` (только минимальные статические assets scaffold; без PWA manifest/icons — они в TSK-010)
- `.dev.vars.example`, `.env.example`
- `.gitignore` (только добавление `*.tsbuildinfo` при необходимости)

## Требуемый контекст (точные разделы)

`AGENTS.md`, этот файл, `ARCHITECTURE.md` §1–2, `API.md` §1–2 (типы и `/api/v1/health`), `ACCEPTANCE.md` AC-01.

## Согласованные pinned-версии зависимостей

| Пакет | Версия |
|---|---|
| react | 19.3.1 |
| react-dom | 19.3.1 |
| hono | 5.0.0 |
| vite | 8.4.2 |
| @vitejs/plugin-react | 6.3.1 |
| @cloudflare/vite-plugin | 1.72.1 |
| wrangler | 4.171.1 |
| @cloudflare/workers-types | 5.20261207.1 |
| tailwindcss | 4.3.5 |
| @tailwindcss/vite | 4.3.5 |
| @dnd-kit/core | 6.3.1 |
| @dnd-kit/sortable | 10.0.0 |
| @dnd-kit/utilities | 3.2.2 |
| vitest | 5.1.2 |
| typescript | 5.9.3 |
| eslint | 10.16.0 |
| typescript-eslint | 8.75.0 |
| @types/react | 19.3.3 |
| @types/react-dom | 19.3.0 |
| @types/node | 24.19.4 |

В `package.json` использовать точные версии (не `latest`, не `^`/`~`). Фактическую совместимость Developer проверяет при установке и сборке; при конфликте — STOP и эскалация Lead/владельцу, матрицу молча не менять.

## Шаги реализации

1. `package.json` с pinned-версиями выше; `npm install` → `package-lock.json`.
2. TypeScript strict; eslint + typescript-eslint; `vite.config.ts` с `@cloudflare/vite-plugin`; `wrangler.jsonc` c assets + binding D1 (имя DB согласовать с миграцией).
3. `src/shared`: enums `Status`/`Priority`, DTO `Task`/`TaskSnapshot`/`Counts`, общая валидация (без секретов).
4. `src/worker`: Hono entry, SPA fallback с исключениями `/api/*`, `/auth/*`, `/telegram/*`; `GET /api/v1/health` → `200 {"ok":true}` без данных инфраструктуры.
5. `src/web`: минимальный React shell (`index.html`, пустая доска-заглушка), Tailwind подключён.
6. `migrations/0001_init.sql`: таблицы `users`, `tasks`, `sessions`, `bot_state`, `bot_updates` по `ARCHITECTURE.md` §2; CHECK на enum и `CHECK(trim(summary) <> '')`; FK включены; без реальных данных/seed.
7. `tests/`: 2–3 targeted smoke — enums/DTO валидация, health route, применение миграции к локальной D1.
8. Scripts в `package.json`: `typecheck`, `lint`, `test`, `build`, `db:migrate:local`, `dev`.

## Приёмка

AC-01.

## Команды / тесты

```bash
npm ci
npm run typecheck
npm run lint
npm run test
npm run build
npx wrangler d1 migrations apply DB --local
npx wrangler dev   # затем curl http://localhost:8787/api/v1/health → {"ok":true}
npm ls             # нет peer-конфликтов
```

## Блокеры / зависимости

TSK-001 DONE. Секреты и облако для TSK-002 не нужны. При несовместимости версий или необходимости выйти за разрешённые пути — STOP, эскалация Lead/владельцу.

## Зафиксировано для TSK-003

Проверить на реальном Telegram-аккаунте фактические OIDC claims: `id` (числовой Telegram user id, соответствие Bot API `from.id`) vs `sub` (OIDC subject), `phone_number` + `phone_number_verified`; поддержку `nonce` в manual flow (JS-библиотека поддерживает); отсутствие UserInfo endpoint (работать только с id_token). Cookies в Telegram webview — отдельный spike.

## Бюджет

Только локальные `npm install`; без платных ресурсов; минимальный diff; не читать весь репозиторий.
