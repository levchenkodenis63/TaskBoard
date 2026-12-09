-- TaskBoard: completed_at для истории DONE (API.md §2, ARCHITECTURE.md §2).
-- Миграция только вперёд; 0001/0002/0003 не изменяются.
-- Прежние DONE: updated_at, при отсутствии created_at, затем единое UTC-время
-- миграции как документированный резерв. Остальные строки остаются NULL.

ALTER TABLE tasks ADD COLUMN completed_at TEXT;

UPDATE tasks
SET completed_at = COALESCE(
  NULLIF(updated_at, ''),
  NULLIF(created_at, ''),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
)
WHERE status = 'DONE';

CREATE INDEX idx_tasks_user_status_completed_at
  ON tasks (user_id, status, completed_at);
