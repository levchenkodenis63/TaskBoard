# TSK-003 — изолированный auth spike

Изолированный стенд для проверки security-контракта Telegram OIDC и Mini App.
В репозитории нет тестового бота, реальных ключей, телефонов, ID, cookie или
HTTPS-origin. Все RSA-ключи и bot token в тестах создаются/заданы только для
локальных проверок.

## Границы

- Проверяются PKCE S256, одноразовый state с привязкой к браузеру,
  RS256/JWKS, issuer/audience/expiry/nonce, HMAC initData, свежесть
  `auth_date`, защита от повторного обмена, правила связи
  `id`/`from.id`/`user.id`, флаги session cookie.
- `src/server.ts` — минимальный запускаемый стенд на Node HTTP. Для реального
  Telegram его нужно опубликовать через согласованный HTTPS reverse proxy/tunnel.
  Стенд не создаёт облачные ресурсы, не деплоится и не меняет основной Worker
  или SPA.
- In-memory stores нужны только для стенда. В production одноразовость
  state/initData должна обеспечиваться атомарной уникальной записью в БД, а не
  памятью процесса.
- Стенд рассчитан на один тестовый аккаунт. Реальные OIDC/Mini App/клиентские
  проверки — `NOT RUN` до выдачи тестового бота и HTTPS-origin владельцем.

## Синтетические проверки

Из корня репозитория, существующие зависимости:

```sh
npx tsc -p spikes/tsk-003/tsconfig.json
npx vitest run --config spikes/tsk-003/vitest.config.ts
```

Сквозной тест стенда использует подставного OIDC-провайдера:
`npx vitest run --config spikes/tsk-003/vitest.config.ts -t "TSK-003 runnable stand"`.

Точечные группы:

```sh
npx vitest run --config spikes/tsk-003/vitest.config.ts -t "OIDC id_token: негативные сценарии"
npx vitest run --config spikes/tsk-003/vitest.config.ts -t "OIDC state и PKCE S256"
npx vitest run --config spikes/tsk-003/vitest.config.ts -t "Telegram initData: негативные сценарии"
npx vitest run --config spikes/tsk-003/vitest.config.ts -t "Telegram initData: защита от повторного обмена"
npx vitest run --config spikes/tsk-003/vitest.config.ts -t "Связь идентификаторов"
npx vitest run --config spikes/tsk-003/vitest.config.ts -t "Сессия и cookie"
```

Проверка мобильной читаемости в светлой и тёмной темах на ширине 390 px:

```sh
node --experimental-transform-types spikes/tsk-003/scripts/mobile-check.mjs
# при необходимости: CHROME_BIN='/path/to/chrome' ...
```

Скрипт поднимает стенд с подставным провайдером, открывает главную, `/miniapp` и
`/auth/result` в headless Chrome с mobile-эмуляцией 390×844, печатает computed
стили и контраст, сохраняет скриншоты в `/tmp/tsk003-<page>-<theme>.png`.
Проверяются viewport, 17px, контраст ≥4.5, кнопка ≥48px, отсутствие
горизонтального overflow, `pre-wrap`, статусы и различие тем; при нарушении
скрипт завершается ошибкой. Нужен установленный Chrome; по умолчанию
используется macOS-путь.

## Запуск стенда

Для повторного живого прогона на этом Mac можно запустить из корня проекта:

```sh
python3 spikes/tsk-003/scripts/start-tunnel.py
```

Скрипт создаёт временный HTTPS-туннель localhost.run, показывает адреса для
BotFather и запрашивает токен тестового бота и Client Secret без отображения
вводимых символов. Если у бота уже настроен webhook, скрипт спросит перед его
заменой. Оставьте терминал открытым на время проверки. При повторном запуске
адрес может измениться, а сессии и привязки стенда сбрасываются.
`python3 spikes/tsk-003/scripts/start-tunnel.py --check` проверяет только туннель
и завершает его, не подключая бота.

