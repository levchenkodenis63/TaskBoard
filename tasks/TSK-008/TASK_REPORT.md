# TSK-008 — Telegram Bot · TASK_REPORT

**Роль/модель** — Developer, DeepSeek Flash Native High / Economy Developer v2.7.
**Ветка** — `feature/tsk-008`. **Base** — `a7b8a439114e706d1189ebf43dc89f267d92cd9a` (`main`, совпадает с `origin/main`).
**Head реализации** — `764dd7b` (`feat(tsk-008): private telegram webhook with deduplicated D1 writes`); поверх идёт docs-коммит этого отчёта.
**Статус** — `READY_FOR_REVIEW`. **PR** — [#7](https://github.com/levchenkodenis63/TaskBoard/pull/7) (`feature/tsk-008` → `main`).

## Итог Preflight

| Проверка | Факт |
| --- | --- |
| `git status --short --branch` | `feature/tsk-008`, дерево чистое (до реализации) |
| `git remote -v` | `origin` = `https://github.com/levchenkodenis63/TaskBoard.git` |
| `git rev-parse main` / `git merge-base main HEAD` | `a7b8a43…`, совпадает с base постановки |
| `git ls-remote origin refs/heads/main refs/heads/feature/tsk-008` | `main` = `a7b8a43…`, ветка задачи на GitHub отсутствует (первый push) |
| Node / npm | `24.22.2` / `11.21.0` — соответствуют постановке |
| Каталоги Allowed paths | все пути существуют и проверены чтением; `src/worker/bot/`, `tests/bot/` созданы (разрешены постановкой) |
| Инструменты | TypeScript strict, Hono, Vitest, Wrangler, Vite, fake D1 на `node:sqlite` доступны; новых зависимостей нет |
| Миграции | `0001–0005` применяются на чистой D1, `0006` добавлена как одна forward-only миграция |
| Достижимость критериев | BOT-01…07 выполнимы в Allowed paths; живые Telegram-проверки остаются `NOT RUN` по постановке |

Блокеров и расширения Allowed paths не потребовалось.

## Изменённые пути

| Путь | Изменение |
| --- | --- |
| `src/worker/routes/telegram.ts` | `POST /telegram/webhook`: порядок конфигурация → секрет → контент-тип → размер/разбор тела → обработка; `no-store` из префиксного middleware; `200` после commit |
| `src/worker/bot/config.ts` | Проверка формата `TELEGRAM_WEBHOOK_SECRET` (1–256 `A–Z a–z 0–9 _ -`), bot token, `APP_ORIGIN`; сравнение секрета через SHA-256 и побайтовое равенство |
| `src/worker/bot/parse.ts` | Строгий разбор Update: safe integer `update_id`, private chat, `from.id` без 32-битного сужения, медиа/caption, `ignored` vs `invalid` |
| `src/worker/bot/store.ts` | Дедупликация `bot_updates` внутри `D1.batch()`, классификация UNIQUE только по `bot_updates.update_id`, `bot_state` (режим + ожидаемая версия), малое удаление истёкших записей |
| `src/worker/bot/handler.ts` | Сценарии: команды, меню, быстрый ввод, карточка, статусы/приоритет, явное редактирование, проекты, списки/история, ссылки, лимит записи |
| `src/worker/bot/view.ts` | Тексты plain text, карточка, списки по приоритетам, inline/reply-клавиатуры, `taskUrl`/`boardUrl`/`loginUrl`, обрезка до 4096 |
| `src/worker/bot/callbacks.ts` | Коды действий в `callback_data` (≤64 байт), строгая проверка формата и UUID |
| `src/worker/bot/api.ts` | Bot API по фиксированному HTTPS-адресу, `redirect: 'error'`, таймаут, бюджет вызовов, best effort |
| `src/worker/bot/rate-limit.ts` | Fixed-window лимит записи на actor (хэш `bot-write:<id>`, без IP-лимита) |
| `src/worker/services/tasks.ts` | `createTaskBatch`/`updateTaskBatch` (совместимо с HTTP-вызовами) и ограниченная `listStatusPage` по статусу/периоду |
| `src/worker/services/projects.ts` | `createProjectStatements` с опциональным условием `owner/version` задачи в самой вставке; уточнена классификация конфликта имени |
| `src/worker/app.ts`, `src/worker/env.ts` | Регистрация webhook до JSON 404, binding `TELEGRAM_WEBHOOK_SECRET` |
| `migrations/0006_bot_state.sql` | `bot_state.version`/`updated_at` + индекс по `expires_at`; пользовательские сущности не меняются |
| `.dev.vars.example` | Синтетический `TELEGRAM_WEBHOOK_SECRET` |
| `src/web/App.tsx` | Разбор `/tasks/{uuid}`, однократный переход в OIDC с относительным `return`, одно чтение задачи по UUID, штатный редактор, нейтральное состояние для чужого/отсутствующего id, защита от поздних ответов и смены пользователя |
| `tests/bot/{webhook,create,dedupe,actions,lists}.test.ts`, `tests/bot/support/harness.ts` | Изолированная D1, синтетические владельцы, mock Telegram Bot API, запрет реального outbound |
| `tests/migration-0006.test.ts`, `tests/support/d1.ts`, `tests/health.test.ts`, `tests/web/task-deep-link.test.ts` | Тест миграции (чистая установка + обновление `0005`), подключение `0006` к тестовой схеме, webhook/no-store, Web-ссылка |

Вне списка Allowed paths изменений нет. `package*.json`, tsconfig, Vite, Wrangler, OIDC-реализация, действующие Web-компоненты/контроллер и миграции `0001–0005` не изменялись.

## Команды и результаты

| Команда | Результат |
| --- | --- |
| `npm test -- tests/bot tests/health.test.ts tests/auth-ownership.test.ts tests/auth-oidc.test.ts tests/auth-miniapp.test.ts tests/projects-crud.test.ts tests/projects-concurrency.test.ts tests/tasks-crud.test.ts tests/tasks-list.test.ts tests/tasks-concurrency.test.ts tests/migration-0006.test.ts` | PASS — 15 файлов, 181 тест |
| `npm test -- tests/web` | PASS — 9 файлов, 137 тестов |
| `npm run typecheck` (worker/web/node/tests) | PASS |
| `npm run lint` | PASS |
| `npm test` | PASS — 33 файла, 385 тестов (база 324 + 61 новых) |
| `npm run build` | PASS — Vite собрал client bundle |
| `git diff --check` / `git diff --cached --check` / `git diff --check main...HEAD` | PASS |
| `npm run db:migrate:local -- --persist-to "$TSK008_LOCAL_D1"` (mktemp-каталог) | PASS — `0001–0006` применены на чистой локальной D1; реальная D1 не затрагивалась |
| `npx --no-install wrangler dev --local --persist-to "$TSK008_LOCAL_D1"` | PASS — локальный workerd с синтетическими `APP_ORIGIN`/`TELEGRAM_BOT_TOKEN`/`TELEGRAM_WEBHOOK_SECRET` |
| Smoke: `GET /api/v1/health` | PASS — `200 {"ok":true}`, `Cache-Control: no-store` |
| Smoke: `POST /telegram/webhook` без заголовка и с неверным секретом | PASS — `403 FORBIDDEN`, `no-store`, без outbound |
| Smoke: `POST /telegram/webhook`, групповой чат | PASS — `200` без побочных эффектов |
| Smoke: malformed body / `text/plain` | PASS — `400` / `415` |
| Smoke: `GET /telegram/webhook` | PASS — JSON `404` (SPA не подменяет) |
| `npm ci` | NOT RUN — `package*.json` и lockfile не менялись, новых зависимостей нет; использовано дерево принятой базы |

## Критерии приёмки

| Критерий | Статус | Доказательство / среда |
| --- | --- | --- |
| BOT-01 · AC-16, AC-03/05 | **PASS** (авто, изолированная D1 + mock Bot API) | `tests/bot/create.test.ts`: defaults BACKLOG/NORMAL/без проекта, описание пустое, `TSK-001` и карточка с «Открыть задачу», та же задача видна через защищённый `GET /api/v1/tasks` сессии того же владельца; Telegram ID `5123456789012` хранится строкой; разные `id`/`sub` при одинаковом телефоне дают разные доски; непривязанный получает `/auth/telegram/start` без записи; пустой и 201-символьный ввод отклоняются; команды, `@botname`-суффиксы, кнопки меню и медиа/caption задачи не создают. Живой клиент Telegram — `NOT RUN` |
| BOT-02 · AC-16, AC-08 | **PASS** (авто) | `tests/bot/dedupe.test.ts`: последовательный и параллельный повтор (3× один `update_id`) → одна задача, один ответ, `bot_updates` = 1; два разных Update → номера 1 и 2; Telegram `429` и сетевой сбой после commit → запись сохранена, повтора нет; ошибка D1 на `INSERT INTO tasks` и на счётчике → `500`, откат batch, `bot_updates` = 0, `next_task_no` не изменён, повтор создаёт ровно одну задачу; ошибка не классифицируется как дубль; истёкшие отметки удаляются (retention 72 ч), свежие сохраняются |
| BOT-03 · AC-17, AC-06/06D/08H | **PASS** (авто) | `tests/bot/actions.test.ts`, `tests/bot/lists.test.ts`: переходы BACKLOG→IN_PROGRESS→DONE→BACKLOG, `completedAt` ставится/сохраняется в DONE/очищается; приоритет только явным выбором и не меняет статус; stale-кнопка не перезаписывает задачу, отвечает отказом и показывает актуальную карточку; правка Summary/Description, `/cancel`, таймаут 10 минут, конфликт с Web (version) без перезаписи; списки по статусам, группы BLOCKER→LOW, порции 10 без пересечений и потерь, DONE 7 дней по умолчанию + Сегодня/7/30/Все, «Скрыто за пределами периода», новые завершения сверху; все `callback_data` ≤ 64 байт |
| BOT-04 · P13, AC-05P/07P/08P, AC-UI-PH | **PASS** (авто) | `tests/bot/actions.test.ts`: выбор, смена и снятие своего проекта; явное создание «  Личный   проект  » → имя нормализовано, `name_key` общий, цвет по умолчанию `#8b5cf6`, назначение той же задачи; Unicode-дубликат `STRASSE`/`Straße` → конфликт имени, второй проект не создан, задача не изменена; чужой и удалённый проект → отказ без записи; конкурентная смена версии в сценарии создания не оставляет проект и назначение |
| BOT-05 · AC-18, AC-04/07/07P | **PASS** (авто), ACL-проверки в workerd — PASS, внешнее ограничение попыток — `NOT RUN` (вне разрешённого окружения) | `tests/bot/webhook.test.ts`: пропущенный/неверный секрет и невалидная конфигурация → `503`/`403` без D1 и Telegram; неверный/отсутствующий контент-тип `415`; oversized (в т.ч. тело без `Content-Length`) `413`; malformed `400`; неподдержанные Update и групповые чаты `200` без изменений; подмена callback и чужие task/project id не дают записи; истёкшая кнопка → понятный отказ; `no-store` на всех ответах; ответы не содержат телефона, токена и секрета; лимит записи на actor срабатывает и восстанавливается в новом окне |
| BOT-06 · P07, API.md §4 | **PASS** (авто) / **NOT RUN** (ручной браузерный прогон) | Бот формирует `${APP_ORIGIN}/tasks/{uuid}` без токенов. `tests/web/task-deep-link.test.ts`: разбор только `/tasks/{uuid}` (враждебные и посторонние пути отклоняются) и относительный `return` в существующем OIDC. В `App.tsx`: один авто-переход без сессии без зацикливания, одно чтение по UUID на действующем защищённом API, открытие штатного редактора, нейтральное состояние для чужого/отсутствующего id, сброс при выходе/401/смене пользователя (remount по `userId`), поздний ответ отбрасывается. Прямой переход/reload/возврат с OIDC в браузере 360/768/desktop — `NOT RUN` |
| BOT-07 · регрессии | **PASS** (авто) | Полный `npm test` 385/385, `typecheck`, `lint`, `build`; `tests/migration-0006.test.ts`: чистая установка `0001–0006`, обновление заполненной `0005` с двумя владельцами, задачами, проектами, номерами, версиями, связями, счётчиками и индексами, `PRAGMA foreign_key_check` пуст |

**Не выполненные проверки**

- Ручной Telegram-прогон (первый вход, реальные callbacks, целевые клиенты) — `NOT RUN`: по постановке требует отдельного решения PO, тестового бота, HTTPS-окружения, отдельной D1 и OIDC-клиента. `setWebhook`, подключение к Telegram, изменения Cloudflare/D1 не выполнялись.
- Ручной Web-прогон браузера (прямой переход, reload, возврат с OIDC, отложенный ответ, Desktop/Compact 360/768 px) — `NOT RUN` в этой среде; автоматизированного браузерного сценария нет.
- Авторизованный Compact-прогон и S17 на staging — остаются `NOT RUN` из базы.
- Внешнее ограничение попыток webhook на edge (Cloudflare WAF/Rate limiting) — `NOT RUN`, требует разрешения PO на изменение окружения.

## Принятые технические решения и гарантии

- **Атомарность.** Первый оператор каждого мутирующего `D1.batch()` — обычный `INSERT` в `bot_updates` без `ON CONFLICT`. Дубль падает на UNIQUE и откатывает весь batch (задачу, номер, проект, состояние). Дубль определяется только по `UNIQUE constraint failed: bot_updates.update_id`; любая другая ошибка D1 даёт `500`, чтобы Telegram повторил доставку.
- **Гарантия доставки.** Ответ пользователю отправляется после commit, best-effort: `429`/сбой/таймаут Bot API не отменяют запись и не порождают вторую; `200` webhook означает «обработано или дубль», временная ошибка до commit — `500`.
- **Дедупликация.** Retention 72 часа (≥ 48 часов из постановки с запасом к 24 часам хранения Update Telegram), малое удаление пачками по 100 записей вместе с истёкшими `bot_state` по индексу `idx_bot_state_expires_at`. Ограничение: гарантия действует, пока `bot_updates` не очищены; запись `update_id` не содержит текста задач, телефона или профиля.
- **Миграция `0006`.** Потребовалась только для `bot_state.version` (ожидаемая версия задачи в режиме редактирования) и `updated_at`: без них правка Summary/Description, начатая до изменения задачи в Web, не отклоняется атомарно по `owner/version`. `bot_cursors` не понадобились.
- **Пагинация списков.** Кнопка «Дальше» передаёт `n:<статус><период>:<смещение>` (≤ 9 байт): контекст владельца в payload отсутствует и определяется сервером по `from.id`, а страница читается одним `LIMIT/OFFSET` по той же модели порядка и границам периода, что и доска (`listStatusPage`). Смещение ограничено 1000.
- **Проект + назначение.** Вставка проекта содержит условие `EXISTS(tasks WHERE owner AND version)` в самой записи, поэтому при устаревшей версии задачи не остаётся ни проекта, ни частичного назначения.
- **Лимит записи.** Fixed-window 20 операций / 60 секунд на actor, ключ — SHA-256 от `bot-write:<telegram id>` в служебной таблице счётчиков (сам идентификатор не хранится), только после проверки секрета webhook; общего IP-лимита для доставок Telegram нет.
- **Коды ответов.** `503` — отсутствует/некорректна конфигурация; `403` — неверный/отсутствующий секрет; `415` — неверный контент-тип (в постановке не задан, выбран как нейтральный отказ до разбора); `413` — тело больше 32 КиБ; `400` — повреждённый Update; `200` — обработка, дубль и валидный неподдержанный Update.
- **Приватность.** Только plain text без `parse_mode`, отключён предпросмотр ссылок, фиксированный HTTPS Bot API без redirects, отсутствие логирования и вывода текста задач/телефона/токена/секрета/тела Update в ответах, логах и отчётах.

## Ограничения и риски

- В боте нет поиска и удаления задач (по контракту): поиск и удаление — в Web.
- В меню проектов показывается до 10 проектов; остальные доступны в Web (бюджет кнопок и вызовов на Update).
- Лимит записи использует общую служебную таблицу счётчиков авторизации; имена ключей разделены префиксом, срок жизни окна не влияет на auth-политику.
- Порядок списков при конкурентном изменении данных может сдвинуть смещение — постановка допускает это («при стабильных данных»); после правки список открывается с начала.
- Deep link в Web работает без клиентского роутера: `/tasks/{uuid}` обслуживается SPA-fallback, а после закрытия редактора URL сохраняется — reload снова открывает задачу (ожидаемое поведение по BOT-06).
- Живые проверки Telegram/OIDC и ручной визуальный прогон остаются за PO/QA.

## Циклы и расходы

Цикл 1 (единственный): реализация по постановке, самопроверка на изолированной D1 и mock Bot API. Существенных замечаний ревью пока нет — ожидается Primary/ Final Reviewer.

Расходы, токены и кэш — нет данных (значения не передавались в сессии).

## Передача

- **PR** — #7, <https://github.com/levchenkodenis63/TaskBoard/pull/7>, `feature/tsk-008` → `main`, один PR на задачу.
- **Коммиты PR** — `764dd7b` (реализация), `23c2c93` и последующие docs-коммиты отчёта; base `a7b8a43`.
- **Статус** — `READY_FOR_REVIEW`. Review запускает PO вручную.

## Следующий шаг

Передать Lead и PO: PR открыт, статус `READY_FOR_REVIEW`. Review запускает PO вручную (Primary — новая Work-сессия Medium, Final — Medium). Merge (Squash), deploy, миграция рабочей D1 и `setWebhook` требуют отдельных разрешений PO; после приёмки и интеграции Lead ставит `DONE`.
