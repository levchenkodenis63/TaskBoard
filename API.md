# API v1 — предлагаемый контракт

Same-origin HTTPS, JSON UTF-8, `/api/v1`. Все task endpoints требуют серверную сессию. Без пользовательского user_id в запросах. Авторизация через cookie; ошибки не раскрывают чужие ID. Формат и ограничения согласовать при TSK-001 и зафиксировать до параллельной реализации.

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
  version: number;
  createdAt: string;   // UTC ISO 8601
  updatedAt: string;
}
interface Counts { BACKLOG: number; IN_PROGRESS: number; DONE: number }
interface TaskSnapshot { tasks: Task[]; counts: Counts }
```

Сервер — источник enum, schema validation общая для web и bot. Summary trim, 1–200 Unicode code points; Description 0–10 000; plain text, не HTML. Не обрезать молча. При создании отсутствующие description/status/priority заменяются `''`, BACKLOG, NORMAL. Не принимать неизвестные поля, null, неверный enum, client-supplied id/key/version (кроме версии в update/delete). Лимиты — предлагаемые, не новые пользовательские требования.

## 2. Routes

| Method | Path | Request / Result |
|---|---|---|
| GET | `/api/v1/health` | 200 `{ "ok": true }`; без данных инфраструктуры |
| GET | `/auth/telegram/start` | 302 в Telegram OIDC, optional allowlisted return path |
| GET | `/auth/telegram/callback` | Проверка code/state, обмен токена, cookie, redirect |
| POST | `/api/v1/auth/miniapp` | `{initData}` → 200 `{user:{id}}` + cookie; 403 если нет привязки |
| GET | `/api/v1/me` | 200 `{user:{id}}`, либо 401 |
| POST | `/api/v1/auth/logout` | 204, revoke session, clear cookie |
| GET | `/api/v1/tasks` | 200 TaskSnapshot всей личной доски |
| POST | `/api/v1/tasks` | CreateTask → 201 Task, Location `/api/v1/tasks/{id}` |
| GET | `/api/v1/tasks/{id}` | 200 Task или 404 |
| PATCH | `/api/v1/tasks/{id}` | `{version,...изменённые поля}` → 200 Task |
| DELETE | `/api/v1/tasks/{id}` | `If-Match: "<version>"` → 204 |
| POST | `/telegram/webhook` | Telegram Update + secret header; 200 после обработки/дедупликации |

GET snapshot возвращает все задачи пользователя с согласованными общими счётчиками. MVP без API pagination для небольшой персональной доски; поиск локально по snapshot с Unicode case folding (включая кириллицу). Не вводить тихий лимит, скрывающий задачи. При значительном росте объёма Lead предложит пагинацию/серверный поиск отдельно. Порядок как в ARCHITECTURE. PATCH принимает хотя бы одно редактируемое поле; version увеличивается только при успешной записи. DELETE требует актуальную версию. 404 и для чужой задачи, и для несуществующей. Version check атомарен. Повтор PATCH после сетевой ошибки: перечитать и сверить состояние, не перезаписывать вслепую.

### Примеры

```http
POST /api/v1/tasks
Content-Type: application/json

{"summary":"Позвонить клиенту"}
```

```json
{"id":"2e4eeb43-fc14-4d68-bc14-f1767f91d370","key":"TSK-001","summary":"Позвонить клиенту","description":"","status":"BACKLOG","priority":"NORMAL","version":1,"createdAt":"2026-12-08T12:00:00Z","updatedAt":"2026-12-08T12:00:00Z"}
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
| 409 | VERSION_CONFLICT / IDENTITY_CONFLICT |
| 413 | PAYLOAD_TOO_LARGE |
| 429 | RATE_LIMITED (Retry-After если известен) |
| 500/503 | INTERNAL_ERROR / TEMPORARILY_UNAVAILABLE |

Не возвращать SQL, stack trace, токены. Для 409 клиент перечитывает задачу, сохраняет введённый текст до явного решения. Для POST повтор по сети не выполнять автоматически без идемпотентного ключа; предусмотреть защиту от двойного клика. 401 очищает приватное состояние, предлагает вход.

## 4. Bot contract

Только private chat. `/start` — onboarding или меню; `/help` — краткие правила; меню «Новая задача», «Мои задачи», «В работе», «Открыть доску». «Мои задачи» — выбор статуса, список по приоритетам (постранично/кнопки, не одна длинная простыня). Текст вне явного режима редактирования создаёт BACKLOG/NORMAL. После создания подтверждение с TSK-key, inline buttons «В работу», «Выполнено», «Приоритет», «Редактировать», «Открыть задачу». В DONE — «Вернуть в работу». Редактирование через явный выбор поля с `/cancel`, завершением и таймаутом (предложение 10 минут); сообщение после выхода из режима снова создаёт задачу. Команды и кнопки меню не создавать как задачи. Unsupported media — подсказать текстовый ввод. Удаление через веб/мини-приложение; отдельная бот-кнопка удаления не обязательна. Бот использует TaskService, актуализирует задачу по owner и версии callback, отвечает на callback_query; stale-кнопки безопасно обновляет. Ссылки `/tasks/{id}` открывают редактор после auth, без токена в ссылке. Бот до привязки телефона даёт ссылку на вход и не создаёт задачу молча.
