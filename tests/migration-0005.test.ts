import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from './support/d1';

const previousMigrations = [
  '0001_init.sql',
  '0002_auth_flows.sql',
  '0003_projects.sql',
  '0004_completed_at.sql',
];
const colorMigration = '0005_project_color_check.sql';

let db: DatabaseSync;

function migrate(): void {
  db.exec('BEGIN');
  try {
    applyMigrations(db, [colorMigration]);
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
    VALUES ('owner-a', '101', 'synthetic-a', 'synthetic', 4),
           ('owner-b', '102', 'synthetic-b', 'synthetic', 2);

    INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
    VALUES ('p-a', 'owner-a', 'Planning', 'planning', '#123456', 7, '2026-01-01', '2026-01-02'),
           ('p-b', 'owner-b', 'Planning', 'planning', '#aBcDeF', 2, '2026-01-03', NULL);

    INSERT INTO tasks (
      id, user_id, task_no, summary, description, status, priority, version,
      created_at, updated_at, project_id, completed_at
    ) VALUES
      ('t-linked', 'owner-a', 1, 'Linked', 'Description', 'DONE', 'CRITICAL', 8,
       '2026-01-01', '2026-01-04', 'p-a', '2026-01-04'),
      ('t-none', 'owner-a', 3, 'No project', '', 'BACKLOG', 'NORMAL', 1,
       '2026-01-02', NULL, NULL, NULL),
      ('t-other', 'owner-b', 1, 'Other owner', '', 'IN_PROGRESS', 'LOW', 3,
       '2026-01-03', NULL, 'p-b', NULL);

    INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
    VALUES ('synthetic-hash', 'owner-a', '2026-01-01', '2026-01-02');
  `);
});

afterEach(() => db.close());

describe('migrations/0005_project_color_check.sql', () => {
  it('preserves all project and task rows, foreign keys, indexes, and user counters', () => {
    const projects = db.prepare('SELECT * FROM projects ORDER BY id').all();
    const tasks = db.prepare('SELECT * FROM tasks ORDER BY id').all();
    const users = db.prepare('SELECT * FROM users ORDER BY id').all();
    const sessions = db.prepare('SELECT * FROM sessions').all();
    const indexes = db.prepare(`
      SELECT name, sql FROM sqlite_schema
      WHERE type = 'index' AND tbl_name IN ('projects', 'tasks') AND sql IS NOT NULL
      ORDER BY name
    `);
    const indexDefinitions = indexes.all();

    migrate();

    expect(db.prepare('SELECT * FROM projects ORDER BY id').all()).toEqual(projects);
    expect(db.prepare('SELECT * FROM tasks ORDER BY id').all()).toEqual(tasks);
    expect(db.prepare('SELECT * FROM users ORDER BY id').all()).toEqual(users);
    expect(db.prepare('SELECT * FROM sessions').all()).toEqual(sessions);
    expect(indexes.all()).toEqual(indexDefinitions);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(() => db.exec("UPDATE tasks SET project_id = 'missing' WHERE id = 't-linked'")).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    expect(() => db.exec("DELETE FROM projects WHERE id = 'p-a'")).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    expect(() => db.exec("UPDATE projects SET user_id = 'missing' WHERE id = 'p-a'")).toThrow(
      /FOREIGN KEY constraint failed/,
    );
  });

  it('accepts only exact ASCII hex colors on create and update', () => {
    migrate();
    const insert = db.prepare(`
      INSERT INTO projects (id, user_id, name, name_key, color)
      VALUES ('p-new', 'owner-a', 'New project', 'new project', ?)
    `);
    const update = db.prepare("UPDATE projects SET color = ? WHERE id = 'p-new'");
    insert.run('#000000');
    update.run('#aB01Ff');
    expect(db.prepare("SELECT color FROM projects WHERE id = 'p-new'").get()).toEqual({
      color: '#aB01Ff',
    });

    for (const invalid of ['abcdef', '#abcde', '#abcdef0', '#abcg00', '#abc de', '#abcdeé', '#abcdef\u0000']) {
      expect(() => update.run(invalid)).toThrow(/CHECK constraint failed/);
    }
    db.exec("DELETE FROM projects WHERE id = 'p-new'");
    expect(() => insert.run('#12zz56')).toThrow(/CHECK constraint failed/);
    expect(() => db.exec(`
      INSERT INTO projects (id, user_id, name, name_key, color)
      VALUES ('p-duplicate', 'owner-a', 'Duplicate', 'planning', '#abcdef')
    `)).toThrow(/UNIQUE constraint failed/);
  });
});
