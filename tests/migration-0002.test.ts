import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from './support/d1';

/**
 * Миграция 0002 на существующей схеме TSK-002 с данными: только вперёд,
 * без потери пользовательских записей и без ослабления ограничений.
 */

const MIGRATIONS_DIR = join(import.meta.dirname, '..', 'migrations');
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '22222222-2222-4222-8222-222222222222';
const TOKEN_HASH = 'a'.repeat(64);

let db: DatabaseSync;

function insertExistingData(): void {
  db.prepare(
    `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at, next_task_no)
     VALUES (?, ?, ?, ?, ?, ?, 2)`,
  ).run(USER_ID, '100500', 'sub-100500', '+10000000000', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  db.prepare(
    `INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at)
     VALUES (?, ?, 1, 'Существующая задача', '', 'BACKLOG', 'NORMAL', 3, ?, ?)`,
  ).run(TASK_ID, USER_ID, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(TOKEN_HASH, USER_ID, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
  db.prepare('INSERT INTO bot_state (user_id, action, task_id, expires_at) VALUES (?, ?, ?, ?)').run(
    USER_ID,
    'edit',
    TASK_ID,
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
  // Схема TSK-002 и данные, существовавшие до TSK-004.
  applyMigrations(db, ['0001_init.sql']);
  insertExistingData();
});

afterEach(() => {
  db.close();
});

describe('migrations/0002_auth_flows.sql', () => {
  it('применяется на существующей схеме и сохраняет данные TSK-002', () => {
    applyMigrations(db, ['0002_auth_flows.sql']);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toEqual(
      expect.arrayContaining(['auth_flows', 'auth_rate_limits', 'used_init_data']),
    );

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        'idx_auth_flows_expires_at',
        'idx_auth_rate_limits_window_start',
        'idx_used_init_data_expires_at',
      ]),
    );

    expect(db.prepare('SELECT COUNT(*) AS count FROM users').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM sessions').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM bot_state').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM bot_updates').get()).toEqual({ count: 1 });

    expect(db.prepare('SELECT phone, next_task_no FROM users').get()).toEqual({
      phone: '+10000000000',
      next_task_no: 2,
    });
    expect(db.prepare('SELECT summary, version FROM tasks').get()).toEqual({
      summary: 'Существующая задача',
      version: 3,
    });
  });

  it('новичок: миграции применяются на пустой БД по порядку', () => {
    const fresh = new DatabaseSync(':memory:');
    try {
      fresh.exec('PRAGMA foreign_keys = ON;');
      applyMigrations(fresh);
      const tables = fresh
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => (row as { name: string }).name);
      expect(tables).toEqual(
        expect.arrayContaining(['auth_flows', 'bot_state', 'bot_updates', 'sessions', 'tasks', 'users', 'used_init_data']),
      );
    } finally {
      fresh.close();
    }
  });

  it('state и initData защищены первичным ключом от повторной записи', () => {
    applyMigrations(db, ['0002_auth_flows.sql']);

    db.prepare(
      `INSERT INTO auth_flows (state_hash, binding_hash, nonce, code_verifier, redirect_uri, return_path, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'state-hash',
      'binding-hash',
      'nonce',
      'verifier',
      'https://taskboard.example/auth/telegram/callback',
      '/',
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:10:00Z',
    );
    expect(() =>
      db
        .prepare(
          `INSERT INTO auth_flows (state_hash, binding_hash, nonce, code_verifier, redirect_uri, return_path, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'state-hash',
          'binding-hash-2',
          'nonce-2',
          'verifier-2',
          'https://taskboard.example/auth/telegram/callback',
          '/',
          '2026-01-01T00:00:00Z',
          '2026-01-01T00:10:00Z',
        ),
    ).toThrow();

    db.prepare(
      'INSERT INTO used_init_data (data_hash, telegram_id, exchange_id, used_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    ).run('data-hash', '100500', 'exchange-1', '2026-01-01T00:00:00Z', '2026-01-01T00:06:00Z');
    expect(() =>
      db
        .prepare(
          'INSERT INTO used_init_data (data_hash, telegram_id, exchange_id, used_at, expires_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('data-hash', '100500', 'exchange-2', '2026-01-01T00:00:01Z', '2026-01-01T00:06:00Z'),
    ).toThrow();

    // ON CONFLICT DO NOTHING — рабочая семантика для атомарного погашения.
    const result = db
      .prepare(
        `INSERT INTO used_init_data (data_hash, telegram_id, exchange_id, used_at, expires_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run('data-hash', '100500', 'exchange-3', '2026-01-01T00:00:02Z', '2026-01-01T00:06:00Z');
    expect(Number(result.changes)).toBe(0);

    // Счётчик частоты: PK (key_hash, window_start) защищает от дублей.
    db.prepare(
      'INSERT INTO auth_rate_limits (key_hash, window_start, count) VALUES (?, ?, ?)',
    ).run('key-hash', 1_800_000_000, 1);
    expect(() =>
      db
        .prepare('INSERT INTO auth_rate_limits (key_hash, window_start, count) VALUES (?, ?, ?)')
        .run('key-hash', 1_800_000_000, 2),
    ).toThrow();
    const upsert = db
      .prepare(
        `INSERT INTO auth_rate_limits (key_hash, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT (key_hash, window_start) DO UPDATE SET count = count + 1`,
      )
      .run('key-hash', 1_800_000_000);
    expect(Number(upsert.changes)).toBe(1);
    expect(db.prepare('SELECT count FROM auth_rate_limits').get()).toEqual({ count: 2 });
  });

  it('NOT NULL и внешние ключи 0001 продолжают действовать', () => {
    applyMigrations(db, ['0002_auth_flows.sql']);

    expect(() =>
      db
        .prepare(
          `INSERT INTO auth_flows (state_hash, binding_hash, nonce, code_verifier, redirect_uri, created_at, expires_at)
           VALUES (?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run('x', 'n', 'v', 'https://taskboard.example/auth/telegram/callback', '2026-01-01T00:00:00Z', '2026-01-01T00:10:00Z'),
    ).toThrow();

    expect(() =>
      db.prepare('INSERT INTO sessions (token_hash, user_id) VALUES (?, ?)').run('b'.repeat(64), 'missing-user'),
    ).toThrow();
  });

  it('повторный запуск 0002 отклоняется: миграции только вперёд, без DROP', () => {
    applyMigrations(db, ['0002_auth_flows.sql']);
    expect(() => applyMigrations(db, ['0002_auth_flows.sql'])).toThrow();
    expect(db.prepare('SELECT COUNT(*) AS count FROM users').get()).toEqual({ count: 1 });
  });

  it('файл миграции не содержит разрушающих операций', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '0002_auth_flows.sql'), 'utf8');
    expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(sql).not.toMatch(/\bTRUNCATE\b/i);
    expect(sql).not.toMatch(/\bALTER\s+TABLE\b/i);
  });
});
