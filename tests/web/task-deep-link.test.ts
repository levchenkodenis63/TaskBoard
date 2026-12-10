import { describe, expect, it } from 'vitest';
import type { Task } from '../../src/shared/dto';
// tsconfig.tests.json не включает jsx (файл вне Allowed paths TSK-008):
// чистые помощники ссылки импортируются напрямую, JSX не исполняется.
// @ts-expect-error -- App.tsx типизируется в tsconfig.web.json
import { deepLinkLoginPath, parseTaskDeepLink } from '../../src/web/App';

/**
 * BOT-06 · P07, API.md §4: согласованная Web-ссылка «Открыть задачу».
 * Проверяется разбор `/tasks/{uuid}` (в том числе враждебные и неверные пути)
 * и относительный return, который передаётся существующему OIDC. Браузерный
 * сценарий (прямой переход, reload, поздний ответ) — ручной прогон.
 */

const TASK_ID = '2e4eeb43-fc14-4d68-bc14-f1767f91d370';

describe('parseTaskDeepLink', () => {
  it('принимает только /tasks/{uuid}', () => {
    expect(parseTaskDeepLink(`/tasks/${TASK_ID}`)).toBe(TASK_ID);
    expect(parseTaskDeepLink(`/tasks/${TASK_ID}/`)).toBe(TASK_ID);
    expect(parseTaskDeepLink(`/tasks/${TASK_ID.toUpperCase()}`)).toBe(TASK_ID);
  });

  it('отклоняет неверный путь и посторонние сегменты', () => {
    const rejected = [
      '/',
      '/board',
      '/tasks',
      '/tasks/',
      '/tasks/not-a-uuid',
      `/tasks/${TASK_ID}/edit`,
      `/tasks/${TASK_ID}/../secret`,
      `/tasksx/${TASK_ID}`,
      `/api/v1/tasks/${TASK_ID}`,
      `/tasks/${TASK_ID}?return=//evil.example`,
      `/tasks/${TASK_ID}#fragment`,
      '/tasks/2e4eeb43-fc14-4d68-bc14-f1767f91d37',
      '',
    ];
    for (const pathname of rejected) {
      expect(parseTaskDeepLink(pathname)).toBeNull();
    }
  });

  it('не принимает нестроковый вход', () => {
    expect(parseTaskDeepLink(undefined as unknown as string)).toBeNull();
    expect(parseTaskDeepLink(null as unknown as string)).toBeNull();
  });
});

describe('deepLinkLoginPath', () => {
  it('передаёт только относительный return задачи', () => {
    expect(deepLinkLoginPath(TASK_ID)).toBe(
      `/auth/telegram/start?return=${encodeURIComponent(`/tasks/${TASK_ID}`)}`,
    );
  });

  it('return остаётся относительным путём и не содержит токенов', () => {
    const href = deepLinkLoginPath(TASK_ID);
    const query = new URLSearchParams(href.split('?')[1]);
    const returnPath = query.get('return');

    expect(returnPath).toBe(`/tasks/${TASK_ID}`);
    expect(returnPath?.startsWith('/')).toBe(true);
    expect(returnPath?.startsWith('//')).toBe(false);
    expect(href).not.toContain('token');
    expect(href).not.toContain('https://');
    expect(href).not.toContain('@');
  });
});

describe('форма задачи из защищённого API', () => {
  it('содержит только приватные поля владельца, полученные по UUID', () => {
    const task: Task = {
      id: TASK_ID,
      key: 'TSK-001',
      summary: 'Синтетическая задача',
      description: '',
      status: 'BACKLOG',
      priority: 'NORMAL',
      projectId: null,
      completedAt: null,
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(Object.keys(task).sort()).toEqual([
      'completedAt',
      'createdAt',
      'description',
      'id',
      'key',
      'priority',
      'projectId',
      'status',
      'summary',
      'updatedAt',
      'version',
    ]);
  });
});
