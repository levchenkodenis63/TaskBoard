import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, sqliteD1 } from './support/d1';
import { createTask, deleteTask, listTasks, parseTaskListQuery, updateTask } from '../src/worker/services/tasks';

/**
 * Гонки записей задач на двух подключениях к одной файловой SQLite:
 * конкурентная выдача номеров, PATCH/PATCH, DELETE/DELETE и изоляция владельцев.
 */

const NOW = 1_800_000_000;

let dir: string;
let path: string;
let sqlite1: DatabaseSync;
let sqlite2: DatabaseSync;
let db1: D1Database;
let db2: D1Database;

function insertUser(id: string): void {
  sqlite1
    .prepare(
      `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at, next_task_no)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(id, `tg-${id}`, `sub-${id}`, '+10000000000', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'taskboard-tasks-'));
  path = join(dir, 'test.sqlite');
  sqlite1 = new DatabaseSync(path);
  sqlite1.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  applyMigrations(sqlite1);
  sqlite2 = new DatabaseSync(path);
  sqlite2.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db1 = sqliteD1(sqlite1);
  db2 = sqliteD1(sqlite2);
});

afterEach(() => {
  sqlite1.close();
  sqlite2.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('конкурентная выдача номеров задач', () => {
  it('два параллельных create одного владельца дают уникальные номера без пропуска', async () => {
    const userA = '11111111-1111-4111-8111-111111111111';
    insertUser(userA);

    const [left, right] = await Promise.all([
      createTask(db1, userA, { summary: 'A', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW),
      createTask(db2, userA, { summary: 'B', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW),
    ]);

    expect(left.ok).toBe(true);
    expect(right.ok).toBe(true);
    const keys = [left.ok ? left.task.key : '', right.ok ? right.task.key : ''].sort();
    expect(keys).toEqual(['TSK-001', 'TSK-002']);

    const next = sqlite1
      .prepare('SELECT next_task_no FROM users WHERE id = ?')
      .get(userA) as { next_task_no: number };
    expect(next.next_task_no).toBe(3);
  });

  it('номера не переиспользуются после удаления', async () => {
    const userA = '11111111-1111-4111-8111-111111111111';
    insertUser(userA);
    const first = await createTask(db1, userA, { summary: 'A', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW);
    expect(first.ok).toBe(true);
    const task = first.ok ? first.task : null;
    if (!task) throw new Error('task not created');

    const deleted = await deleteTask(db1, userA, task.id, task.version);
    expect(deleted.ok).toBe(true);

    const second = await createTask(db1, userA, { summary: 'B', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW);
    expect(second.ok && second.task.key).toBe('TSK-002');
  });
});

describe('ответ записи при конкурентном изменении', () => {
  it('updateTask возвращает записанный DTO, даже если строка удалена сразу после записи', async () => {
    const userA = '11111111-1111-4111-8111-111111111111';
    insertUser(userA);
    const created = await createTask(db1, userA, { summary: 'Черновик', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW);
    if (!created.ok) throw new Error('task not created');

    const [updated] = await Promise.all([
      updateTask(db1, userA, created.task.id, { version: 1, summary: 'Обновлено' }, NOW + 1),
      (() => {
        sqlite2.prepare('DELETE FROM tasks WHERE id = ?').run(created.task.id);
      })(),
    ]);

    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.task.version).toBe(2);
      expect(updated.task.summary).toBe('Обновлено');
    }
  });
});

describe('согласованность выдачи при конкурентном изменении', () => {
  it('атомарный batch не смешивает агрегаты и страницу при параллельном create', async () => {
    const userA = '11111111-1111-4111-8111-111111111111';
    insertUser(userA);
    for (let index = 0; index < 3; index += 1) {
      const created = await createTask(db1, userA, { summary: `Задача ${index}`, description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW);
      if (!created.ok) throw new Error('task not created');
    }

    const parsed = parseTaskListQuery(new URLSearchParams('?limit=10'), userA, NOW);
    if (!parsed.ok) throw new Error('query not parsed');

    const [list] = await Promise.all([
      listTasks(db1, userA, parsed),
      createTask(db2, userA, { summary: 'Конкурентная', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW + 1),
    ]);

    expect(list.ok).toBe(true);
    if (list.ok) {
      // До batch вставки ещё не было, поэтому matched и страница согласованы.
      expect(list.snapshot.matched).toBe(3);
      expect(list.snapshot.tasks).toHaveLength(3);
      expect(list.snapshot.counts.BACKLOG).toBe(3);
    }
  });
});

describe('конкурентные PATCH и DELETE', () => {
  it('PATCH/PATCH с одинаковой версией: один успех, один VERSION_CONFLICT', async () => {
    const userA = '11111111-1111-4111-8111-111111111111';
    insertUser(userA);
    const created = await createTask(db1, userA, { summary: 'Черновик', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW);
    if (!created.ok) throw new Error('task not created');
    const task = created.task;

    const [left, right] = await Promise.all([
      updateTask(db1, userA, task.id, { version: 1, summary: 'Левый' }, NOW + 1),
      updateTask(db2, userA, task.id, { version: 1, summary: 'Правый' }, NOW + 2),
    ]);

    const statuses = [left.ok, right.ok];
    expect(statuses.filter((value) => value)).toHaveLength(1);
    const conflict = [left, right].find((result) => !result.ok);
    expect(conflict && conflict.ok === false && conflict.reason).toBe('version_conflict');
  });

  it('DELETE/DELETE с одинаковой версией: один успех, второй 404/409 без частичного состояния', async () => {
    const userA = '11111111-1111-4111-8111-111111111111';
    insertUser(userA);
    const created = await createTask(db1, userA, { summary: 'Удалить', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW);
    if (!created.ok) throw new Error('task not created');
    const task = created.task;

    const [left, right] = await Promise.all([
      deleteTask(db1, userA, task.id, task.version),
      deleteTask(db2, userA, task.id, task.version),
    ]);

    const successes = [left, right].filter((result) => result.ok);
    expect(successes).toHaveLength(1);
    const count = sqlite1.prepare('SELECT COUNT(*) AS count FROM tasks').get() as { count: number };
    expect(count.count).toBe(0);
  });
});

describe('изоляция владельцев при параллельных create', () => {
  it('разные владельцы получают независимые номера и не видят чужие задачи', async () => {
    const userA = '11111111-1111-4111-8111-111111111111';
    const userB = '22222222-2222-4222-8222-222222222222';
    insertUser(userA);
    insertUser(userB);

    const [a, b] = await Promise.all([
      createTask(db1, userA, { summary: 'A', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW),
      createTask(db2, userB, { summary: 'B', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW),
    ]);

    expect(a.ok && a.task.key).toBe('TSK-001');
    expect(b.ok && b.task.key).toBe('TSK-001');

    const rows = sqlite1
      .prepare('SELECT user_id, task_no FROM tasks ORDER BY user_id')
      .all() as Array<{ user_id: string; task_no: number }>;
    expect(rows).toEqual([
      { user_id: userA, task_no: 1 },
      { user_id: userB, task_no: 1 },
    ]);
  });
});
