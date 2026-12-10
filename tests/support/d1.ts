import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Env } from '../../src/worker/env';

/**
 * Тестовая D1 поверх node:sqlite: те же SQL-файлы миграций, что и в Worker.
 * Позволяет проверять атомарность/уникальность и сохранность пользовательских
 * данных без облачной БД и без изменения локальной БД владельца.
 */

const MIGRATIONS = [
  '0001_init.sql',
  '0002_auth_flows.sql',
  '0003_projects.sql',
  '0004_completed_at.sql',
  '0005_project_color_check.sql',
  '0006_bot_state.sql',
] as const;
const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', 'migrations');

export interface D1StatementResult {
  readonly success: true;
  readonly results: unknown[];
  readonly meta: {
    readonly changes: number;
    readonly last_row_id: number;
    readonly duration: number;
    readonly rows_read: number;
    readonly rows_written: number;
    readonly changed_db: boolean;
    readonly size_after: number;
  };
}

/** Минимум, который нужен batch: выполнить подготовленный statement. */
interface BatchStatement {
  run(): Promise<D1StatementResult>;
  /** Синхронное выполнение, чтобы транзакция не растягивалась на microtasks. */
  runSync?(): D1StatementResult;
  /** Для RETURNING: вычитать строки тем же синхронным батчем. */
  allSync?(): D1StatementResult;
  sql?(): string;
}

class SqliteStatement {
  readonly #sqlite: DatabaseSync;
  readonly #sql: string;
  readonly #params: unknown[];

  constructor(sqlite: DatabaseSync, sql: string, params: unknown[] = []) {
    this.#sqlite = sqlite;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]): SqliteStatement {
    return new SqliteStatement(this.#sqlite, this.#sql, values);
  }

  sql(): string {
    return this.#sql;
  }

  async first<T>(columnName?: string): Promise<T | null> {
    const row = this.#sqlite.prepare(this.#sql).get(...(this.#params as never[])) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      return null;
    }
    return (columnName ? row[columnName] : row) as T;
  }

  async all<T>(): Promise<D1StatementResult> {
    return this.allSync<T>();
  }

  allSync<T>(): D1StatementResult {
    const rows = this.#sqlite.prepare(this.#sql).all(...(this.#params as never[]));
    return {
      success: true,
      results: rows as T[],
      meta: {
        changes: 0,
        last_row_id: 0,
        duration: 0,
        rows_read: rows.length,
        rows_written: 0,
        changed_db: false,
        size_after: 0,
      },
    };
  }

  runSync(): D1StatementResult {
    const info = this.#sqlite.prepare(this.#sql).run(...(this.#params as never[]));
    const changes = Number(info.changes);
    return {
      success: true,
      results: [],
      meta: {
        changes,
        last_row_id: Number(info.lastInsertRowid),
        duration: 0,
        rows_read: 0,
        rows_written: changes,
        changed_db: changes > 0,
        size_after: 0,
      },
    };
  }

  async run(): Promise<D1StatementResult> {
    return this.runSync();
  }
}

class SqliteD1 {
  readonly #sqlite: DatabaseSync;

  constructor(sqlite: DatabaseSync) {
    this.#sqlite = sqlite;
  }

  prepare(sql: string): SqliteStatement {
    return new SqliteStatement(this.#sqlite, sql);
  }

  async batch(statements: readonly BatchStatement[]): Promise<D1StatementResult[]> {
    this.#sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => {
        const sql = typeof statement.sql === 'function' ? statement.sql() : '';
        const readsRows = /\bRETURNING\b/i.test(sql) || /^\s*(SELECT|WITH)\b/i.test(sql);
        if (readsRows && typeof statement.allSync === 'function') {
          return statement.allSync();
        }
        if (typeof statement.runSync === 'function') {
          return statement.runSync();
        }
        throw new Error('batch statement lacks sync executor');
      });
      this.#sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.#sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  async exec(sql: string): Promise<void> {
    this.#sqlite.exec(sql);
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }

  withSession(): SqliteD1 {
    return this;
  }
}