Секреты задаются только в локальной защищённой среде и не попадают в Git,
чат или отчёт. Пример имён без значений:

```sh
export PUBLIC_ORIGIN='https://<тестовый-https-origin>'
export TELEGRAM_OIDC_CLIENT_ID='<client id>'
export TELEGRAM_OIDC_CLIENT_SECRET='<client secret>'
export TELEGRAM_BOT_TOKEN='<test bot token>'
export TELEGRAM_WEBHOOK_SECRET='<webhook secret>'
# Необязательно:
# export OIDC_DISCOVERY_URL='https://oauth.telegram.org/.well-known/openid-configuration'
# export HOST='127.0.0.1'
# export PORT='8788'

node --experimental-transform-types spikes/tsk-003/src/server.ts
```

`PUBLIC_ORIGIN` должен быть точным HTTPS-origin без path/query. Callback:
`${PUBLIC_ORIGIN}/auth/callback`; тестовая Mini App: `${PUBLIC_ORIGIN}/miniapp`.
Этот origin/callback/Mini App регистрируются в BotFather. Наружу стенд
публикуется только через HTTPS reverse proxy/tunnel владельца.

Маршруты:

- `GET /health` — проверка процесса.
- `GET /auth/start` — state + nonce + PKCE S256, redirect на OIDC. Nonce всегда
  отправляется и сохраняется в записи state; callback требует его возврата.
  Поддерживается только локальный `?returnTo=/miniapp` или `/`.
- `GET /auth/callback` — серверный обмен code, загрузка JWKS, проверка
  подписи/issuer/audience/expiry/nonce, телефона и связи ID. Результат проверки
  claims показывается без значений; `__Host-taskboard` выдаётся только при
  успешной привязке.
- `GET /auth/result` — отчёт текущей попытки: наличие/тип `id`, `sub`,
  `phone_number`, `phone_number_verified`, результат verified и nonce, признак
  выдачи сессии и код причины отказа. Токен, телефон и ID не выводятся.
- `POST /telegram/webhook` — принимает только private chat, проверяет
  `X-Telegram-Bot-Api-Secret-Token`, запоминает Bot API `from.id` для
  соответствующего аккаунта.
- `GET /miniapp` — адаптивная тестовая Mini App: при открытии/перезагрузке сразу
  проверяет `/me`, показывает читаемое состояние cookie и только по крупной
  кнопке обменивает `Telegram.WebApp.initData`. SDK загружается асинхронно и не
  блокирует проверку сессии. Для непривязанного пользователя переходит на OIDC
  с возвратом в `/miniapp`.
- `POST /api/miniapp/session` — HMAC/`auth_date`, replay guard, проверка уже
  привязанного `telegram_id`, выдача обычной cookie-сессии. Для непривязанного
  аккаунта возвращает `loginUrl`, сессию не выдаёт.
- `GET /me` — проверяет cookie на следующем запросе и после перезагрузки.
- `GET /api/identity/compare` — только для авторизованной сессии и только для
  её собственного `telegram_id`; возвращает `oidcPresent`, `botApiPresent`,
  `miniAppPresent` и pairwise-булевы сравнения без вывода самих ID.

Webhook указывает на `${PUBLIC_ORIGIN}/telegram/webhook`, secret header —
`TELEGRAM_WEBHOOK_SECRET`. Первый вход: открыть `/miniapp`, получить
`telegram_account_not_linked`, перейти по `loginUrl`, завершить OIDC, вернуться
в Mini App, проверить `/me`, затем обменять свежий подписанный initData.
Сравнение ID изолировано по аккаунту: `/api/identity/compare` с cookie аккаунта
показывает только его события. `allMatch: true` подтверждает совпадение трёх ID;
значения ID в интерфейсе и логах не выводятся.

Если живой manual flow не вернёт `nonce`, стенд отклонит вход и это станет
`NEEDS_DECISION`: отключать проверку в callback нельзя. Правило приёмки должен
согласовать владелец.

