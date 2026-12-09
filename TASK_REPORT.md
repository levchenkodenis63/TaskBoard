Task: TSK-004 | Role: Developer | Model: DeepSeek Flash
Base commit: 5dd1225
Status: READY_FOR_OWNER_ACCEPTANCE
Локальный вердикт Lead: APPROVED (см. верхний раздел `REVIEW.md`); коммит/push требуют согласования владельца.

## 1. Итог TSK-004

Серверная авторизация Telegram реализована в основном Cloudflare Worker по контракту API.md:

- `GET /auth/telegram/start` — Authorization Code + PKCE S256, одноразовый `state` (в D1 только хэш) с привязкой к браузеру через отдельную cookie, `nonce`, allowlist относительного return path, лимит попыток входа до записи state.
- `GET /auth/telegram/callback` — одноразовое погашение state, обмен code, проверка `id_token` по discovery/JWKS: подпись RS256, `iss`, `aud` (строка или массив длины 1), `exp`, `iat`, `nbf`, `sub`, обязательный `nonce`; JSON-ошибки `400/401/403/409/503`.
- Связь пользователя по проверенной паре `oidc_sub` + `telegram_id`; требуется `phone_number` + `phone_number_verified === true`; при отказе передать телефон запись не создаётся; при конфликте любой из связей — `409 IDENTITY_CONFLICT` без объединения аккаунтов; смена телефона у того же ID не создаёт вторую учётную запись; телефон не является ключом авторизации.
- Сессии устройств: случайный токен 32 байта (43 символа base64url), в D1 только SHA-256, срок 30 дней, отдельная запись на вход; `GET /api/v1/me`, `POST /api/v1/auth/logout` отзывает только текущую сессию.
- Cookie: production `__Host-taskboard`/`__Host-taskboard-auth` (Secure, HttpOnly, SameSite=Lax, Path=/, без Domain); dev-имена без Secure только для локального HTTP (localhost, `*.localhost`, 127.0.0.1, `[::1]`); публичный `http` APP_ORIGIN отклоняется.
- `POST /api/v1/auth/miniapp` — HMAC initData по Bot API, окно `auth_date` 5 минут, только ранее привязанный `telegram_id`; погашение initData и создание сессии — один атомарный `db.batch`, повтор/конкурентный обмен дают максимум одну сессию; непривязанный аккаунт получает `403 PHONE_LINK_REQUIRED` без расхода initData.
- CSRF для unsafe-методов: same-origin `Origin`, точный MIME `application/json` (параметры допустимы, `charset` только UTF-8), тело читается потоком с лимитом 16 KiB по байтам (включая запросы без `Content-Length`) → `413 PAYLOAD_TOO_LARGE`.
- `Cache-Control: no-store` для `/api/*`, `/auth/*`, `/telegram/*`; ошибки без SQL, stack trace, токенов и PII; Worker не логирует тела, cookie и телефон.
- Middleware для будущих задач: `requireAuth` и `requireTaskOwnership`/`loadOwnedTask` (фильтр `WHERE id AND user_id`, 404 на чужую/несуществующую). CRUD не реализовывался — это TSK-005.
- Миграция `migrations/0002_auth_flows.sql`: `auth_flows`, `used_init_data` (с `exchange_id`), `auth_rate_limits`, индексы по `expires_at`/`window_start`; без DROP/ALTER/DELETE.

## 2. Закрытые замечания ревью