export interface TestDatabase {
  readonly db: D1Database;
  readonly sqlite: DatabaseSync;
  close(): void;
}

export interface TestDatabaseOptions {
  /** Применить не все миграции (например, только 0001 для проверки 0002). */
  readonly migrations?: readonly string[];
}

export function applyMigrations(
  sqlite: DatabaseSync,
  migrations: readonly string[] = MIGRATIONS,
): void {
  for (const name of migrations) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'));
  }
}

export function createTestDatabase(options: TestDatabaseOptions = {}): TestDatabase {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  applyMigrations(sqlite, options.migrations);
  return {
    db: new SqliteD1(sqlite) as unknown as D1Database,
    sqlite,
    close: () => sqlite.close(),
  };
}

/** D1-обёртка вокруг отдельного подключения node:sqlite для гонок. */
export function sqliteD1(sqlite: DatabaseSync): D1Database {
  return new SqliteD1(sqlite) as unknown as D1Database;
}

export interface TestEnvOptions {
  readonly appOrigin?: string;
  readonly oidcIssuer?: string;
  readonly oidcClientId?: string;
  readonly oidcClientSecret?: string;
  readonly botToken?: string;
  readonly webhookSecret?: string;
  readonly withoutSecrets?: boolean;
}

interface StatementLike {
  bind(...values: unknown[]): StatementLike;
  first<T>(columnName?: string): Promise<T | null>;
  all(): Promise<D1StatementResult>;
  run(): Promise<D1StatementResult>;
  runSync?(): D1StatementResult;
}

/**
 * D1-обёртка для проверки откатов: statements, чей SQL содержит `sqlIncludes`,
 * падают на `run()`. Нужна, чтобы убедиться, что batch откатывает погашение
 * initData при сбое вставки сессии.
 */
export function createFailingDatabase(inner: D1Database, sqlIncludes: string): D1Database {
  const database = inner as unknown as {
    prepare(sql: string): StatementLike;
    batch(statements: readonly BatchStatement[]): Promise<D1StatementResult[]>;
  };

  const prepare = (sql: string): StatementLike => {
    const statement = database.prepare(sql);
    if (!sql.includes(sqlIncludes)) {
      return statement;
    }
    return {
      bind: () => prepare(sql),
      first: <T>(columnName?: string) => statement.first<T>(columnName),
      all: () => statement.all(),
      runSync: () => {
        throw new Error('simulated D1 failure');
      },
      run: async () => {
        throw new Error('simulated D1 failure');
      },
    };
  };

  return {
    prepare: (sql: string) => prepare(sql),
    batch: (statements: readonly BatchStatement[]) => database.batch(statements),
  } as unknown as D1Database;
}

export function createTestEnv(
  db: D1Database,
  options: TestEnvOptions = {},
): Env {
  const base: Env = {
    DB: db,
    ASSETS: {
      fetch: async () =>
        new Response('<!doctype html><div id="root"></div>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    } as unknown as Fetcher,
    APP_ORIGIN: options.appOrigin ?? 'https://taskboard.example',
    OIDC_ISSUER: options.oidcIssuer,
    OIDC_CLIENT_ID: options.oidcClientId ?? 'test-client-id',
    OIDC_CLIENT_SECRET: options.oidcClientSecret ?? 'test-client-secret',
    TELEGRAM_BOT_TOKEN: options.botToken ?? 'test-bot-token',
    TELEGRAM_WEBHOOK_SECRET: options.webhookSecret,
  };
  if (options.withoutSecrets) {
    delete base.OIDC_CLIENT_ID;
    delete base.OIDC_CLIENT_SECRET;
    delete base.TELEGRAM_BOT_TOKEN;
    delete base.TELEGRAM_WEBHOOK_SECRET;
  }
  return base;
}
