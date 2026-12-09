import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from './support/d1';

/**
 * Миграция 0003 (проекты) на заполненной схеме 0002: только вперёд, сохранение
 * данных, новый FK/UNIQUE и связи. Одноразовая in-memory БД.
 */

const MIGRATIONS_DIR = join(import.meta.dirname, '..', 'migrations');
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const TASK_A = '33333333-3333-4333-8333-333333333333';

let db: DatabaseSync;

function insertBaseData(): void {
  db.prepare(
    `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at, next_task_no)
     VALUES (?, ?, ?, ?, ?, ?, 3)`,
  ).run(USER_A, '100500', 'sub-a', '+10000000000', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  db.prepare(
    `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at, next_task_no)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
  ).run(USER_B, '200600', 'sub-b', '+10000000001', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  db.prepare(
    `INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at)
     VALUES (?, ?, 1, 'Задача A', '', 'DONE', 'NORMAL', 4, ?, ?)`,
  ).run(TASK_A, USER_A, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
  db.prepare(
    `INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at)
     VALUES (?, ?, 2, 'Задача A2', '', 'BACKLOG', 'LOW', 1, ?, ?)`,
  ).run('44444444-4444-4444-8444-444444444444', USER_A, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run('a'.repeat(64), USER_A, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
  db.prepare(
    `INSERT INTO auth_flows (state_hash, binding_hash, nonce, code_verifier, redirect_uri, return_path, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('state', 'binding', 'nonce', 'verifier', 'https://taskboard.example/auth/telegram/callback', '/', '2026-01-01T00:00:00Z', '2026-01-01T00:10:00Z');
  db.prepare(
    'INSERT INTO used_init_data (data_hash, telegram_id, exchange_id, used_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run('data', '100500', 'exchange', '2026-01-01T00:00:00Z', '2026-01-01T00:06:00Z');
  db.prepare(
    'INSERT INTO auth_rate_limits (key_hash, window_start, count) VALUES (?, ?, ?)',
  ).run('key', 1_800_000_000, 1);
  db.prepare('INSERT INTO bot_state (user_id, action, task_id, expires_at) VALUES (?, ?, ?, ?)').run(
    USER_A,
    'edit',
    TASK_A,
    '2026-01-01T00:10:00Z',
  );
  db.prepare('INSERT INTO bot_updates (update_id, processed_at) VALUES (?, ?)').run(
    '900001',
    '2026-01-01T00:00:00Z',
  );
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  applyMigrations(db, ['0001_init.sql', '0002_auth_flows.sql']);
  insertBaseData();
});

afterEach(() => {
  db.close();
});

describe('migrations/0003_projects.sql', () => {
  it('применяется на заполненной схеме 0002 и сохраняет данные', () => {
    applyMigrations(db, ['0003_projects.sql']);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toEqual(expect.arrayContaining(['projects']));

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(indexes).toEqual(expect.arrayContaining(['idx_projects_user_id', 'idx_tasks_user_project']));

    expect(db.prepare('SELECT COUNT(*) AS count FROM users').get()).toEqual({ count: 2 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 2 });
    expect(db.prepare('SELECT next_task_no FROM users WHERE id = ?').get(USER_A)).toEqual({
      next_task_no: 3,
    });

    const task = db
      .prepare('SELECT project_id, summary, version FROM tasks WHERE id = ?')
      .get(TASK_A) as Record<string, unknown>;
    expect(task.project_id).toBeNull();
    expect(task.summary).toBe('Задача A');
    expect(task.version).toBe(4);
  });

  it('UNIQUE(user_id, name_key) различает владельцев и отклоняет дубликат', () => {
    applyMigrations(db, ['0003_projects.sql']);

    db.prepare(
      `INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run('p-a', USER_A, 'Проект', 'проект', '#8b5cf6', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    expect(() =>
      db
        .prepare(
          `INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run('p-a2', USER_A, 'проект', 'проект', '#3b82f6', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
    ).toThrow();

    // Другой владелец может использовать тот же name_key.
    db.prepare(
      `INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run('p-b', USER_B, 'Проект', 'проект', '#3b82f6', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  });

  it('FK project_id не каскадно удаляет задачу и проверяет ссылку', () => {
    applyMigrations(db, ['0003_projects.sql']);

    db.prepare(
      `INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run('p-a', USER_A, 'Проект', 'проект', '#8b5cf6', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    db.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run('p-a', TASK_A);

    expect(() => db.prepare('DELETE FROM projects WHERE id = ?').run('p-a')).toThrow();
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 2 });

    db.prepare('UPDATE tasks SET project_id = NULL WHERE id = ?').run(TASK_A);
    db.prepare('DELETE FROM projects WHERE id = ?').run('p-a');
    expect(db.prepare('SELECT COUNT(*) AS count FROM projects').get()).toEqual({ count: 0 });
  });

  it('удаление пользователя каскадно удаляет его проекты', () => {
    applyMigrations(db, ['0003_projects.sql']);
    db.prepare(
      `INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run('p-a', USER_A, 'Проект', 'проект', '#8b5cf6', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    db.prepare('DELETE FROM users WHERE id = ?').run(USER_A);
    expect(db.prepare('SELECT COUNT(*) AS count FROM projects WHERE user_id = ?').get(USER_A)).toEqual({
      count: 0,
    });
  });

  it('файл миграции не содержит разрушающих операций', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '0003_projects.sql'), 'utf8');
    expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(sql).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(sql).not.toMatch(/\bTRUNCATE\b/i);
  });
});