| Замечание | Исправление | Проверки |
|---|---|---|
| P1 · Погашение initData отдельно от проверки привязки и выдачи сессии (TSK-004, первый раунд) | Привязка проверяется до обмена; погашение и вставка сессии — один D1 batch с уникальным `exchange_id` и защищённой вставкой `INSERT ... SELECT` | Отказ непривязанному не расходует initData и обмен проходит после привязки; сбой вставки сессии откатывает маркер; 5 параллельных обменов → один 200 |
| P1 · Dev-cookie без Secure для любого HTTP origin | `isLocalDevelopmentOrigin` + отказ конфигурации для публичного HTTP | Публичный `http` APP_ORIGIN → 503, `auth_flows=0`; локальный HTTP → dev-cookie; HTTPS (включая `https://localhost`) → строгий `__Host-` + Secure |
| P2 · MIME по префиксу и чтение тела целиком в память | Точный `application/json` с параметрами и UTF-8 charset; потоковое чтение с лимитом 16 KiB | `+json`/`text/json`/`application/` → 400; `charset=iso-8859-1` → 400; 20 000 символов и потоковое тело без `Content-Length` → 413 |
| Открытое требование ARCHITECTURE §3 · лимит частоты входа | Fixed-window в D1: 10 попыток / 60 с по `SHA-256("auth-start:" + CF-Connecting-IP)`, проверка до обращения к провайдеру и до записи state, `429 RATE_LIMITED` + `Retry-After` | 11-я попытка → 429 без новой строки `auth_flows`; другой IP не ограничен; новое окно сбрасывает лимит; в D1 только хэш, без IP |
| P1 · Ошибка очистки после commit лишала клиента сессии (второй раунд) | Уборка истёкших записей вынесена в `bestEffortCleanup`: ошибка после успешной записи не прерывает выдачу cookie (`init-data.ts`, `session.ts`, `flows.ts`, `rate-limit.ts`) | С падающей очисткой: обмен initData → 200 + рабочая cookie + маркер и сессия в D1, повтор → 403; OIDC callback → 302 + рабочая cookie; start → 302 + cookie привязки; лимит → 302 |

## 3. Изменённые файлы

Auth-ядро (`src/worker/auth/`):

- `crypto.ts` — CSPRNG, SHA-256, HMAC, constant-time сравнение, base64url.
- `cookies.ts` — сериализация/разбор cookie, production/dev-политика, локальный HTTP.
- `config.ts` — env-настройки (`APP_ORIGIN`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `TELEGRAM_BOT_TOKEN`), валидация origin/issuer.
- `oidc.ts` — discovery, JWKS (кэш + refetch по unknown kid), проверка id_token, обмен code, PKCE S256.
- `flows.ts` — одноразовый state в D1, привязка к браузеру, nonce, TTL, return path.
- `identity.ts` — claims, связь `oidc_sub` + `telegram_id`, конфликты, обновление телефона, идемпотентность.
- `session.ts` — токены, хранение SHA-256, срок, поиск, отзыв, best-effort уборка.
- `init-data.ts` — HMAC initData, свежесть, атомарный обмен на сессию.
- `rate-limit.ts` — лимит попыток входа.
- `best-effort.ts` — вспомогательная уборка без влияния на результат.

HTTP-слой и маршруты:

- `src/worker/http/errors.ts` — формат ошибок API.md §3, коды `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`.
- `src/worker/http/request.ts` — точный MIME-тип и потоковое чтение тела с лимитом.
- `src/worker/routes/auth.ts` — start/callback/miniapp/me/logout.
- `src/worker/middleware/auth.ts`, `csrf.ts`, `ownership.ts`.
- `src/worker/app.ts` — подключение маршрутов, CSRF, инъекция зависимостей, 500 без деталей.
- `src/worker/env.ts`, `src/worker/types.ts`, `src/worker/deps.ts`.

Схема и конфигурация:

- `migrations/0002_auth_flows.sql` — новые таблицы и индексы.
- `.dev.vars.example` — placeholder-имена локальных настроек.

Тесты:

- `tests/auth-oidc.test.ts` (36), `tests/auth-miniapp.test.ts` (22), `tests/auth-session.test.ts` (16), `tests/auth-concurrency.test.ts` (6), `tests/auth-ownership.test.ts` (5), `tests/auth-rate-limit.test.ts` (6), `tests/migration-0002.test.ts` (6), `tests/health.test.ts` (7, обновлённая реакция `/auth/telegram/start`); регрессия TSK-002 без изменений — `tests/migration.test.ts` (5), `tests/validation.test.ts` (16).
- `tests/support/d1.ts` (D1 на `node:sqlite` с реальными миграциями и обёрткой сбоя), `tests/support/harness.ts`, `tests/support/oidc-provider.ts` (синтетический discovery/JWKS/token с проверкой PKCE), `tests/support/init-data.ts` (подписанный initData).

Документы Lead (Developer не изменял, изменения сохранены в рабочем дереве): `BACKLOG.md`, `CURRENT_TASK.md`, `REVIEW.md`. `TASK_REPORT.md` обновлён этим отчётом.

## 4. Проверки

### Независимый локальный прогон Lead (из `REVIEW.md`)

