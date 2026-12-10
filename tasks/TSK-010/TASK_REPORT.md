# TSK-010 — PWA и синхронизация: отчёт Developer

**ID** — TSK-010. **Роль/модель** — Developer, DeepSeek Flash Native High / Economy Developer, отдельная DSH-сессия. **Статус** — `READY_FOR_REVIEW`.

**Ветка** — `feature/tsk-010`. **Принятая база** — `1ca2b092a89edecd9441a023d8171281ee4523b5` (`origin/main`). **Коммит согласования PO** — `181de9f` (`docs(tsk-010): record PO approval and developer handoff`). **Head цикла 1** — `b759191` (проверен Reviewer). **Head цикла 2 (исправления R1–R6)** — `3573c0a` (`fix(tsk-010): address review R1-R6`); отчёт и `REVIEW.md` входят в тот же PR.

**PR** — [#9](https://github.com/levchenkodenis63/TaskBoard/pull/9), base `main`, head `feature/tsk-010`.

## Preflight Developer

| Проверка | Результат |
| --- | --- |
| Ветка | `feature/tsk-010` — совпадает |
| База | `git fetch origin`; `origin/main` = `1ca2b09` — совпадает с принятой базой, входящих изменений нет |
| Коммит согласования | `181de9f` в истории HEAD |
| Рабочее дерево | чистое до начала цикла 1; цикл 2 начат на `b759191` (head, проверенный Reviewer) |
| Allowed paths | все изменённые пути входят в таблицу TASK.md; `wrangler.jsonc`, `eslint.config.js`, `tsconfig*`, `package.json` не менялись |
| Обязательные проверки | Node 24.22.2 / npm 11.21.0, `npm ci` и все команды из «Плана обязательных проверок» доступны; для браузерных сценариев доступен Chrome 158.0.8127.108 и `npx wrangler dev --local` |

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

Цикл 2 (исправления ревью) дополнительно изменил:

| Путь | Что сделано |
| --- | --- |
| `src/web/pwa/session-channel.ts` (новый) | Канал `BroadcastChannel` + `storage` для смены сессии между вкладками; сообщение без персональных данных |
| `src/web/pwa/sw.template.js` | Канонический ключ оболочки `/`; повторное использование готового кэша; проверка зависимостей HTML перед запуском новой сборки |
| `src/web/pwa/sw-build.ts` | Версия кэша по содержимому оболочки и SW (`contentVersion`, `shellVersion`) |
| `src/web/pwa/sync.ts` | Ожидание фактического refresh, повтор после события, пришедшего во время чужого чтения, событие `offline` |
| `src/web/board/controller.ts` | `reopenSession`, `revalidateSession`, `invalidateSession`, `markOffline`, `isRefreshing`, `pendingSessionRecheck` |
| `src/web/App.tsx` | Подписка на канал смены сессии, подтверждение сессии из BFCache, `isBusy`/`onOffline` в координаторе |
| `vite.config.ts` | Версия SW из содержимого публичных файлов, HTML и шаблона |
| `tests/pwa/session-channel.test.ts` (новый), `tests/pwa/{sw,build,sync,session-sync}.test.ts` | Регрессии R1–R6 |
| `tasks/TSK-010/REVIEW.md` | Отчёт Reviewer перенесён без правок (цикл 2, head `b759191`) |

## Команды и фактические результаты

Выполнено из корня worktree на Node 24.22.2 / npm 11.21.0, локальная D1 через `.wrangler` (синтетические данные, production не затрагивался).

| Команда | Результат (цикл 2, head `3573c0a`) |
| --- | --- |
| `npm ci` | PASS (install-scripts предупреждения по workerd/fsevents, не ошибки) |
| `npm run typecheck` | PASS (worker, web, node, tests) |
| `npm run lint` | PASS, 0 проблем |
| `npm test` | PASS — 476/476 тестов, 41 файл (цикл 1: 455/40) |
| `npm run build` | PASS; `dist/client/sw.js` 8.90 kB с версией и allowlist сборки |
| `node --check dist/client/sw.js` | PASS |
| `git diff --check`, `git diff --cached --check`, `git diff --check origin/main...HEAD` | PASS (0) |

### Локальный workerd (`npm run build`, `npm run db:migrate:local`, `npx wrangler dev --local --port 8787`)

| Запрос | Статус | MIME | Cache-Control |
| --- | --- | --- | --- |
| `/` | 200 | text/html | `no-cache` |
| `/index.html` | 307 → `/` | text/plain | — |
| `/tasks/{uuid}` | 200 | text/html (SPA) | `no-cache` |
| `/manifest.webmanifest` | 200 | application/manifest+json | `no-cache` |
| `/sw.js` | 200 | text/javascript | `no-cache` |
| `/icons/icon-192.png`, `/icons/icon-maskable-512.png`, `/icons/apple-touch-icon-180.png` | 200 | image/png | `public, max-age=86400` |
| `/assets/index-q9JohRQ7.js` | 200 | text/javascript | `public, max-age=31536000, immutable` |
| `/assets/missing.js`, `/icons/missing.png` | 404 | text/plain | — (без HTML) |
| `/api/v1/health` | 200 | application/json | `no-store` |
| `/api/v1/me`, `/auth/telegram/start` без локальной конфигурации | 503 | application/json | `no-store` |
| `/telegram/webhook` (GET) | 404 JSON | application/json | `no-store` |

`/index.html` → 307 подтверждает причину R1: этот URL не входит в предкэш, ключ офлайн-оболочки — `/`. `_headers` применён локальным workerd («Parsed 6 valid header rules»). Отданный `/sw.js` совпадает с `dist/client/sw.js`; allowlist и HTML ссылаются на один билд (`/assets/index-q9JohRQ7.js`, `/assets/index-KDHrRmei.css`), версия кэша `37b73ebf25f5319c`. Сборки в этой сессии давали разные версии (`0906b42a768d41e2`, `8003ec95bc2ee234`, `37b73ebf25f5319c`) — изменение содержимого меняет кэш. `npm run dev` (порт 5173) отдаёт 200 и health 200; SW в dev не регистрируется.

## Ответы на замечания ревью (цикл 2)

| ID | Что исправлено | Доказательство | Статус |
| --- | --- | --- | --- |
| R1 | `/index.html` не входит в предкэш: Cloudflare отвечает на него 307, а установка SW запрещает редиректы. Канонический ключ оболочки — `/`, офлайн-оболочка отдаётся из него. | `tests/pwa/sw.test.ts` (нет `/index.html` в запросах установки и кэше, отказ на редирект); workerd `/index.html` → 307; браузер: SW `activated`, controller после перезапуска, офлайн-reload отдал оболочку | PASS |
| R2 | Смена сессии между вкладками: канал `BroadcastChannel` + `storage` (`src/web/pwa/session-channel.ts`) скрывает приватный снимок; `reopenSession` перечитывает `/me` и определяет контекст (выход или B); поздние ответы отбрасываются по epoch. Возврат из BFCache подтверждает сессию (`revalidateSession`, экран «Проверяем сессию…») до показа данных; после неудачной проверки следующий возврат перечитывает `/me`. | `tests/pwa/session-channel.test.ts`, `session-sync.test.ts` (поздние 200/401 A не меняют контекст B; BFCache; 401 → B). Браузер, две вкладки с общей cookie: задержанный GET A, выход A и вход B во второй вкладке, возврат в первую → доска B, содержимого A нет, в `localStorage`/`sessionStorage`/Cache Storage нет payload A | PASS |
| R3 | Версия кэша адресуется содержимым: `shellVersion` учитывает HTML, имена JS/CSS, **шаблон SW**, manifest и иконки. Кэш B всегда имеет отдельное имя; готовая версия с тем же ключом переиспользуется, поэтому неудачная установка не удаляет рабочий кэш A. | `tests/pwa/build.test.ts` (изменение только SW/manifest/иконки меняет версию); `sw.test.ts` (сбой установки не трогает чужой кэш, готовый кэш не перезаписывается) | PASS |
| R4 | Навигация принимает HTML новой сборки только если все его `/assets/*` доступны из кэша этой версии или по сети с ожидаемым типом. Неполный B отдаёт сохранённую рабочую оболочку A вместо пустого экрана. | `tests/pwa/sw.test.ts` (HTML B с отсутствующим JS → оболочка A; полный B обслуживается; HTML текущей сборки не требует лишних запросов). Браузер на одном origin: A → B с отсутствующим JS → B исправлен; вкладка A продолжала работать, черновик `DRAFT-KEEP-ME` и маркер окна сохранились (без перезагрузки), после нового запуска браузера активна версия B и старый кэш удалён | PASS |
| R5 | Координатор получает фактическое обещание `controller.refresh()` и `isBusy()`: событие, пришедшее во время чужого (ручного) чтения, после его завершения запускает собственное чтение; близкие события одного возврата по-прежнему объединяются. | `tests/pwa/sync.test.ts` (ожидание запроса, повтор после чужого чтения, объединение focus/visibilitychange/pageshow); `session-sync.test.ts` (сетевой отказ первого чтения → повтор → доска готова, ровно 2 GET доски). Браузер с перехватом: GET доски удержан, отправлено `online`, запрос завершён сетевым отказом → выполнен второй GET, доска обновилась без ошибки | PASS |
| R6 | Событие `offline` обновляет видимый статус сразу, без сетевого чтения (`markOffline`), запись при известной недоступности блокируется. | `tests/pwa/sync.test.ts` (`offline` → колбэк без refresh, в т.ч. скрытая вкладка); `session-sync.test.ts` (статус без запросов, блокировка записи). Браузер: после отключения сети появился баннер «Нет сети», попытка создать задачу показала «Нет сети: изменение не отправлено», POST не отправлялся | PASS |

### Браузерные сценарии (Chrome 158.0.8127.108, headless, production-сборка)

Среда: `npm run build` + `npx wrangler dev --local --port 8787`, отдельная локальная D1 (`.wrangler`), миграции 0001–0006, синтетические пользователи A/B и сессии, локальный `.dev.vars` из `.dev.vars.example` (не коммитится). Сценарии выполнялись по CDP: сетевые условия, перехват запросов, две вкладки, перезапуск браузера с тем же профилем.

| Сценарий | Результат |
| --- | --- |
| R1: установка, controller, офлайн-старт | PASS — SW `activated`, в кэше только `/`, manifest, иконки, JS/CSS; `/index.html` отсутствует; после offline+reload приложение отрисовано со статусом «Нет сети» |
| R2: две вкладки, поздние ответы A | PASS — после выхода A и входа B первая вкладка показывает только задачи B; задержанные A 200/401 не применяются; личных данных в хранилищах и кэше нет |
| R5: online во время выполняющегося refresh | PASS — 2 GET доски (первый с отказом, второй успешный), доска готова, ошибки на экране нет |
| R6: потеря связи | PASS — баннер сразу по событию, запись заблокирована, POST отсутствует |
| R3/R4: A → неполный B → исправленный B | PASS — рабочая оболочка A при неполном B, прежний кэш не тронут; после исправления новый запуск использует B, старый кэш удалён, сторонних кэшей не затронуто; открытый черновик не потерян, перезагрузки не было |

## Критерии приёмки

| ID | Статус | Доказательство и среда |
| --- | --- | --- |
| PWA-01 | PASS (авто + workerd) / NOT RUN (устройства) | `tests/pwa/manifest.test.ts` (9 тестов): поля, `start_url`/`scope` = `/`, PNG 192/512/ maskable 512/Apple 180 с проверкой IHDR, ссылки HTML, заголовки. Workerd: MIME и содержимое выше. iOS Safari, Android Chrome, desktop Chrome/Edge, Safari Add to Dock — NOT RUN: в среде сессии нет устройств, браузера и разрешённого HTTPS-стенда; для PO/QA в TSK-011 |
| PWA-02 | PASS (авто + workerd + браузер) | `tests/pwa/sw.test.ts`: в кэш попадает только allowlist (без `/index.html`), `credentials: omit`, `cache: reload`, `redirect: error`; отказ на редирект/opaque/неверный тип; `/api`, `/auth`, `/telegram`, POST, внешние URL, неизвестные пути и query мимо Cache Storage; офлайн-навигация отдаёт `/` без записи URL задачи. Workerd: 404 без HTML для отсутствующих PWA/static, 200 для `/` и deep link, `no-store` на сервисах, `/index.html` → 307. Браузер: SW активируется и контролирует страницу, Cache Storage содержит только публичные файлы сборки |
| PWA-03 | PASS (авто + браузер) | `tests/pwa/sw.test.ts` и `build.test.ts`: оборванная установка B отклоняется и не трогает рабочий кэш A, активация удаляет только `taskboard-shell-*`, версия меняется при изменении SW/manifest/иконок/HTML/JS, `skipWaiting`/`clients.claim` не используются. Браузер: A → неполный B → исправленный B на одном origin; открытый черновик сохранён, после нового запуска активна B и старый кэш удалён |
| PWA-04 | PASS (авто + workerd + браузер) / NOT RUN (установленное PWA) | `tests/pwa/session-sync.test.ts`: офлайн-старт даёт статус и без приватных данных, автоповтора нет; `online` повторяет проверку сессии и загружает доску; запись при известной недоступности сети не отправляется; `offline` показывает статус без чтения. Браузер: офлайн-старт и офлайн-запись заблокированы с понятным сообщением. Установленное PWA и чистый профиль — NOT RUN (нет устройств) |
| PWA-05 | PASS (авто + браузер) | `tests/pwa/sync.test.ts`: focus + visibilitychange + pageshow одного возврата = одно обновление, скрытая вкладка не читает, событие во время запроса даёт ровно один повтор (в том числе после чужого ручного чтения). `session-sync.test.ts`: параллельные `refresh` объединяются, обновляются история и первая порция, старый курсор не продолжается, 429/5xx/сеть — статус и повтор без сброса данных. Браузер: online во время незавершённого GET → повторное чтение и актуальная доска |
| PWA-06 | NOT RUN (живой канал) / частично авто | Существующие тесты бота и Web читают один D1; Reviewer отдельно подтвердил mock Bot API → Web → Bot. Живой Telegram и HTTPS-стенд недоступны в сессии |
| PWA-07 | PASS (авто + браузер) | `tests/auth-session.test.ts`: чужой `X-Taskboard-Expected-User` → 401 без данных и без Set-Cookie; совпадающий и legacy-запрос → 200. `session-channel.test.ts` и `session-sync.test.ts`: канал без персональных данных, поздние 200/401 A не меняют контекст B, BFCache подтверждает сессию до показа снимка. Браузер: две вкладки с общей cookie — после выхода A и входа B данные A не восстанавливаются, в хранилищах и кэше нет payload A |
| PWA-08 | PASS (авто) / NOT RUN (Telegram smoke) | Полный набор 476/476, включая Kanban, Compact, темы/настройки, auth/logout, CRUD, версии/409, поиск, историю, фильтры, счётчики, бота и изоляцию владельцев. Живой smoke по Telegram и реальные экраны 360/768 px — NOT RUN |

## Ограничения и риски

- Реальные устройства, установленное PWA и живой Telegram/HTTPS-стенд в этой среде недоступны: пункты PWA-01/04 (установленное PWA), PWA-06 и PWA-08 (Telegram) остаются NOT RUN и должны быть выполнены PO/QA в TSK-011. Автоматические проверки, локальный workerd и браузерные сценарии на собранном Worker пройдены.
- После активации SW удаляет кэши с префиксом `taskboard-shell-`; сторонние кэши не затрагиваются. Если остаётся вкладка старого билда, его кэш сохраняется до активации новой версии (без `skipWaiting`), поэтому офлайн-оболочка старой вкладки не ломается; новый набор применяется на следующем запуске.
- Навигация проверяет доступность `/assets/*` из HTML новой сборки. Если зависимость временно недоступна, запуск остаётся на оболочке A — это осознанный выбор в пользу работоспособности вместо пустого экрана.
- Смена сессии между вкладками опирается на `BroadcastChannel` и `storage`; при отключённых обоих механизмах защищают серверная привязка `X-Taskboard-Expected-User` и подтверждение сессии при возврате из BFCache.
- `X-Taskboard-Expected-User` — добавочная привязка: полномочия остаются у cookie и серверного owner. Старые клиенты без заголовка работают без изменений; новый код ответа не вводился (используется существующий 401).
- Сборка service worker зависит от расширений `.js`/`.css` в бандле: при появлении других типов ресурсов их нужно осознанно добавить в allowlist и карту типов SW.
- `npm ci` печатает предупреждения install-scripts workerd/fsevents — существующее поведение окружения. В цикле 2 `npm ci` один раз прервался из-за заполнения диска среды; после очистки кэша npm команда и все проверки выполнены повторно с результатом PASS.

## Циклы

1. Первичная реализация и обязательные проверки: PASS, PR #9, head `b759191`.
2. Ревью `CHANGES_REQUESTED` (R1–R6): все замечания исправлены, добавлены регрессии и браузерные сценарии на собранном Worker; обязательные команды PASS (476/476). Head исправлений `3573c0a`, отчёт и `REVIEW.md` — в том же PR.

Расходы/токены: нет данных (среда не отдаёт метрики).

## Следующий шаг

`READY_FOR_REVIEW`: исправления R1–R6 в PR [#9](https://github.com/levchenkodenis63/TaskBoard/pull/9) (head `3573c0a` + коммит отчёта). Merge, deployment и изменение production требуют отдельного решения PO.