## Что покрыто синтетикой

| Блок | Проверка |
|---|---|
| OIDC id_token | Валидный RS256; неверная подпись; неизвестный `kid`; неверный `alg`; issuer; audience строкой или массивом из одного целевого `client_id` (лишние получатели и неверные типы отклоняются); обязательный числовой `iat`; expiry; nonce; отсутствие `sub`; повреждённый JWT |
| OIDC flow | Authorization Code + PKCE S256; `state`, `nonce`, `scope`; запрет `code_verifier`/`client_secret` в URL; state привязан к браузеру; неверный/повторный/истёкший state; отсутствие/несовпадение nonce; ошибка обмена кода |
| initData | HMAC по Bot API; подмена `user`; просроченный/будущий `auth_date`; отсутствие/формат `hash`; отсутствие/неверный `user`; дубли полей; повторный обмен, в том числе с перестановкой query-полей |
| Идентификаторы | Подтверждённый телефон; отказ без телефона/verified; `id` не заменяется на `sub`; сравнение с Bot API `from.id` и initData `user.id`; конфликт существующих связей; телефон не является ключом объединения |
| Cookie/session | `__Host-` cookie: `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, без `Domain`; cookie на следующем запросе и после перезагрузки; отдельные сессии; expiry; logout |
| Сквозной стенд | `OIDC start → callback → report → cookie → webhook → initData → compare`; отчёт claims без значений; отсутствие nonce в callback; replay initData; первый вход не привязанного пользователя и возврат в Mini App; изоляция сравнения двух аккаунтов |

## Живой прогон: что требуется

1. Владелец подтверждает отдельного тестового бота, HTTPS-origin, точный
   callback и URL Mini App; регистрирует origin/callback/Mini App в BotFather.
2. `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OIDC_CLIENT_ID`,
   `TELEGRAM_OIDC_CLIENT_SECRET` и `TELEGRAM_WEBHOOK_SECRET` передаются только
   локальным защищённым способом, не в Git, чат, README или отчёт.
3. Для реального OIDC нужен HTTPS-адрес с серверным callback. Стенд не создаёт
   облачные ресурсы и не деплоится.
4. Владелец выбирает тестовый аккаунт и устройства, проходит согласие и отказ
   от телефона, открывает бота и Mini App. В отчёт попадают только обезличенные
   результаты.

## Ручная матрица на живом прогоне

Заполняется после выдачи доступа; сейчас `NOT RUN`:

- OIDC: наличие/тип `id`, `sub`, `phone_number`, `phone_number_verified`;
  результат verified; совпадение отправленного и возвращённого `nonce`;
  повтор при отказе передать телефон.
- Связь: `id` из подписанного токена = Bot API `from.id` = initData `user.id`
  на одном тестовом аккаунте (через `/api/identity/compare`).
- Первый вход: непривязанный пользователь → OIDC → возврат; затем свежий
  подписанный initData → тестовая сессия; повторная отправка отклонена;
  перезагрузка использует cookie, а не повторный обмен initData.
- Клиенты: desktop web, mobile web, Telegram Mini App с ОС/версией клиента;
  получение защищённой cookie на следующем запросе и после перезагрузки;
  возврат из системного браузера в webview и доступ к связанной учётной записи.

## Файлы

- `src/oidc.ts` — PKCE/state/id_token validation.
- `src/telegram.ts` — initData HMAC, freshness, replay guard.
- `src/identity.ts` — phone/ID policy и защита от автоматического объединения.
- `src/session.ts` — session token, cookie, expiry, revoke.
- `src/stand.ts` — runnable HTTP-стенд: OIDC, callback, JWKS, Mini App, webhook, compare.
- `src/server.ts` — env-конфигурация и запуск Node HTTP-сервера.
- `scripts/mobile-check.mjs` — mobile-эмуляция 390×844, светлая/тёмная темы, computed styles, скриншоты.
- `tests/*.test.ts` — синтетическая матрица и сквозной тест стенда.