| Команда | Результат |
|---|---|
| `npm run typecheck` | PASS |
| `npm run lint` | PASS |
| `npm test` | 125/125 в 10 файлах |
| `npm run build` | PASS |
| `git diff --check` | PASS |

Вердикт Lead: **APPROVED** по локальному ревью, передан владельцу для приёмки. Проверка доработанной транзакции на локальном workerd в последнем раунде Lead самостоятельно не повторялась (в `REVIEW.md` это указано прямо).

### Фактический прогон Developer (после последней правки кода, `TASK_REPORT.md` изменён только документально)

| Команда | Результат |
|---|---|
| `npm run typecheck` | exit 0 (worker, web, node, tests) |
| `npm run lint` | exit 0 |
| `npm test` | 10 файлов, **125/125 PASS** |
| `npm run build` | exit 0 (`dist/taskboard/index.js` 88.32 kB, gzip 24.92 kB; клиент собран) |
| `git diff --check` | exit 0 |
| Целевые: `vitest run tests/auth-oidc.test.ts` | 36/36 PASS |
| Целевые: `vitest run tests/auth-miniapp.test.ts` | 22/22 PASS |
| Целевые: `vitest run tests/auth-session.test.ts` | 16/16 PASS |
| Целевые: `vitest run tests/auth-rate-limit.test.ts` | 6/6 PASS |
| Целевые: `vitest run tests/auth-concurrency.test.ts` | 6/6 PASS |
| Целевые: `vitest run tests/auth-ownership.test.ts` | 5/5 PASS |
| Целевые: `vitest run tests/migration-0002.test.ts` | 6/6 PASS |

### D1-проверки Developer (изолированные локальные БД, `--persist-to` во временный каталог)

| Проверка | Результат |
|---|---|
| `wrangler d1 migrations apply DB --local --persist-to <temp>` (чистая БД) | 0001 ✅, 0002 ✅; `d1 migrations list` → «No migrations to apply!» |
| Схема TSK-002 + данные → `--file migrations/0002_auth_flows.sql` | данные сохранены (`users=1, tasks=1, sessions=1`, `tasks.version=3`, `users.next_task_no=2`); созданы `auth_flows`, `used_init_data`, `auth_rate_limits` |
| `used_init_data` и `auth_flows`: PK-защита от повторной записи; `auth_rate_limits`: PK `(key_hash, window_start)` и upsert-счётчик | PASS в `tests/migration-0002.test.ts` |

### Проверки Developer на локальном workerd (реальный рантайм D1; Lead в последнем раунде их не повторял)

| Проверка | Результат |
|---|---|
| `INSERT ... ON CONFLICT DO NOTHING` дважды | `meta.changes` 1, затем 0 |
| Условный `UPDATE ... WHERE used_at IS NULL AND expires_at > ?` дважды | `meta.changes` 1, затем 0 |
| 10 параллельных HTTP-запросов с тем же INSERT | ровно один `{"changes":1}` |
| Batch «маркер + защищённая вставка сессии» | `marker=1, session=1`; повтор → `marker=0, session=0` |
| 10 параллельных batch с одним `data_hash` | ровно одна сессия |
| Отказ вставки сессии (нарушение FK) | batch откатился, погашение не сохранилось |
| Успешный batch, затем падающая уборка | `cleanupFailed=true`, но `marker=1, session=1` зафиксированы |

Временные каталоги и probe-Worker удалены; `.wrangler/state` владельца не изменялся.

## 5. Acceptance

- AC-03 → PASS локально на синтетических данных: первый вход, второй браузер/устройство, повторный вход, logout, expiry, смена телефона у того же ID, телефон не ключ авторизации, отказ передачи телефона без неполной записи, конфликт identity без объединения. Живой прогон — NOT RUN.
- AC-04 → PASS локально на синтетических данных: без auth, поддельный/чужой токен, неверные state/signature/issuer/audience/exp/iat/nonce, чужой и отсутствующий Origin, неверный MIME, превышение размера тела, forged/stale/replayed initData, защищённые cookie, no-store, отсутствие PII/секретов в ответах, лимит частоты. Проверка на реальном провайдере и клиентах — NOT RUN.
- Миграция 0002 на существующей схеме с данными и на чистой БД → PASS; повторный запуск файла отклоняется (миграции только вперёд).
- AC-02 и живые проверки — вне TSK-004, остаются в TSK-011.

