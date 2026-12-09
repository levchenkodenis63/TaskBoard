# TaskBoard — backlog разработки

Это backlog для разработчиков, не реальные задачи будущих пользователей. ID не менять. Статусы: BACKLOG, IN_PROGRESS, DONE. Активная задача определяется CURRENT_TASK.md; наличие строки не разрешает работу. Приоритеты BLOCKER, CRITICAL, MAJOR, NORMAL, LOW.

| ID | Приоритет | Статус | Роль | Зависимости | Цель / результат | Приёмка |
|---|---|---|---|---|---|---|
| TSK-001 | BLOCKER | DONE | Lead | — | Ревью стартовой документации, проверка стека и контракта, узкий handoff bootstrap/auth spike | AC-00 |
| TSK-002 | BLOCKER | DONE | Developer | 001 | Scaffold Worker + SPA, shared types, локальная D1, миграции, scripts, health, test harness | AC-01 |
| TSK-003 | BLOCKER | DONE | Developer/Lead | 002 | Auth spike: Telegram OIDC phone, связь OIDC/Bot ID, Mini App initData, cookies на клиентах. Проверить фактические OIDC claims (`id` vs `sub`, `phone_number`, `phone_number_verified`) и поддержку `nonce`. Отдельное решение о доступе к тестовому облаку | AC-02 |
| TSK-004 | CRITICAL | DONE | Developer | 003 | Auth implementation, user mapping, sessions, logout, CSRF, ownership middleware | AC-03, AC-04 |
| TSK-005 | CRITICAL | BACKLOG | Developer | 002,004 | TaskService + CRUD API, per-user numbering, validation, version conflicts, isolation | AC-05–08 |
| TSK-006 | MAJOR | BACKLOG | Developer | 005 | React board, карточки, группировка, счётчики, сворачивание, DnD, accessible status menu | AC-09–11 |
| TSK-007 | MAJOR | BACKLOG | Developer | 006 | Compact View по референсу, quick create, editor, поиск, темы, adaptive layout | AC-12–15 |
| TSK-008 | CRITICAL | BACKLOG | Developer | 004,005 | Bot webhook, onboarding, быстрый ввод, меню, callbacks, редактирование, idempotency | AC-16–18 |
| TSK-009 | MAJOR | BACKLOG | Developer | 003,004,007,008 | Mini App, общий frontend, безопасная привязка, deep links | AC-19 |
| TSK-010 | MAJOR | BACKLOG | Developer | 007,009 | PWA, install, public shell cache, offline state, sync/focus/poll, session cleanup | AC-20–22 |
| TSK-011 | CRITICAL | BACKLOG | QA + Lead | 005–010 | Сквозные, security и regression tests; независимое review | AC-23, AC-24 и все применимые AC |
| TSK-012 | CRITICAL | BACKLOG | Lead + Owner | 011 | Production deployment (только по разрешению), runbook, smoke tests, финальная приёмка | AC-25, AC-26 |

## Порядок исполнения

TSK-001 и TSK-002 завершены. Владелец принял TSK-002 после двух независимых ревью: AC-01 PASS, 28/28 тестов, коммит `1acc481`. TSK-003 закрыта владельцем с переносом части живых проверок AC-02 на развёрнутое приложение. TSK-004 принята владельцем после локального ревью. Живые проверки остаются в TSK-011. Auth spike стоит раньше UI, чтобы не обнаружить несовместимость login после разработки. После 005 UI и бот логически независимы, но по умолчанию выполнять последовательно, чтобы не раздувать контекст/расходы. Параллельность — только с выделенными путями и согласованием владельца. Диапазоны ID в зависимостях включительны. Lead уточняет критерии и allowed files для каждого задания.

## Блокеры и дефекты

TSK-003 / AC-02: владелец принял исключение для закрытия spike. На развёрнутом тестовом приложении повторить и зафиксировать cookie desktop после перезагрузки, отказ передачи телефона, наличие и типы claims и версии клиентов; проверить остальные целевые desktop/mobile/Telegram клиенты. Выполнить в TSK-011 на тестовом или preview-стенде до production; если такой среды нет — отдельно согласовать последовательность с владельцем. AC-02 до фактической проверки остаётся PARTIAL, не PASS. Дополнительно проверить доступность Cloudflare и Telegram для целевых пользователей. Любая блокирующая проблема фиксируется как `ID / priority / status / симптом / ожидаемое / шаги / критерий / зависимость`. Не начинать автоматически.

## Кандидаты вне MVP — не начинать

Полноценная offline запись; ручной вход по номеру с OTP/SMS; синхронизация UI-настроек между устройствами; командная работа; дедлайны; импорт/экспорт; push notifications. Никаких задач разработки по этим идеям без пересогласования продукта.
