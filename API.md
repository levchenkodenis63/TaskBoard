# API v1 — предлагаемый контракт

Same-origin HTTPS, JSON UTF-8, `/api/v1`. Все endpoints задач и проектов требуют серверную сессию. Без пользовательского user_id в запросах. Авторизация через cookie; ошибки не раскрывают чужие ID. Формат и ограничения согласовать при TSK-001 и зафиксировать до параллельной реализации.

## 1. Типы

```ts
type Status = 'BACKLOG' | 'IN_PROGRESS' | 'DONE';
type Priority = 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'NORMAL' | 'LOW';
interface Task {
  id: string;          // UUID, opaque
  key: string;         // TSK-001
  summary: string;
  description: string;
  status: Status;
  priority: Priority;
  projectId: string | null;
  completedAt: string | null; // UTC, только для DONE
  version: number;
  createdAt: string;   // UTC ISO 8601
  updatedAt: string;
}
interface Counts { BACKLOG: number; IN_PROGRESS: number; DONE: number }
interface Project { id: string; name: string; color: string; version: number }
interface TaskSnapshot { tasks: Task[]; counts: Counts; groupCounts: Record<Status, Record<Priority, number>>; hiddenDone: number; matched: number; nextCursor: string | null }
```

Сервер — источник enum, schema validation общая для web и bot. Summary trim, 1–200 Unicode code points; Description 0–10 000; plain text, не HTML. Не обрезать молча. При создании отсутствующие description/status/priority заменяются `''`, BACKLOG, NORMAL. Не принимать неизвестные поля, null (исключение — projectId), неверный enum, client-supplied id/key/version (кроме версии в update/delete). Лимиты — предлагаемые, не новые пользовательские требования.

## 2. Routes

| Method | Path | Request / Result |
|---|---|---|
| GET | `/api/v1/health` | 200 `{ "ok": true }`; без данных инфраструктуры |
| GET | `/auth/telegram/start` | 302 в Telegram OIDC, optional allowlisted return path |
| GET | `/auth/telegram/callback` | Проверка code/state, обмен токена, cookie, redirect |
| POST | `/api/v1/auth/miniapp` | Существующий контракт TSK-004. `{initData}` → 200 `{user:{id}}` + cookie, 403 без привязки. Сценарии безопасности проверяются в TSK-011 |
| GET | `/api/v1/me` | 200 `{user:{id}}`, либо 401 |
| POST | `/api/v1/auth/logout` | 204, revoke session, clear cookie |
| GET | `/api/v1/tasks` | 200 TaskSnapshot, первая или следующая порция |
| POST | `/api/v1/tasks` | CreateTask → 201 Task, Location `/api/v1/tasks/{id}` |
| GET | `/api/v1/tasks/{id}` | 200 Task или 404 |
| PATCH | `/api/v1/tasks/{id}` | `{version,...изменённые поля}` → 200 Task |
| DELETE | `/api/v1/tasks/{id}` | `If-Match: "<version>"` → 204 |
| GET | `/api/v1/projects` | 200 `{projects: Project[]}`, только свои |
| POST | `/api/v1/projects` | `{name,color?}` → 201 Project + Location |
| GET | `/api/v1/projects/{id}` | 200 Project |
| PATCH | `/api/v1/projects/{id}` | `{version,name?,color?}` → 200 Project, минимум одно изменение |
| DELETE | `/api/v1/projects/{id}` | If-Match как у задачи → 204, задачи сохранены |
| POST | `/telegram/webhook` | Telegram Update + secret header; 200 после обработки/дедупликации |

Ответы под `/api`, `/auth` и `/telegram` передаются с `Cache-Control: no-store`. HTTPS-ссылки бота открывают существующий Web, в том числе внутри Telegram на поддерживаемых клиентах. Фактический клиентский путь входа и отдельный серверный обмен `initData` проверяются в TSK-011.

**Проекты и задачи.** Имя проекта после NFKC, удаления крайних и свёртки внутренних последовательностей Unicode White_Space в один пробел содержит 1–80 кодовых точек. Отображать с исходным регистром. Ключ уникальности — полное Unicode default case folding и NFC для этого имени (например, Straße/STRASSE и Ё/Ё). SQLite NOCASE недостаточен. Дубликат при создании/переименовании → 409 PROJECT_NAME_CONFLICT. Цвет — #RRGGBB, при создании без цвета сервер назначает цвет из палитры прототипа. Версии задач и проектов — положительные целые, старт 1. Для POST/PATCH задачи projectId — UUID своего проекта либо null. Отсутствие поля при POST означает «без проекта», при PATCH оставляет связь. Чужой или отсутствующий проект → 404 без записи. completedAt и владелец задаются только сервером. При входе в DONE (включая создание) completedAt = время операции, при выходе null, правка внутри DONE сохраняет дату.

**Параметры GET /tasks** (технический контракт на согласование в TSK-005):

| Параметр | Значение |
|---|---|
| projectId | пропуск — все личные, none — без проекта, UUID — только свой проект (иначе 404) |
| period | today / 7d (по умолчанию) / 30d / all. Для today параметр tz — IANA-зона клиента, по умолчанию UTC. От локальной полуночи до времени запроса. Для 7d/30d — последние 7/30 × 24 часа, нижняя граница включена |
| view | board (по умолчанию) — активные и DONE периода; history — только DONE старше периода, для all история пуста |
| q | Непустой текст ищется как буквальная подстрока по summary, description, key и названию проекта с Unicode folding и нормализацией. При поиске board включает совпадения всех дат. Не совмещать q с history |
| limit, cursor | Размер страницы 1–100, по умолчанию 50. Непрозрачный курсор продолжает тот же запрос |

