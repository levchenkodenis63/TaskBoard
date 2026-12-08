import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MIGRATION_PATH = join(import.meta.dirname, '..', 'migrations', '0001_init.sql');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '22222222-2222-4222-8222-222222222222';

let db: DatabaseSync;

function insertUser(id = USER_ID): void {
  db.prepare(
    `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, '100500', `sub-${id}`, '+10000000000', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
}

function insertTask(overrides: Record<string, unknown> = {}): void {
  const row = {
    id: TASK_ID,
    user_id: USER_ID,
    task_no: 1,
    summary: 'Первая задача',
    description: '',
    status: 'BACKLOG',
    priority: 'NORMAL',
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  } as Record<string, string | number>;

  db.prepare(
    `INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id as string,
    row.user_id as string,
    row.task_no as number,
    row.summary as string,
    row.description as string,
    row.status as string,
    row.priority as string,
    row.version as number,
    row.created_at as string,
    row.updated_at as string,
  );
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(readFileSync(MIGRATION_PATH, 'utf8'));
});

afterEach(() => {
  db.close();
});

describe('migrations/0001_init.sql', () => {
  it('применяется и создаёт согласованные таблицы и индексы', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);

    expect(tables).toEqual(
      expect.arrayContaining(['bot_state', 'bot_updates', 'sessions', 'tasks', 'users']),
    );

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);

    expect(indexes).toEqual(
      expect.arrayContaining([
        'idx_bot_updates_processed_at',
        'idx_sessions_expires_at',
        'idx_tasks_user_status_priority_updated',
      ]),
    );
  });

  it('принимает валидную задачу и отклоняет пустой summary', () => {
    insertUser();
    insertTask();
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 1 });

    expect(() => insertTask({ id: 'task-2', task_no: 2, summary: '   ' })).toThrow();
  });

  it('отклоняет недопустимые enum status/priority', () => {
    insertUser();
    expect(() => insertTask({ status: 'IN_REVIEW' })).toThrow();
    expect(() => insertTask({ priority: 'HIGH' })).toThrow();
  });

  it('проверяет FK, UNIQUE(user_id, task_no) и NOT NULL', () => {
    insertUser();
    insertTask();

    expect(() => insertTask({ id: 'task-2', task_no: 1 })).toThrow();

    expect(() =>
      insertTask({ id: 'task-3', task_no: 2, user_id: '33333333-3333-4333-8333-333333333333' }),
    ).toThrow();

    expect(() => insertTask({ id: 'task-4', task_no: 3, summary: null })).toThrow();

    db.prepare('DELETE FROM users WHERE id = ?').run(USER_ID);
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 });
  });

  it('отклоняет NULL в NOT NULL колонках (PK и enum)', () => {
    insertUser();
    insertTask();

    expect(() => insertTask({ id: 'task-2', task_no: 2, status: null })).toThrow();
    expect(() => insertTask({ id: 'task-3', task_no: 3, priority: null })).toThrow();
    expect(() => insertTask({ id: null, task_no: 4 })).toThrow();

    expect(() =>
      db
        .prepare('INSERT INTO users (id, telegram_id, oidc_sub, phone) VALUES (?, ?, ?, ?)')
        .run(null, '100501', 'sub-null-id', '+10000000001'),
    ).toThrow();

    expect(() =>
      db.prepare('INSERT INTO sessions (token_hash, user_id) VALUES (?, ?)').run(null, USER_ID),
    ).toThrow();

    expect(() =>
      db.prepare('INSERT INTO bot_state (user_id, action) VALUES (?, ?)').run(null, 'edit'),
    ).toThrow();

    expect(() =>
      db.prepare('INSERT INTO bot_updates (update_id, processed_at) VALUES (?, ?)').run(null, 'x'),
    ).toThrow();
  });
});
