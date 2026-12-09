import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from './support/d1';

/**
 * Миграция 0004 (completed_at) на заполненной схеме 0003: только вперёд,
 * backfill прежних DONE по ARCHITECTURE §2 и сохранение прочих данных.
 */

const MIGRATIONS_DIR = join(import.meta.dirname, '..', 'migrations');
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

let db: DatabaseSync;

function insertUser(id: string, telegramId: string, sub: string): void {
  db.prepare(
    `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at, next_task_no)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
  ).run(id, telegramId, sub, '+10000000000', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
}

function insertTask(
  id: string,
  userId: string,
  taskNo: number,
  status: string,
  createdAt: string | null,
  updatedAt: string | null,
): void {
  db.prepare(
    `INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', ?, 'NORMAL', 1, ?, ?)`,
  ).run(id, userId, taskNo, `Задача ${taskNo}`, status, createdAt, updatedAt);
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  applyMigrations(db, ['0001_init.sql', '0002_auth_flows.sql', '0003_projects.sql']);
  insertUser(USER_A, '100500', 'sub-a');
  insertUser(USER_B, '200600', 'sub-b');
});

afterEach(() => {
  db.close();
});

describe('migrations/0004_completed_at.sql', () => {
  it('backfill прежних DONE и оставляет остальные NULL', () => {
    insertTask('t-done-updated', USER_A, 1, 'DONE', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
    insertTask('t-done-created', USER_A, 2, 'DONE', '2026-01-03T00:00:00Z', null);
    insertTask('t-done-none', USER_A, 3, 'DONE', null, null);
    insertTask('t-backlog', USER_A, 4, 'BACKLOG', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    insertTask('t-progress', USER_A, 5, 'IN_PROGRESS', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    insertTask('t-done-b', USER_B, 1, 'DONE', '2026-01-01T00:00:00Z', '2026-01-05T00:00:00Z');

    applyMigrations(db, ['0004_completed_at.sql']);

    const rows = db
      .prepare('SELECT id, completed_at FROM tasks ORDER BY id')
      .all() as Array<{ id: string; completed_at: string | null }>;
    const byId = new Map(rows.map((row) => [row.id, row.completed_at]));

    expect(byId.get('t-done-updated')).toBe('2026-01-02T00:00:00Z');
    expect(byId.get('t-done-created')).toBe('2026-01-03T00:00:00Z');
    expect(byId.get('t-done-none')).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(byId.get('t-backlog')).toBeNull();
    expect(byId.get('t-progress')).toBeNull();
    expect(byId.get('t-done-b')).toBe('2026-01-05T00:00:00Z');
  });

  it('сохраняет данные, next_task_no и добавляет индекс', () => {
    insertTask('t-done', USER_A, 1, 'DONE', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
    applyMigrations(db, ['0004_completed_at.sql']);

    expect(db.prepare('SELECT COUNT(*) AS count FROM users').get()).toEqual({ count: 2 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT next_task_no FROM users WHERE id = ?').get(USER_A)).toEqual({
      next_task_no: 1,
    });

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(indexes).toEqual(expect.arrayContaining(['idx_tasks_user_status_completed_at']));
  });

  it('новая пустая БД проходит все четыре миграции по порядку', () => {
    const fresh = new DatabaseSync(':memory:');
    try {
      fresh.exec('PRAGMA foreign_keys = ON;');
      applyMigrations(fresh);
      const tables = fresh
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => (row as { name: string }).name);
      expect(tables).toEqual(
        expect.arrayContaining(['auth_flows', 'bot_state', 'bot_updates', 'projects', 'sessions', 'tasks', 'users', 'used_init_data', 'auth_rate_limits']),
      );
      const columns = fresh.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(['project_id', 'completed_at']),
      );
    } finally {
      fresh.close();
    }
  });

  it('повторный запуск 0004 отклоняется', () => {
    applyMigrations(db, ['0004_completed_at.sql']);
    expect(() => applyMigrations(db, ['0004_completed_at.sql'])).toThrow();
  });

  it('файл миграции не содержит разрушающих операций', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '0004_completed_at.sql'), 'utf8');
    expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(sql).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(sql).not.toMatch(/\bTRUNCATE\b/i);
  });
});
