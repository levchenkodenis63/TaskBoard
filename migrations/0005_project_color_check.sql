-- Keep the exact #RRGGBB format while staying within D1's GLOB pattern limit.
-- Rebuild the child table alongside the parent so foreign keys stay enabled
-- throughout the migration. Wrangler applies the migration atomically.

CREATE TABLE projects_new (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (trim(name) <> ''),
  name_key TEXT NOT NULL,
  color TEXT NOT NULL CHECK (
    length(CAST(color AS BLOB)) = 7
    AND substr(color, 1, 1) = '#'
    AND substr(color, 2) NOT GLOB '*[^0-9A-Fa-f]*'
  ),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TEXT,
  updated_at TEXT,
  UNIQUE (user_id, name_key)
);

INSERT INTO projects_new (id, user_id, name, name_key, color, version, created_at, updated_at)
SELECT id, user_id, name, name_key, color, version, created_at, updated_at
FROM projects;

CREATE TABLE tasks_new (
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
  project_id TEXT REFERENCES projects_new (id),
  completed_at TEXT,
  UNIQUE (user_id, task_no)
);

INSERT INTO tasks_new (
  id, user_id, task_no, summary, description, status, priority, version,
  created_at, updated_at, project_id, completed_at
)
SELECT
  id, user_id, task_no, summary, description, status, priority, version,
  created_at, updated_at, project_id, completed_at
FROM tasks;

DROP TABLE tasks;
DROP TABLE projects;

ALTER TABLE projects_new RENAME TO projects;
ALTER TABLE tasks_new RENAME TO tasks;

CREATE INDEX idx_projects_user_id ON projects (user_id);
CREATE INDEX idx_tasks_user_status_priority_updated
  ON tasks (user_id, status, priority, updated_at);
CREATE INDEX idx_tasks_user_project ON tasks (user_id, project_id);
CREATE INDEX idx_tasks_user_status_completed_at
  ON tasks (user_id, status, completed_at);
