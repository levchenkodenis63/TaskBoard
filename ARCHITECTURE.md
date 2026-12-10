# TaskBoard — архитектура (предложение для ревью Lead)

## 1. Топология

```mermaid
graph TD
  W[Browser / PWA] --> A[Cloudflare Worker: Hono API + static assets]
  M[Web frontend opened in Telegram] --> A
  T[Telegram Bot API] -->|HTTPS webhook| A
  A --> S[TaskService / AuthService]
  S --> D[(Cloudflare D1)]
  A -->|OIDC| O[Telegram Login]
  A -->|Bot API HTTPS| T
```

Один Worker, одна БД на окружение, один React frontend. Web и bot используют общие сервисы, не дублируют бизнес-логику; бот не обращается к своему публичному API по HTTP. Static Assets обслуживают SPA, маршруты `/api/*`, `/auth/*`, `/telegram/*` должны попадать в Worker даже при SPA fallback. Не добавлять KV, R2, Durable Objects, очереди или отдельные сервера без доказанной необходимости.

Стек: TypeScript strict, Hono, React/Vite, Tailwind CSS, dnd-kit, Vitest, Wrangler, npm + lockfile. Lead проверяет актуальные совместимые версии и фиксирует их в lockfile; не гнаться за latest без причины. Предпочтительная структура:

```text
src/
  worker/       # entry, routes, auth, services, repositories, bot
  web/          # views, components, api client, PWA
  shared/       # enums, schemas, DTO без секретов
migrations/     # versioned D1 SQL
public/         # manifest, icons, service worker assets
tests/         # unit, integration
design/        # исходные референсы (не публиковать как assets)
```

## 2. D1: логическая схема

| Таблица | Поля и ограничения |
|---|---|
| users | id TEXT PK (UUID), telegram_id TEXT UNIQUE NOT NULL, oidc_sub TEXT UNIQUE NOT NULL, phone TEXT NOT NULL, created_at TEXT, updated_at TEXT, next_task_no INTEGER NOT NULL DEFAULT 1 |
| projects | id TEXT PK, user_id FK users NOT NULL, name и name_key NOT NULL, color NOT NULL, version NOT NULL; UNIQUE(user_id,name_key) |
| tasks | id TEXT PK (UUID), user_id TEXT NOT NULL FK users, project_id nullable FK projects, completed_at nullable UTC, task_no INTEGER NOT NULL, summary TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT CHECK enum, priority TEXT CHECK enum, version INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT; UNIQUE(user_id, task_no) |
| sessions | token_hash TEXT PK, user_id TEXT FK, created_at TEXT, expires_at TEXT |
| bot_state | user_id TEXT PK FK, action TEXT, task_id TEXT nullable, expires_at TEXT; только для явного пошагового редактирования |
| bot_updates | update_id TEXT PK, processed_at TEXT; ограниченное хранение ключей дедупликации |

Все даты UTC ISO 8601. ID Telegram сохранять как строку, не как 32-битное число. Номер задачи монотонный в пределах доски, не переиспользуется после удаления; формат TSK-001, TSK-1000. Выделение номера и INSERT — атомарная D1 batch/транзакционная операция, проверить конкурирующие запросы. Индексы tasks(user_id,status,priority,updated_at), sessions(expires_at), bot_updates(processed_at). Применять CHECK на допустимые enum и непустой summary; FK включены. Миграции только вперёд, без редактирования уже применённых SQL. Не хранить полный Telegram профиль. Bot tables — технические, не пользовательские сущности. Уточнить схему механизма idempotency до реализации; повтор update не должен создавать вторую задачу даже после ошибки отправки ответа.

Сортировка: явный CASE по приоритету (`BLOCKER`=0, `CRITICAL`=1, `MAJOR`=2, `NORMAL`=3, `LOW`=4), затем для DONE completed_at DESC, для остальных created_at DESC, task_no DESC (текстовый enum сам по себе не даёт требуемый порядок). В запросах задачи всегда ограничены `user_id`; update/delete — WHERE id AND user_id AND version. Только подготовленные запросы, никаких SQL-строк из ввода. D1 — источник истины; при включении read replication проверить read-your-writes либо не включать её в MVP.