## 6. Перенесено в TSK-011 (NOT RUN в TSK-004, не считать PASS)

- Реальный Telegram OIDC: выдача cookie и сохранение после перезагрузки на desktop/mobile/Telegram webview; отказ передачи телефона на реальном аккаунте; фактическое наличие и типы claims, живой `nonce`.
- Поведение cookie в Telegram webview (включая ограничения сторонних cookie) и на целевых клиентах; версии ОС, браузера и Telegram.
- Работа Mini App в реальном Telegram: свежий/повторный initData, сохранение сессии между открытиями.
- Production Cloudflare: реальная D1 (атомарность batch и `meta.changes` в production), лимит входа с настоящим `CF-Connecting-IP`, наблюдаемость best-effort уборки и `observability`.
- Настройка production-конфигурации (`APP_ORIGIN`, `OIDC_*`, `TELEGRAM_BOT_TOKEN`, redirect URI) и деплой — отдельное согласование владельца.

## 7. Риски и открытые решения

1. Значения лимита входа `10 / 60 с на IP` — константы в коде; изменение или вынесение в vars требует согласования production-конфигурации.
2. Лимит работает при наличии `cf-connecting-ip` (production за Cloudflare); без заголовка (локальная разработка) не применяется, чтобы не доверять подставному `X-Forwarded-For`.
3. `exchange_id` добавлен в ещё не применённую миграцию 0002; если она где-то уже применена, потребуется отдельная миграция.
4. Уборка служебных записей — best effort без логирования: при продолжительных ошибках потребуется диагностика при эксплуатации (observability в `wrangler.jsonc` выключена).
5. `auth_flows` хранит `nonce` и `code_verifier` до завершения flow (необходимы для обмена); `state` и browser binding — только хэши.
6. Лимит тела 16 KiB при `initData` ≤ 8192 символов — starter-значение.

## 8. Секреты и PII

- `.dev.vars` в рабочем дереве и в Git отсутствует; `.dev.vars.example` содержит только placeholder-имена.
- Поиск по `src/`, `tests/`, `migrations/` и `.dev.vars.example` не нашёл приватных ключей, токенов вида Bot API, `sk-`/`Bearer`-значений и длинных hex-секретов (совпадений 0; значения не выводились).
- Тесты используют синтетические данные: номер `+10000000000`/`+10000000001`, IP из документационных диапазонов, тестовые `test-*` настройки.
- В отчёт не включались реальные токены, телефоны, initData, cookie и идентификаторы аккаунтов.

## 9. Коммит (предложение; не выполнен)

Сообщение: `feat(tsk-004): implement Telegram auth with sessions and login rate limit`

Состав:

- `TASK_REPORT.md`
- `.dev.vars.example`
- `migrations/0002_auth_flows.sql`
- `src/worker/app.ts`, `src/worker/env.ts`, `src/worker/types.ts`, `src/worker/deps.ts`
- `src/worker/auth/{best-effort,config,cookies,crypto,flows,identity,init-data,oidc,rate-limit,session}.ts`
- `src/worker/http/{errors,request}.ts`
- `src/worker/middleware/{auth,csrf,ownership}.ts`
- `src/worker/routes/auth.ts`
- `tests/auth-{oidc,miniapp,session,concurrency,ownership,rate-limit}.test.ts`, `tests/migration-0002.test.ts`, `tests/health.test.ts`
- `tests/support/{d1,harness,init-data,oidc-provider}.ts`

Не включать без отдельного решения Lead/владельца: `BACKLOG.md`, `CURRENT_TASK.md`, `REVIEW.md` (документы Lead/Reviewer в рабочем дереве). Перед коммитом проверить `git diff --cached`; `git add -A` не использовать.

## 10. Передача

- Статус: `READY_FOR_OWNER_ACCEPTANCE`; локальный вердикт Lead — `APPROVED`, замечаний не осталось.
- Непроверенное помечено `NOT RUN`: живой Telegram/клиенты, production Cloudflare и D1, production-конфигурация.
- Next: Lead сверяет итоговый отчёт с diff, владелец принимает задачу и разрешает коммит.

## Usage

input / output / cached / cost — нет данных (счётчики среды недоступны).
