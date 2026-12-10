# TSK-010 — PWA и синхронизация: отчёт Developer

**ID** — TSK-010. **Роль/модель** — Developer, DeepSeek Flash Native High / Economy Developer, отдельная DSH-сессия. **Статус** — `READY_FOR_REVIEW`.

**Ветка** — `feature/tsk-010`. **Принятая база** — `1ca2b092a89edecd9441a023d8171281ee4523b5` (`origin/main`). **Коммит согласования PO** — `181de9f` (`docs(tsk-010): record PO approval and developer handoff`). **Head реализации** — `24b9c78` (`feat(tsk-010)`), обновления отчёта добавляются в тот же PR.

**PR** — [#9](https://github.com/levchenkodenis63/TaskBoard/pull/9), base `main`, head `feature/tsk-010`.

## Preflight Developer

| Проверка | Результат |
| --- | --- |
| Ветка | `feature/tsk-010` — совпадает |
| База | `git fetch origin`; `origin/main` = `1ca2b09` — совпадает с принятой базой, входящих изменений нет |
| Коммит согласования | `181de9f` в истории HEAD |
| Рабочее дерево | чистое до начала работы |
| Allowed paths | все изменённые пути входят в таблицу TASK.md; `wrangler.jsonc` не потребовался |
| Обязательные проверки | Node 24 / npm 11, `npm ci` и все команды из «Плана обязательных проверок» доступны |

Блокеров Allowed paths, scope и полномочий нет. Задача выполнена в согласованном scope; отдельная Mini App, офлайн-запись, постоянный polling и deployment не затрагивались.

## Изменённые пути

| Путь | Что сделано |
| --- | --- |
| `index.html` | manifest, theme-color, Apple/standalone-метаданные, иконки |
| `public/manifest.webmanifest`, `public/icons/*.png`, `public/_headers` | Поля установки, PNG 192/512, maskable 512 и Apple 180; правила заголовков оболочки |
| `src/web/pwa/sw.template.js` | SW: allowlist, версия кэша, установка/активация, сетевые правила, офлайн-оболочка |
| `src/web/pwa/sw-build.ts` | Allowlist оболочки и подстановка версии; общий модуль сборки и тестов |
| `src/web/pwa/register.ts`, `src/web/main.tsx` | Регистрация `/sw.js` только в production и secure context |
| `src/web/pwa/sync.ts`, `src/web/App.tsx` | `visibilitychange` / focus / `pageshow` (BFCache) / `online` через один процесс; статус связи; флаг deep link без идентификатора задачи |
| `src/web/components/BoardShared.tsx` | `ConnectionStatus` — известная недоступность сети |
| `src/web/board/controller.ts` | Дедупликация `refresh`, повтор проверки сессии после ошибки, блокировка записи офлайн, `connection`, привязка запросов к пользователю |
| `src/web/api/client.ts` | Необязательный `X-Taskboard-Expected-User` и `setExpectedUser` |
| `src/worker/middleware/auth.ts` | Сверка заголовка с валидной сессией: расхождение → 401 без данных и без гашения cookie |
| `src/worker/app.ts` | `/icons`, `/manifest.webmanifest`, `/sw.js` не попадают в SPA fallback |
| `vite.config.ts` | Публикация `/sw.js` той же сборки: версия и allowlist из клиентского бандла |
| `tests/pwa/*` (6 файлов) | Manifest/иконки, allowlist и версия, правила SW, регистрация, события синхронизации, сессия/офлайн на harness |
| `tests/auth-session.test.ts`, `tests/health.test.ts`, `tests/web/client.test.ts`, `tests/web/support/harness.ts` | Привязка пользователя, PWA-маршруты, заголовок клиента, `isOnline` в harness |
| `README.md`, `API.md` | Установка и офлайн, добавочный контракт заголовка |

## Команды и фактические результаты

Выполнено из корня worktree на Node 24.22.2 / npm 11.21.0, локальная D1 через `.wrangler` (синтетические данные, production не затрагивался).

| Команда | Результат |
| --- | --- |
| `npm ci` | PASS (install-scripts предупреждения по workerd/fsevents, не ошибки) |
| `npm run typecheck` | PASS (worker, web, node, tests) |
| `npm run lint` | PASS, 0 проблем |
| `npm test` | PASS — 455/455 тестов, 40 файлов (было 412/34; добавлено 43 теста) |
| `npm run build` | PASS; `dist/client/sw.js` 6.58 kB с версией и allowlist сборки |
| `node --check dist/client/sw.js` | PASS |
| `git diff --check`, `git diff --cached --check`, `git diff --check origin/main...HEAD` | PASS (0) |

### Локальный workerd (`npm run build`, `npm run db:migrate:local`, `npx wrangler dev --local --port 8787`)

| Запрос | Статус | MIME | Cache-Control |
| --- | --- | --- | --- |
| `/` | 200 | text/html | `no-cache` |
| `/tasks/{uuid}` | 200 | text/html (SPA) | `no-cache` |
| `/manifest.webmanifest` | 200 | application/manifest+json | `no-cache` |
| `/sw.js` | 200 | text/javascript | `no-cache` |
| `/icons/icon-192.png`, `/icons/icon-maskable-512.png`, `/icons/apple-touch-icon-180.png` | 200 | image/png | `public, max-age=86400` |
| `/assets/index-wpABoUWk.js` | 200 | text/javascript | `public, max-age=31536000, immutable` |
| `/assets/missing.js`, `/icons/missing.png` | 404 | text/plain | — (без HTML) |
| `/api/v1/health` | 200 | application/json | `no-store` |
| `/api/v1/me`, `/auth/telegram/start` | 503 (нет локальной конфигурации auth) | application/json | `no-store` |
| `/telegram/webhook` (GET) | 404 JSON | application/json | `no-store` |

`_headers` применён локальным workerd («Parsed 6 valid header rules»). Отданный `/sw.js` совпадает с `dist/client/sw.js`; allowlist и HTML ссылаются на один билд (`/assets/index-wpABoUWk.js`, `/assets/index-KDHrRmei.css`), версия кэша `8003ec95bc2ee234`. Предыдущая сборка в этой сессии имела другую версию (`0906b42a768d41e2`) — изменение сборки меняет версию кэша. `npm run dev` (порт 5173) после изменений отдаёт 200 и health 200; SW в dev не регистрируется.

## Критерии приёмки

| ID | Статус | Доказательство и среда |
| --- | --- | --- |
| PWA-01 | PASS (авто + workerd) / NOT RUN (устройства) | `tests/pwa/manifest.test.ts` (9 тестов): поля, `start_url`/`scope` = `/`, PNG 192/512/ maskable 512/Apple 180 с проверкой IHDR, ссылки HTML, заголовки. Workerd: MIME и содержимое выше. iOS Safari, Android Chrome, desktop Chrome/Edge, Safari Add to Dock — NOT RUN: в среде сессии нет устройств, браузера и разрешённого HTTPS-стенда; для PO/QA в TSK-011 |
| PWA-02 | PASS (авто + workerd) / NOT RUN (DevTools) | `tests/pwa/sw.test.ts`: в кэш попадает только allowlist, `credentials: omit`, `cache: reload`, `redirect: error`; отказ на редирект/opaque/неверный тип; `/api`, `/auth`, `/telegram`, POST, внешние URL, неизвестные пути и query мимо Cache Storage; навигация офлайн отдаёт `/index.html` без записи URL задачи. Workerd: 404 без HTML для отсутствующих PWA/static, 200 для `/` и deep link, `no-store` на сервисах. Осмотр Cache Storage в DevTools — NOT RUN (нет браузера) |
| PWA-03 | PASS (авто) / NOT RUN (браузер) | `tests/pwa/sw.test.ts` и `build.test.ts`: оборванная установка B отклоняется, кэш B удаляется, A остаётся рабочей; активация удаляет только `taskboard-shell-*` и сохраняет чужие кэши; версия и allowlist зависят от сборки; `skipWaiting`/`clients.claim` не используются — открытая страница и черновик не перезагружаются, новый запуск получает B. Переход A→B с задержанными ответами в локальном браузере — NOT RUN |
| PWA-04 | PASS (авто + workerd) / NOT RUN (установленное PWA) | `tests/pwa/session-sync.test.ts`: офлайн-старт даёт статус и без приватных данных, автоповтора нет; `online` повторяет проверку сессии и загружает доску; запись при известной недоступности сети не отправляется и не даёт ложного успеха; сбой чтения сохраняет данные и повторяется. Офлайн-старт из установленного PWA и чистый профиль — NOT RUN (нет устройств) |
| PWA-05 | PASS (авто) / NOT RUN (локальная сеть) | `tests/pwa/sync.test.ts`: focus + visibilitychange + pageshow одного возврата = одно обновление, скрытая вкладка не читает, отписка работает, событие во время запроса даёт один повтор. `session-sync.test.ts`: три параллельных `refresh` = один GET проектов и один GET доски, обновляются история и первая порция, старый курсор не продолжается, 429/5xx/сеть — статус и повтор без сброса данных. Ручная проверка в браузере с управляемой сетью — NOT RUN |
| PWA-06 | NOT RUN (живой канал) / частично авто | Существующие тесты бота и Web читают один D1; новых mock-интеграций бот→Web не добавлялось, поведение не изменялось. Живой Telegram и HTTPS-стенд недоступны в сессии |
| PWA-07 | PASS (авто) / NOT RUN (два аккаунта в браузере) | `tests/auth-session.test.ts`: запрос с чужим `X-Taskboard-Expected-User` → 401 без данных и без Set-Cookie; совпадающий и legacy-запрос → 200. `session-sync.test.ts`: после входа заголовок есть, после сброса — нет; 401 на обновление скрывает снимок и очищает пользователя; поздние 200 из прошлой сессии не применяются. Флаг deep link в `sessionStorage` больше не содержит ID задачи. Две вкладки с общей cookie в браузере — NOT RUN |
| PWA-08 | PASS (авто) / NOT RUN (Telegram smoke) | Полный набор 455/455, включая Kanban, Compact, темы/настройки, auth/logout, CRUD, версии/409, поиск, историю, фильтры, счётчики, бота и изоляцию владельцев. Живой smoke по Telegram и реальные экраны 360/768 px — NOT RUN |

## Ограничения и риски

- Реальные устройства, установленное PWA, DevTools и живой Telegram/HTTPS-стенд в этой среде недоступны: соответствующие ручные пункты PWA-01/03/04/05/06/07/08 зафиксированы как NOT RUN и должны быть выполнены PO/QA в TSK-011. Автоматические проверки и локальный workerd пройдены.
- После активации SW удаляет кэши с префиксом `taskboard-shell-`; сторонние кэши не затрагиваются. Если в браузере остаётся вкладка старого билда, его кэш сохраняется до активации новой версии (без `skipWaiting`), поэтому офлайн-оболочка старой вкладки не ломается.
- `X-Taskboard-Expected-User` — добавочная привязка: полномочия остаются у cookie и серверного owner. Старые клиенты без заголовка работают без изменений; новый код ответа не вводился (используется существующий 401).
- Сборка service worker зависит от расширений `.js`/`.css` в бандле: при появлении других типов ресурсов их нужно осознанно добавить в allowlist и карту типов SW.
- `npm ci` печатает предупреждения install-scripts workerd/fsevents — это существующее поведение окружения, не ошибка.

## Циклы

1. Первичная реализация и обязательные проверки: все PASS, замечаний ревью пока нет.

Расходы/токены: нет данных (среда не отдаёт метрики).

## Следующий шаг

`READY_FOR_REVIEW`: PR [#9](https://github.com/levchenkodenis63/TaskBoard/pull/9) открыт в `main`. Merge, deployment и изменение production требуют отдельного решения PO.