### Миграции и конкурентные записи TSK-005

Отдельные новые миграции: 0003 добавляет проекты и nullable tasks.project_id, 0004 добавляет completed_at. Исходные задачи без проекта. Для прежних DONE использовать updated_at, при его отсутствии created_at, затем единое UTC-время миграции как документированный резерв. Это оценка исторической даты. Остальные completed_at равны NULL. Сохранить ID, номера, версии, даты, связи, индексы, ограничения, next_task_no и данные прочих таблиц. Проверять обновление заполненной схемы 0002 на одноразовой тестовой БД.

Владельца проекта проверять в той же операции, которая назначает его задаче. DELETE проекта с предикатом owner/id/version атомарно снимает только его связи и повышает version/updated_at затронутых задач. Например, триггер на фактическое удаление строки внутри того же SQL-оператора. При stale DELETE или сбое ни одна задача не меняется. FK не должен каскадно удалять задачи. Статус, completed_at, version и updated_at меняются одной записью. Уникальность name_key обеспечивает БД, алгоритм ключа описан в API. Чтение списка и агрегатов для одного ответа должно видеть одно состояние БД.

## 3. Идентификация и безопасность

### Web/PWA

Telegram OIDC Authorization Code + PKCE S256. Запросить openid profile phone. `id` claim — числовой Telegram user id (соответствует Bot API `from.id`), `sub` — OIDC subject и может отличаться от `id`; подтверждённый телефон проверять по claim `phone_number` и `phone_number_verified`. Telegram не предоставляет UserInfo endpoint — OIDC-клиент работает только с id_token. `state` обязателен, случайный, короткоживущий, одноразовый и привязанный к браузеру; поддержку `nonce` проверить в spike (manual flow может не поддерживать). Параметры и ключи обмена не передавать в клиентский JS. Использовать discovery и JWKS, проверять подпись, issuer, audience, expiry, state, nonce при использовании. Требовать подтверждённый телефон и Telegram user `id` из подписанного токена; не предполагать, что `sub` равен Bot API `id`. Хранить связь `oidc_sub` и `telegram_id`. При конфликте связи отказать и не объединять аккаунты автоматически. Телефон может меняться при повторном входе; телефон сам по себе не даёт доступ к задачам. Не сохранять access/refresh токены, если не нужны. Не хранить OIDC secret в репозитории.

Новый пользователь завершает web OIDC до работы с ботом или получения сессии через существующий обмен `initData`. При отказе передать телефон объяснить условие входа и дать повторить попытку. Ссылки возврата ограничены разрешёнными относительными путями. Реальный первичный вход на desktop/mobile и внутри Telegram проверяется в TSK-011, включая ограничения webview и переход в системный браузер при необходимости. Session token в URL не передаётся.

Сессия: CSPRNG не менее 256 бит, в БД только SHA-256 токена, cookie HttpOnly/Secure/SameSite=Lax/Path=/, предпочтительно `__Host-taskboard`. Production cookie не ослаблять; для local dev использовать отдельное dev-only имя/флаги, поскольку `__Host-`+Secure не работают по http://localhost. Срок 30 дней как стартовое решение, отдельные сессии устройств, logout отзывает текущую. CSRF: проверять Origin для unsafe методов (same origin), JSON content type, без wildcard CORS. OIDC callback — отдельный state flow. Не выдавать номер телефона и внутренние секреты в API задач. API/auth ответы `Cache-Control: no-store`. Не логировать телефон, токены, cookie, initData, содержание задач, тела webhook.

### Открытие внутри Telegram и существующий обмен initData

