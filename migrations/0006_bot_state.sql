-- TaskBoard: технические данные Telegram-бота (TSK-008, API.md §4).
-- Миграция только вперёд; 0001–0005 не изменяются, пользовательские сущности
-- (users/tasks/projects/sessions) и их индексы не затрагиваются.
--
-- bot_state.version/updated_at — ожидаемая версия задачи в текстовом режиме:
-- без неё правка Summary/Description, начатая до изменения задачи в Web,
-- не может быть отклонена атомарно по owner/version.
--
-- bot_project_actions — короткий непрозрачный идентификатор кнопки проекта:
-- владелец, задача, действие, проект и ожидаемая версия живут на сервере,
-- в callback_data уходит только токен (≤64 байта), а срок действия проверяется
-- при нажатии. Кнопка из старого меню не меняет задачу и истекает.
--
-- bot_list_cursors — продолжение списка задач по последней строке сортировки:
-- фильтр статуса, период DONE с моментом расчёта, приоритет, время сортировки и
-- номер задачи хранятся на сервере, поэтому жёсткого предела смещения нет.

ALTER TABLE bot_state ADD COLUMN version INTEGER;

ALTER TABLE bot_state ADD COLUMN updated_at TEXT;

CREATE INDEX idx_bot_state_expires_at ON bot_state (expires_at);

CREATE TABLE bot_project_actions (
  token TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('assign', 'clear', 'create')),
  project_id TEXT,
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (action <> 'assign' OR project_id IS NOT NULL)
);

CREATE INDEX idx_bot_project_actions_expires_at ON bot_project_actions (expires_at);

CREATE TABLE bot_list_cursors (
  token TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('BACKLOG', 'IN_PROGRESS', 'DONE')),
  period TEXT NOT NULL CHECK (period IN ('today', '7d', '30d', 'all')),
  priority TEXT NOT NULL CHECK (
    priority IN ('BLOCKER', 'CRITICAL', 'MAJOR', 'NORMAL', 'LOW')
  ),
  -- NULL — последняя строка без даты: такие строки идут после датированных,
  -- продолжение внутри их группы идёт по task_no.
  sort_at TEXT,
  task_no INTEGER NOT NULL CHECK (task_no > 0),
  lower_bound TEXT,
  upper_bound TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX idx_bot_list_cursors_expires_at ON bot_list_cursors (expires_at);
