# TaskBoard

> Записать задачу быстрее, чем успеть её забыть.

Персональный многопользовательский таск-трекер: у каждого пользователя собственная изолированная доска. Telegram-бот для быстрого ввода, адаптивный веб-интерфейс открывается в браузере и из Telegram. Три статуса, пять приоритетов. Никакой командной Jira и никакого LLM в приложении.

В принятой версии работают Kanban Board, Compact View, Telegram OIDC, задачи, личные проекты и бот. Выполнен промежуточный деплой Cloudflare Workers + D1. До финального релиза запланированы PWA и синхронизация, затем интеграционное тестирование. Решение PO об отмене отдельной Telegram Mini App и открытые проверки указаны в [BACKLOG.md](BACKLOG.md).

## Работа над задачей

Lead готовит согласованную постановку в `tasks/TSK-NNN/TASK.md` и ветку `feature/tsk-NNN` от актуальной принятой `main`. Developer выполняет Preflight, реализует задачу, проверяет изменения и сам открывает один PR в `main`. Отчёт и независимое ревью ведутся в каталоге задачи, исправления попадают в тот же PR. После приёмки PO и разрешения на merge применяется Squash and merge. Развёртывание согласуется отдельно. Полный регламент и шаблоны в [AGENTS.md](AGENTS.md).

## Карта документов

| Файл | Назначение |
|---|---|
| [PRODUCT.md](PRODUCT.md) | Границы продукта, сценарии, правила |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Стек, хранение, безопасность, облако |
| [UI_SPEC.md](UI_SPEC.md) | Поведение и визуальный эталон |
| [API.md](API.md) | Предлагаемый контракт интерфейсов |
| [AGENTS.md](AGENTS.md) | Роли, handoff, экономия контекста, Git |
| [BACKLOG.md](BACKLOG.md) | Порядок задач и зависимости |
| [tasks/](tasks/) | Постановки, отчёты и ревью с TSK-007 |
| [CURRENT_TASK.md](CURRENT_TASK.md), [TASK_REPORT.md](TASK_REPORT.md), [REVIEW.md](REVIEW.md) | Архив материалов TSK-001–006 |
| [ACCEPTANCE.md](ACCEPTANCE.md) | Проверяемые критерии MVP |

Референсы в `design/`: [карточка задачи](design/01-task-sketch.jpg), [доска](design/02-kanban-sketch.jpg), [утверждённый компактный макет](design/03-compact-reference.png). Не использовать демонстрационные задачи как реальные данные или seed production.

## Целевая инфраструктура

TypeScript, Hono, React/Vite, Tailwind, dnd-kit (или совместимый пакет после проверки Lead), Vitest, Cloudflare Workers/Static Assets/D1, Telegram Bot API, Telegram OIDC, Wrangler. Один репозиторий, один backend, одна production БД. Цель — бесплатные тарифы; не подключать платные ресурсы без согласования.

## Локальный запуск

Требования: Node.js 24.x (`engines.node: ^24.0.0`), npm 11.x. Секреты и облачные ресурсы для локальной работы не нужны.

```bash
npm ci                    # установка зависимостей строго по package-lock.json
npm run db:migrate:local  # применить migrations/ к локальной D1 (.wrangler/state)
```

Два режима разработки:

| Команда | Порт | Назначение |
|---|---|---|
| `npm run dev` | 5173 | Vite dev + Worker в workerd через `@cloudflare/vite-plugin`: HMR, `dist/` не нужен |
| `npx wrangler dev` | 8787 | Worker + уже собранные Static Assets из `dist/client`; требует предварительного `npm run build` |

Health-проверка через Vite: `curl http://localhost:5173/api/v1/health`. Через Wrangler: `curl http://localhost:8787/api/v1/health`. Ожидается `{"ok":true}`. Маршруты `/api/*`, `/auth/*`, `/telegram/*` обслуживает Worker, клиентские навигации открывают SPA. Статические ресурсы отдаются отдельно.

Проверки перед review:

```bash
npm run typecheck && npm run lint && npm test && npm run build
git diff --check
git diff --check main...HEAD
```

Миграции применяются только вперёд: уже применённый файл в `migrations/` не редактируется.

## Приоритет документов

Требования владельца и `PRODUCT.md` → критерии `ACCEPTANCE.md` → `UI_SPEC.md`, `ARCHITECTURE.md`, `API.md` → конкретный handoff. `AGENTS.md` регулирует процесс. При противоречии остановиться и запросить решение, не менять требования молча. `BACKLOG.md` не разрешает запуск задачи сам по себе.
