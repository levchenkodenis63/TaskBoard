import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from './support/d1';

/**
 * TSK-008: 0006 добавляет только технические данные бота. Проверяем чистую
 * установку, обновление заполненной схемы 0005 и сохранность пользовательских
 * строк, счётчиков, связей, версий и индексов.
 */

const previousMigrations = [
  '0001_init.sql',
  '0002_auth_flows.sql',
  '0003_projects.sql',
  '0004_completed_at.sql',
  '0005_project_color_check.sql',
] as const;
const botMigration = '0006_bot_state.sql';

let db: DatabaseSync;

const TASKS_SELECT = `SELECT id, user_id, task_no, summary, description, status, priority, version,
                             created_at, updated_at, project_id, completed_at
                      FROM tasks ORDER BY id`;
const USERS_SELECT =
  'SELECT id, telegram_id, oidc_sub, phone, next_task_no FROM users ORDER BY id';

function migrate(names: readonly string[]): void {
  db.exec('BEGIN');
  try {
    applyMigrations(db, names);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  applyMigrations(db, previousMigrations);
  db.exec(`
    INSERT INTO users (id, telegram_id, oidc_sub, phone, next_task_no)
    VALUES ('owner-a', '700000001', 'synthetic-a', 'synthetic', 4),
           ('owner-b', '700000002', 'synthetic-b', 'synthetic', 2);

    INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
    VALUES ('p-a', 'owner-a', 'Planning', 'planning', '#123456', 2, '2026-01-01', '2026-01-02'),
           ('p-b', 'owner-b', 'Planning', 'planning', '#aBcDeF', 1, '2026-01-03', NULL);

    INSERT INTO tasks (
      id, user_id, task_no, summary, description, status, priority, version,
      created_at, updated_at, project_id, completed_at
    ) VALUES
      ('t-done', 'owner-a', 1, 'Done task', 'Description', 'DONE', 'CRITICAL', 3,
       '2026-01-01', '2026-01-04', 'p-a', '2026-01-04'),
      ('t-backlog', 'owner-a', 3, 'Backlog task', '', 'BACKLOG', 'NORMAL', 1,
       '2026-01-02', NULL, NULL, NULL),
      ('t-other', 'owner-b', 1, 'Other owner', '', 'IN_PROGRESS', 'LOW', 5,
       '2026-01-03', NULL, 'p-b', NULL);

    INSERT INTO bot_state (user_id, action, task_id, expires_at)
    VALUES ('owner-a', 'edit_summary', 't-backlog', '2026-01-05T00:00:00.000Z');

    INSERT INTO bot_updates (update_id, processed_at)
    VALUES ('1001', '2026-01-04T00:00:00.000Z');

    INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
    VALUES ('synthetic-token-hash', 'owner-a', '2026-01-01', '2026-01-02');
  `);
});

afterEach(() => db.close());

describe('migrations/0006_bot_state.sql', () => {
  it('applies on a clean database with two owners', () => {
    const clean = new DatabaseSync(':memory:');
    clean.exec('PRAGMA foreign_keys = ON');
    applyMigrations(clean, [...previousMigrations, botMigration]);

    const columns = (clean.prepare('PRAGMA table_info(bot_state)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    expect(columns).toEqual(
      expect.arrayContaining(['user_id', 'action', 'task_id', 'expires_at', 'version', 'updated_at']),
    );
    expect(clean.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    clean.close();
  });

  it('upgrades a populated 0005 schema without losing users, tasks, projects and counters', () => {
    const usersBefore = db.prepare(USERS_SELECT).all();
    const tasksBefore = db.prepare(TASKS_SELECT).all();
    const projectsBefore = db.prepare('SELECT * FROM projects ORDER BY id').all();

    migrate([botMigration]);

    expect(db.prepare(USERS_SELECT).all()).toEqual(usersBefore);
    expect(db.prepare(TASKS_SELECT).all()).toEqual(tasksBefore);
    expect(db.prepare('SELECT * FROM projects ORDER BY id').all()).toEqual(projectsBefore);

    // Существующая строка bot_state сохраняется, новые колонки пустые.
    expect(db.prepare('SELECT * FROM bot_state').all()).toEqual([
      {
        user_id: 'owner-a',
        action: 'edit_summary',
        task_id: 't-backlog',
        expires_at: '2026-01-05T00:00:00.000Z',
        version: null,
        updated_at: null,
      },
    ]);
    expect(db.prepare('SELECT * FROM bot_updates').all()).toEqual([
      { update_id: '1001', processed_at: '2026-01-04T00:00:00.000Z' },
    ]);
    expect(db.prepare('SELECT * FROM sessions').all()).toHaveLength(1);

    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
      name: string;
    }>).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        'idx_tasks_user_status_priority_updated',
        'idx_tasks_user_status_completed_at',
        'idx_tasks_user_project',
        'idx_projects_user_id',
        'idx_bot_updates_processed_at',
        'idx_bot_state_expires_at',
      ]),
    );
  });

  it('keeps bot state owner-bound and cascades it with the user', () => {
    migrate([botMigration]);

    expect(() =>
      db
        .prepare(
          `INSERT INTO bot_state (user_id, action, task_id, expires_at, version)
           VALUES ('missing-user', 'edit_summary', 't-backlog', '2026-01-05', 1)`,
        )
        .run(),
    ).toThrow(/FOREIGN KEY/i);

    db.prepare("DELETE FROM users WHERE id = 'owner-a'").run();
    expect(db.prepare('SELECT COUNT(*) AS count FROM bot_state').get()).toEqual({ count: 0 });
  });
});
