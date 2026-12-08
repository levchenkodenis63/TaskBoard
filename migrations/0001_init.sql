-- TaskBoard: начальная схема D1 (ARCHITECTURE.md §2).
-- Миграции только вперёд: применённый файл не редактируется.
-- FK в D1 включены по умолчанию; все даты — UTC ISO 8601 (TEXT).

CREATE TABLE users (
  id TEXT NOT NULL PRIMARY KEY,
  telegram_id TEXT NOT NULL UNIQUE,
  oidc_sub TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL,
  created_at TEXT,
  updated_at TEXT,
  next_task_no INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE tasks (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  task_no INTEGER NOT NULL,
  summary TEXT NOT NULL CHECK (trim(summary) <> ''),
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('BACKLOG', 'IN_PROGRESS', 'DONE')),
  priority TEXT NOT NULL CHECK (priority IN ('BLOCKER', 'CRITICAL', 'MAJOR', 'NORMAL', 'LOW')),
  version INTEGER DEFAULT 1,
  created_at TEXT,
  updated_at TEXT,
  UNIQUE (user_id, task_no)
);

CREATE TABLE sessions (
  token_hash TEXT NOT NULL PRIMARY KEY,
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  created_at TEXT,
  expires_at TEXT
);

CREATE TABLE bot_state (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  action TEXT,
  task_id TEXT,
  expires_at TEXT
);

CREATE TABLE bot_updates (
  update_id TEXT NOT NULL PRIMARY KEY,
  processed_at TEXT
);

CREATE INDEX idx_tasks_user_status_priority_updated
  ON tasks (user_id, status, priority, updated_at);

CREATE INDEX idx_sessions_expires_at ON sessions (expires_at);

CREATE INDEX idx_bot_updates_processed_at ON bot_updates (processed_at);