Бот отправляет HTTPS-ссылки на тот же frontend. По решению PO отдельная Mini App исключена из MVP. Серверный `POST /api/v1/auth/miniapp` сохранён после TSK-004. Он проверяет подпись и свежесть `initData`, сопоставляет `user.id` с уже привязанным `telegram_id`, гасит payload от повторного обмена и выдаёт cookie-сессию. TSK-011 проверяет фактический сценарий входа из кнопки и серверный обмен отдельно. Telegram SDK и его клиентский вызов в существующем frontend отсутствуют.

### Bot webhook

Проверять `X-Telegram-Bot-Api-Secret-Token`, private chat, Telegram from.id, соответствие владельцу при callbacks. Входящие update_id дедуплицировать атомарно с изменением задач. Не считать Telegram username или chat_id удостоверением владельца; не принимать чужие task IDs. Ограничить размеры, частоту попыток auth и write на разумных лимитах; проверить доступные бесплатные механизмы Cloudflare. Удалять истёкшие служебные записи небольшими порциями, без бесконечного роста. Callback data <= 64 bytes; короткий формат, валидировать на сервере. При сбоях Telegram возвращать/повторять ответ без повторного создания задачи; доставка уведомлений best effort.

## 4. Синхронизация и PWA

Одна D1. Перечитывать актуальную выборку при возврате в приложение, восстановлении сети и ручном обновлении. Существующие перечитывания после записи сохраняются. Объединять близкие события и запросы одного контекста, сбрасывать устаревшие курсоры и соблюдать ограничение частоты при ошибках. Постоянный опрос и новые серверные каналы требуют решения PO. Version в задачах обнаруживает конкурентные изменения, ответ 409 ведёт к перечитыванию. Тема, представление и свёрнутость хранятся локально по пользователю.

Service worker хранит только публичную оболочку и известные статические артефакты одной версии. API, auth, webhook, запросы записи и внешние запросы идут по сети. HTML и service worker подлежат ревалидации. Без сети доступна подготовленная публичная оболочка с явным статусом, запись недоступна. Logout или смена пользователя очищают приватное состояние и исключают применение поздних ответов, содержимое задач и проектов на диск не записывается. Детали маршрутов и обновления версии определяет TSK-010.

## 5. Окружения и деплой

Local: Wrangler dev + локальная D1, тестовые фикстуры, `.dev.vars` в gitignore. Preview/staging (по необходимости): отдельная D1 и тестовый bot; production: отдельная D1 + bot. Никогда не использовать production secrets/DB для тестов. `wrangler.jsonc` с binding DB, assets и явным маршрутом SPA; секреты через `wrangler secret put` либо защищённые CI secrets. Переменные: APP_ORIGIN, TELEGRAM_BOT_USERNAME, OIDC_CLIENT_ID; секреты: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, OIDC_CLIENT_SECRET, AUTH_FLOW_SECRET (если нужен для шифрования временного state). Имена уточнить в первом техническом задании.

Runbook включает npm ci, typecheck, lint, test, build, локальные миграции через Wrangler и согласованные шаги настройки Worker, D1, secrets, allowed redirect URI в BotFather и HTTPS webhook с secret_token. Проверить health, auth, PWA, ссылку бота и создание, редактирование и удаление задач между клиентами. Перед изменением production получить разрешение владельца, проверить состояние и резервное восстановление D1, определить rollback. Бесплатный тариф — целевой. При исчерпании лимитов показать ошибку и предложить повторить позже. Платный upgrade требует согласования. Account IDs и секреты рабочей среды хранятся вне репозитория.

## 6. Официальные источники для проверки перед реализацией

- Telegram OIDC: https://core.telegram.org/bots/telegram-login
- Mini Apps / initData: https://core.telegram.org/bots/webapps
- Bot API: https://core.telegram.org/bots/api
- Workers Static Assets: https://developers.cloudflare.com/workers/static-assets/
- Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- D1: https://developers.cloudflare.com/d1/ и https://developers.cloudflare.com/d1/reference/faq/

Проверены ключевые возможности Telegram и Cloudflare на дату пакета. Конкретные версии библиотек, настройки BotFather и поведение на реальных клиентах ещё не проверялись; этим занимается Lead/spike.