counts — количества по выбранному проекту до поиска и пагинации, DONE только за период. groupCounts — те же количества по приоритетам внутри каждого статуса, включая нули для пустых групп. hiddenDone — остальные DONE этого проекта. matched — полное число задач текущей выборки с учётом view и q до пагинации. Страница возвращает nextCursor либо null в конце. Сортировка по статусам BACKLOG → IN_PROGRESS → DONE, далее по ARCHITECTURE §2, с уникальным task_no в конце. Курсор фиксирует момент расчёта периода, фильтры и последнюю позицию сортировки, не даёт прав доступа. Недопустимые параметры, неверная зона, повреждённый или несовместимый курсор → 400. При неизменных данных страницы не пересекаются и не теряют строки. После конкурентной правки клиент обновляет выборку с начала, межстраничный исторический снимок не гарантируется.

PATCH принимает хотя бы одно редактируемое поле; version увеличивается только при успешной записи. DELETE требует актуальную версию. Для всех небезопасных методов, включая DELETE без тела, передавать same-origin Origin и Content-Type: application/json согласно действующей защите. 404 и для чужой задачи, и для несуществующей. Version check атомарен. Повтор PATCH после сетевой ошибки: перечитать и сверить состояние, не перезаписывать вслепую.

### Добавочная привязка запроса к пользователю (TSK-010)

Новая оболочка PWA отправляет необязательный заголовок `X-Taskboard-Expected-User: <users.id>` вместе с cookie-сессией. Сервер сверяет его с уже проверенной сессией и при расхождении отвечает `401 UNAUTHENTICATED` с сообщением «Сессия изменилась»: данные не отдаются, cookie нового владельца не отзывается. Это закрывает гонку позднего ответа после смены cookie в соседней вкладке — прежний клиент скрывает приватный снимок и начинает вход заново.

Заголовок не является полномочием: cookie, server-side owner и CSRF остаются единственным источником доступа. Клиентам без заголовка ничего менять не нужно, их ответы не отличаются. Пустое значение и значение длиннее 64 символов игнорируются.

### Примеры

```http
POST /api/v1/tasks
Content-Type: application/json

{"summary":"Позвонить клиенту"}
```

```json
{"id":"2e4eeb43-fc14-4d68-bc14-f1767f91d370","key":"TSK-001","summary":"Позвонить клиенту","description":"","status":"BACKLOG","priority":"NORMAL","projectId":null,"completedAt":null,"version":1,"createdAt":"2026-12-08T12:00:00Z","updatedAt":"2026-12-08T12:00:00Z"}
```

```http
PATCH /api/v1/tasks/2e4eeb43-fc14-4d68-bc14-f1767f91d370
Content-Type: application/json

{"status":"IN_PROGRESS","version":1}
```

## 3. Errors

```json
{"error":{"code":"VALIDATION_ERROR","message":"Некорректные поля","fields":{"summary":"Обязательное поле"}}}
```

| HTTP | Code |
|---|---|
| 400 | VALIDATION_ERROR / INVALID_REQUEST |
| 401 | UNAUTHENTICATED |
| 403 | FORBIDDEN / PHONE_LINK_REQUIRED / CSRF_FAILED |
| 404 | NOT_FOUND |
| 409 | VERSION_CONFLICT / PROJECT_NAME_CONFLICT / IDENTITY_CONFLICT |
| 413 | PAYLOAD_TOO_LARGE |
| 429 | RATE_LIMITED (Retry-After если известен) |
| 500/503 | INTERNAL_ERROR / TEMPORARILY_UNAVAILABLE |

Не возвращать SQL, stack trace, токены. Для 409 клиент перечитывает задачу, сохраняет введённый текст до явного решения. Для POST повтор по сети не выполнять автоматически без идемпотентного ключа; предусмотреть защиту от двойного клика. 401 очищает приватное состояние, предлагает вход.

## 4. Bot contract

Только private chat. `/start` — onboarding или меню; `/help` — краткие правила; меню «Новая задача», «Мои задачи», «В работе», «Открыть доску». «Мои задачи» — выбор статуса, список по приоритетам (постранично/кнопки, не одна длинная простыня). Текст вне явного режима редактирования создаёт BACKLOG/NORMAL. После создания подтверждение с TSK-key, inline buttons «В работу», «Выполнено», «Приоритет», «Редактировать», «Открыть задачу». В DONE — «Вернуть в работу». Редактирование через явный выбор поля с `/cancel`, завершением и таймаутом (предложение 10 минут); сообщение после выхода из режима снова создаёт задачу. Команды и кнопки меню не создавать как задачи. Unsupported media — подсказать текстовый ввод. Удаление через веб, в том числе при открытии внутри Telegram; отдельная бот-кнопка удаления не обязательна. Бот использует TaskService, актуализирует задачу по owner и версии callback, отвечает на callback_query; stale-кнопки безопасно обновляет. Ссылки `/tasks/{id}` открывают редактор после auth, без токена в ссылке. Бот до привязки телефона даёт ссылку на вход и не создаёт задачу молча.
