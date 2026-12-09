Task: TSK-005 | Role: Developer | Model: DeepSeek Pro Native High (Economy Developer)
Base commit: a9df0e9a917996bc4548cf26603434c99ec0a4bb
Status: READY_FOR_REVIEW

## 1. Итог

Backend CRUD TSK-005 реализован и прошёл полный локальный gate. Все замечания повторного ревью закрыты в согласованной для MVP редакции.

### R1–R5

- **R1 — PASS.** `tests/health.test.ts`: путь неизвестного маршрута заменён на `/api/v1/unknown`; JSON 404 и отсутствие SPA fallback сохранены.
- **R2 — PASS.** `src/shared/unicode-case-fold.ts` содержит полную таблицу CaseFolding-16.0.0.txt (C + F). `projectNameKey` и поиск используют единый `foldCase`. Проверены `ΟΣ/οσ`, многосимвольный `İ/i̇`, `Straße/STRASSE`, `Ё/Ё`, NBSP; поиск находит варианты и скрытый DONE.
- **R3 — PASS.** `zonedMidnightIso` находит местную полночь итерацией `T = base − offset(T)` и учитывает смену смещения. Границы, история и сортировка сравнивают моменты через `Date.parse`, поэтому `Z` и `.000Z` — один момент.
- **R4 — PASS для MVP.** Доска/история без поиска читаются ограниченной выборкой `LIMIT ?` с keyset-курсором по статусу/приоритету/нормализованному времени/`task_no`. Агрегаты и страница/поисковая проекция выполняются одним атомарным `db.batch`. Поиск также использует keyset-курсор и согласованный batch, но для MVP читает проекцию задач и фильтрует в JS полным Unicode folding. Оптимизация ограниченного чтения поиска из БД перенесена в **TSK-013** после MVP; поисковая миграция `0005_search_folded.sql` по решению владельца не добавляется.
- **R5 — PASS.** `createTask` возвращает DTO из `INSERT ... RETURNING task_no` внутри batch; `updateTask` и `updateProject` возвращают DTO из `UPDATE ... RETURNING`. Добавлены тесты, где строка удаляется на втором подключении сразу после записи.

### Согласованность выдачи

`listTasks` использует `db.batch([aggregate, page])` / `db.batch([aggregate, search projection])`. D1 выполняет batch как одну SQLite-транзакцию, поэтому counts/groupCounts/hiddenDone, matched и страница берутся из одного снимка. Тест `согласованность выдачи при конкурентном изменении` покрывает параллельный create во время выдачи.

## 2. Изменённые файлы

- `migrations/0003_projects.sql`, `migrations/0004_completed_at.sql` — проекты и completed_at/backfill.
- `src/shared/{dto,validation,index,projects}.ts`, `src/shared/unicode-case-fold.ts` — типы, валидация, полный Unicode folding.
- `src/worker/app.ts`, `src/worker/routes/{tasks,projects}.ts`, `src/worker/services/{tasks,projects}.ts` — регистрация и CRUD/выдача.
- `tests/support/{d1,harness}.ts`, `tests/health.test.ts`, `tests/validation.test.ts` и новые `tests/{migration-0003,migration-0004,tasks-crud,projects-crud,tasks-list,tasks-concurrency,projects-concurrency}.test.ts`.
- `TASK_REPORT.md`.

Незакоммиченные изменения документации Lead и `REVIEW.md` не тронуты.

## 3. Фактические результаты проверок

Последний независимый прогон: 191/191 тестов, успешные typecheck, lint и build. После этого прогона код не менялся — правки ограничены `TASK_REPORT.md`.

- `npm run typecheck` → **PASS**.
- `npm run lint` → **PASS**.
- `npm test` → **191 passed / 191, 17 файлов**.
- `npm run build` → **PASS** (worker 53 modules; client 17 modules).
- `git diff --check` → **PASS**.

Целевые тесты выдачи: `npx vitest run tests/tasks-list.test.ts tests/tasks-concurrency.test.ts tests/tasks-crud.test.ts tests/projects-crud.test.ts tests/projects-concurrency.test.ts` → **58 passed / 58**.

## 4. Ограничение тестов конкурентности на SQLite

Настоящая параллельность live D1/workerd не подтверждена. В `node:sqlite` batch выполняется синхронно на одной JS-машине, поэтому конкурентные сценарии проверены как сериализация двух подключений к файловой БД, а не как реальные параллельные транзакции D1. Атомарность/откат batch и порядок результатов покрыты; live workerd/D1 остаётся вне этого прогона.

## 5. Критерии приёмки

- AC-05, AC-06, AC-05P, AC-06D, AC-07P, AC-08P, AC-08H, AC-08M — **PASS**.
- AC-07 (бот/Mini App) — **NOT RUN** (вне scope TSK-005).
- AC-UI-PH — **NOT RUN** (клиентские экраны, TSK-006+).

## 6. Использование

Модель: DeepSeek Pro Native High (Economy Developer). Счётчики токенов и стоимость средой не предоставлены — **нет данных**.

## 7. Next

Передать на финальную приёмку. Коммит, push и deploy требуют отдельного согласования владельца. `REVIEW.md` обновляет Reviewer; статус `DONE` в backlog — после приёмки владельцем.

## 8. Commit proposal (не выполнен без согласования)

`feat(tsk-005): implement tasks and projects CRUD with migrations`
