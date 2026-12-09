-- TaskBoard: личные проекты (API.md §2, ARCHITECTURE.md §2).
-- Миграция только вперёд; 0001/0002 не изменяются.
-- UNIQUE(user_id, name_key) обеспечивает уникальность имени у владельца.
-- tasks.project_id nullable; FK не удаляет задачи каскадно.

CREATE TABLE projects (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (trim(name) <> ''),
  name_key TEXT NOT NULL,
  color TEXT NOT NULL CHECK (
    color GLOB '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]'
  ),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TEXT,
  updated_at TEXT,
  UNIQUE (user_id, name_key)
);

ALTER TABLE tasks ADD COLUMN project_id TEXT REFERENCES projects (id);

CREATE INDEX idx_projects_user_id ON projects (user_id);

CREATE INDEX idx_tasks_user_project ON tasks (user_id, project_id);
