import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, sqliteD1 } from './support/d1';
import { createTask, updateTask } from '../src/worker/services/tasks';
import { createProject, deleteProject, updateProject } from '../src/worker/services/projects';

/**
 * Гонки проектов на двух подключениях к одной файловой SQLite:
 * одинаковые имена, rename/rename и обе очередности assign/delete.
 */

const NOW = 1_800_000_000;
const USER = '11111111-1111-4111-8111-111111111111';

let dir: string;
let path: string;
let sqlite1: DatabaseSync;
let sqlite2: DatabaseSync;
let db1: D1Database;
let db2: D1Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'taskboard-projects-'));
  path = join(dir, 'test.sqlite');
  sqlite1 = new DatabaseSync(path);
  sqlite1.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  applyMigrations(sqlite1);
  sqlite1
    .prepare(
      `INSERT INTO users (id, telegram_id, oidc_sub, phone, created_at, updated_at, next_task_no)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(USER, 'tg-user', 'sub-user', '+10000000000', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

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

describe('гонки имён проектов', () => {
  it('параллельное создание эквивалентных имён — один успех, один 409', async () => {
    const [left, right] = await Promise.all([
      createProject(db1, USER, { name: 'Straße', nameKey: 'strasse', color: '#8b5cf6' }, NOW),
      createProject(db2, USER, { name: 'STRASSE', nameKey: 'strasse', color: '#3b82f6' }, NOW),
    ]);

    const ok = [left, right].filter((result) => result.ok);
    const conflict = [left, right].filter((result) => !result.ok);
    expect(ok).toHaveLength(1);
    expect(conflict).toHaveLength(1);
    expect(conflict[0] && conflict[0].ok === false && conflict[0].reason).toBe('name_conflict');
  });

  it('rename/rename с одной версией — один успех, один VERSION_CONFLICT', async () => {
    const created = await createProject(db1, USER, { name: 'Старое', nameKey: 'старое', color: '#8b5cf6' }, NOW);
    if (!created.ok) throw new Error('project not created');
    const project = created.project;

    const [left, right] = await Promise.all([
      updateProject(db1, USER, project.id, { version: 1, name: 'Левое', nameKey: 'левое' }, NOW + 1),
      updateProject(db2, USER, project.id, { version: 1, name: 'Правое', nameKey: 'правое' }, NOW + 2),
    ]);

    const ok = [left, right].filter((result) => result.ok);
    const conflict = [left, right].find((result) => !result.ok);
    expect(ok).toHaveLength(1);
    expect(conflict && conflict.ok === false && conflict.reason).toBe('version_conflict');
  });
});

describe('ответ записи при конкурентном изменении', () => {
  it('updateProject возвращает записанный DTO, даже если проект удалён сразу после записи', async () => {
    const created = await createProject(db1, USER, { name: 'Старое', nameKey: 'старое', color: '#8b5cf6' }, NOW);
    if (!created.ok) throw new Error('project not created');

    const [updated] = await Promise.all([
      updateProject(db1, USER, created.project.id, { version: 1, name: 'Новое', nameKey: 'новое' }, NOW + 1),
      (() => {
        sqlite2.prepare('DELETE FROM projects WHERE id = ?').run(created.project.id);
      })(),
    ]);

    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.project.version).toBe(2);
      expect(updated.project.name).toBe('Новое');
    }
  });
});

describe('обе очередности назначения и удаления проекта', () => {
  it('сначала назначение, затем удаление: задача сохраняется без проекта с версией выше', async () => {
    const project = await createProject(db1, USER, { name: 'Проект', nameKey: 'проект', color: '#8b5cf6' }, NOW);
    if (!project.ok) throw new Error('project not created');
    const task = await createTask(db1, USER, { summary: 'Задача', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: null }, NOW);
    if (!task.ok) throw new Error('task not created');

    const assigned = await updateTask(db1, USER, task.task.id, { version: 1, projectId: project.project.id }, NOW);
    expect(assigned.ok).toBe(true);

    const removed = await deleteProject(db1, USER, project.project.id, project.project.version, NOW + 10);
    expect(removed.ok).toBe(true);

    const row = sqlite1
      .prepare('SELECT project_id, version FROM tasks WHERE id = ?')
      .get(task.task.id) as { project_id: string | null; version: number };
    expect(row.project_id).toBeNull();
    expect(row.version).toBe(3);
  });

  it('сначала удаление, затем назначение: назначение возвращает project_not_found', async () => {
    const project = await createProject(db1, USER, { name: 'Проект', nameKey: 'проект', color: '#8b5cf6' }, NOW);
    if (!project.ok) throw new Error('project not created');
    const task = await createTask(db1, USER, { summary: 'Задача', description: '', status: 'BACKLOG', priority: 'NORMAL', projectId: project.project.id }, NOW);
    if (!task.ok) throw new Error('task not created');

    const removed = await deleteProject(db1, USER, project.project.id, project.project.version, NOW + 10);
    expect(removed.ok).toBe(true);

    const versionAfterDelete = (
      sqlite1.prepare('SELECT version FROM tasks WHERE id = ?').get(task.task.id) as { version: number }
    ).version;
    const assigned = await updateTask(db1, USER, task.task.id, { version: versionAfterDelete, projectId: project.project.id }, NOW + 20);
    expect(assigned.ok).toBe(false);
    expect(assigned.ok === false && assigned.reason).toBe('project_not_found');

    const row = sqlite1
      .prepare('SELECT project_id, version FROM tasks WHERE id = ?')
      .get(task.task.id) as { project_id: string | null; version: number };
    expect(row.project_id).toBeNull();
    expect(row.version).toBe(2);
  });
});
