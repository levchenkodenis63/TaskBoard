-- TaskBoard: технические данные Telegram-бота (TSK-008, API.md §4).
-- Миграция только вперёд; 0001–0005 не изменяются, пользовательские сущности
-- (users/tasks/projects/sessions) и их индексы не затрагиваются.
--
-- bot_state.version — ожидаемая версия задачи в сценарии явного редактирования.
-- Без неё правка Summary/Description, начатая до изменения задачи в Web,
-- не может быть отклонена атомарно по owner/version.
-- bot_state.updated_at — момент входа в режим для наблюдаемого таймаута.
-- Индекс нужен тому же малому удалению истёкших состояний.

ALTER TABLE bot_state ADD COLUMN version INTEGER;

ALTER TABLE bot_state ADD COLUMN updated_at TEXT;

CREATE INDEX idx_bot_state_expires_at ON bot_state (expires_at);
