import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './support/harness';

/**
 * Выдача доски/истории (AC-08H и серверная часть AC-07P): периоды, проекты,
 * поиск скрытых, счётчики, сортировка и курсор.
 */

const BASE = Math.floor(Date.UTC(2026, 0, 10, 10, 0, 0) / 1000);

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

let harness: Harness;
let cookie: string | undefined;
let user: string;
let p1: string;
let p2: string;

function insertTask(row: {
  id: string;
  taskNo: number;
  summary: string;
  description?: string;
  status: 'BACKLOG' | 'IN_PROGRESS' | 'DONE';
  priority: 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'NORMAL' | 'LOW';
  createdAt: number;
  updatedAt?: number;
  completedAt?: number | null;
  projectId?: string | null;
}): void {
  harness.database.sqlite
    .prepare(
      `INSERT INTO tasks
         (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at, completed_at, project_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      user,
      row.taskNo,
      row.summary,
      row.description ?? '',
      row.status,
      row.priority,
      iso(row.createdAt),
      iso(row.updatedAt ?? row.createdAt),
      row.completedAt === null ? null : iso(row.completedAt ?? row.createdAt),
      row.projectId ?? null,
    );
}

async function list(query: string): Promise<Response> {
  return harness.request(`/api/v1/tasks${query}`, {
    headers: cookie ? { cookie } : {},
  });
}

beforeEach(async () => {
  harness = createHarness({ now: BASE });
  const login = await harness.login();
  cookie = login.sessionCookie;
  const userRow = harness.sql<{ id: string }>('SELECT id FROM users LIMIT 1')[0];
  if (!userRow) throw new Error('user not created');
  user = userRow.id;

  const insertProject = harness.database.sqlite.prepare(
    `INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, '#8b5cf6', 1, ?, ?)`,
  );
  p1 = 'aaaaaaaa-1111-4111-8111-111111111111';
  p2 = 'bbbbbbbb-2222-4222-8222-222222222222';
  insertProject.run(p1, user, 'Альфа', 'альфа', iso(BASE - 1000), iso(BASE - 1000));
  insertProject.run(p2, user, 'Бета', 'бета', iso(BASE - 1000), iso(BASE - 1000));

  // Активные.
  insertTask({ id: 'c0000000-0000-4000-8000-000000000001', taskNo: 1, summary: 'Бэклог один', status: 'BACKLOG', priority: 'NORMAL', createdAt: BASE, projectId: p1 });
  insertTask({ id: 'c0000000-0000-4000-8000-000000000002', taskNo: 2, summary: 'В работе', status: 'IN_PROGRESS', priority: 'CRITICAL', createdAt: BASE, projectId: p2 });
  insertTask({ id: 'c0000000-0000-4000-8000-000000000003', taskNo: 3, summary: 'Бэклог два', status: 'BACKLOG', priority: 'BLOCKER', createdAt: BASE + 10 });

  // DONE периода 7d и скрытые.
  insertTask({ id: 'c0000000-0000-4000-8000-000000000004', taskNo: 4, summary: 'Готово сегодня', status: 'DONE', priority: 'NORMAL', createdAt: BASE - 2000, completedAt: BASE - 3600 });
  insertTask({ id: 'c0000000-0000-4000-8000-000000000005', taskNo: 5, summary: 'Готово 6 дней', status: 'DONE', priority: 'MAJOR', createdAt: BASE - 6 * 86400, completedAt: BASE - 6 * 86400 });
  insertTask({ id: 'c0000000-0000-4000-8000-000000000006', taskNo: 6, summary: 'Уникальный старый', status: 'DONE', priority: 'LOW', createdAt: BASE - 8 * 86400, completedAt: BASE - 8 * 86400, projectId: p1 });
  insertTask({ id: 'c0000000-0000-4000-8000-000000000007', taskNo: 7, summary: 'Очень старый', status: 'DONE', priority: 'BLOCKER', createdAt: BASE - 40 * 86400, completedAt: BASE - 40 * 86400 });
  insertTask({ id: 'c0000000-0000-4000-8000-000000000008', taskNo: 8, summary: 'Straße задача', status: 'DONE', priority: 'LOW', createdAt: BASE - 5 * 86400, completedAt: BASE - 5 * 86400 });

  // Границы today в Europe/Moscow (полночь 2026-01-09T21:00:00Z).
  insertTask({ id: 'c0000000-0000-4000-8000-000000000009', taskNo: 9, summary: 'В полночь', status: 'DONE', priority: 'NORMAL', createdAt: BASE - 13 * 3600, completedAt: Math.floor(Date.UTC(2026, 0, 9, 21, 0, 0) / 1000) });
  insertTask({ id: 'c0000000-0000-4000-8000-000000000010', taskNo: 10, summary: 'До полуночи', status: 'DONE', priority: 'NORMAL', createdAt: BASE - 13 * 3600, completedAt: Math.floor(Date.UTC(2026, 0, 9, 20, 59, 59) / 1000) });
});

afterEach(() => {
  harness.close();
});

describe('GET /api/v1/tasks — периоды и счётчики', () => {
  it('по умолчанию 7d: активные + DONE периода, hiddenDone отдельно', async () => {
    const response = await list('');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      counts: { BACKLOG: number; IN_PROGRESS: number; DONE: number };
      hiddenDone: number;
      matched: number;
      tasks: Array<{ key: string }>;
    };
    expect(body.counts).toEqual({ BACKLOG: 2, IN_PROGRESS: 1, DONE: 5 });
    expect(body.hiddenDone).toBe(2);
    expect(body.matched).toBe(8);
    expect(body.tasks).toHaveLength(8);
  });

  it('30d и all изменяют границы DONE и hiddenDone', async () => {
    const thirty = (await (await list('?period=30d')).json()) as {
      counts: { DONE: number };
      hiddenDone: number;
      matched: number;
    };
    expect(thirty.counts.DONE).toBe(6);
    expect(thirty.hiddenDone).toBe(1);
    expect(thirty.matched).toBe(9);

    const all = (await (await list('?period=all')).json()) as {
      counts: { DONE: number };
      hiddenDone: number;
      matched: number;
    };
    expect(all.counts.DONE).toBe(7);
    expect(all.hiddenDone).toBe(0);
    expect(all.matched).toBe(10);
  });

  it('today с tz учитывает локальную полночь включительно', async () => {
    const moscow = (await (await list('?period=today&tz=Europe%2FMoscow')).json()) as {
      counts: { DONE: number };
      hiddenDone: number;
      tasks: Array<{ key: string }>;
    };
    // В периоде: «Готово сегодня» (task 4) и «В полночь» (task 9).
    expect(moscow.counts.DONE).toBe(2);
    expect(moscow.hiddenDone).toBe(5);
    expect(moscow.tasks.map((task) => task.key)).toEqual(
      expect.arrayContaining(['TSK-004', 'TSK-009']),
    );
  });

  it('неверная зона и недопустимые параметры — 400', async () => {
    expect((await list('?period=today&tz=Not/AZone')).status).toBe(400);
    expect((await list('?period=week')).status).toBe(400);
    expect((await list('?view=list')).status).toBe(400);
    expect((await list('?limit=0')).status).toBe(400);
    expect((await list('?limit=101')).status).toBe(400);
    expect((await list('?q=')).status).toBe(400);
  });
});

describe('GET /api/v1/tasks — проекты', () => {
  it('фильтрует all/none/uuid и отклоняет чужой projectId', async () => {
    const all = (await (await list('')).json()) as { matched: number };
    expect(all.matched).toBe(8);

    const none = (await (await list('?projectId=none')).json()) as {
      matched: number;
      counts: { BACKLOG: number; IN_PROGRESS: number; DONE: number };
    };
    expect(none.matched).toBeGreaterThan(0);

    const project = (await (await list(`?projectId=${p1}`)).json()) as {
      matched: number;
      counts: { BACKLOG: number; IN_PROGRESS: number; DONE: number };
    };
    expect(project.counts.BACKLOG).toBe(1);
    expect(project.counts.IN_PROGRESS).toBe(0);
    expect(project.counts.DONE).toBe(0);
    expect(project.matched).toBe(1);

    const foreign = await list('?projectId=cccccccc-3333-4333-8333-333333333333');
    expect(foreign.status).toBe(404);
  });
});

describe('GET /api/v1/tasks — поиск', () => {
  it('находит скрытую DONE и по названию проекта/ключу', async () => {
    const hidden = (await (await list('?q=%D0%A3%D0%BD%D0%B8%D0%BA%D0%B0%D0%BB%D1%8C%D0%BD%D1%8B%D0%B9')).json()) as {
      matched: number;
      tasks: Array<{ key: string }>;
    };
    expect(hidden.matched).toBe(1);
    expect(hidden.tasks[0]?.key).toBe('TSK-006');

    const byKey = (await (await list('?q=TSK-006')).json()) as { matched: number };
    expect(byKey.matched).toBe(1);

    const byProject = (await (await list('?q=%D0%B0%D0%BB%D1%8C%D1%84%D0%B0')).json()) as {
      matched: number;
      tasks: Array<{ key: string }>;
    };
    expect(byProject.matched).toBe(2);
    expect(byProject.tasks.map((task) => task.key).sort()).toEqual(['TSK-001', 'TSK-006']);

    const folded = (await (await list('?q=strasse')).json()) as { matched: number };
    expect(folded.matched).toBe(1);
  });

  it('поиск использует полный Unicode folding и находит скрытую DONE', async () => {
    insertTask({
      id: 'c0000000-0000-4000-8000-000000000011',
      taskNo: 11,
      summary: 'ΟΣΑΛΟΣ',
      status: 'DONE',
      priority: 'NORMAL',
      createdAt: BASE - 9 * 86400,
      completedAt: BASE - 9 * 86400,
    });

    const response = await list('?q=%CE%BF%CF%83%CE%B1%CE%BB%CE%BF%CF%82');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { matched: number; tasks: Array<{ key: string }> };
    expect(body.matched).toBe(1);
    expect(body.tasks[0]?.key).toBe('TSK-011');
  });

  it('q несовместим с history', async () => {
    const response = await list('?view=history&q=test');
    expect(response.status).toBe(400);
  });
});

describe('GET /api/v1/tasks — история', () => {
  it('history возвращает только DONE старше периода, all пусто', async () => {
    const history = (await (await list('?view=history')).json()) as {
      matched: number;
      tasks: Array<{ key: string; completedAt: string }>;
    };
    expect(history.matched).toBe(2);
    expect(history.tasks.every((task) => task.completedAt < iso(BASE - 7 * 86400))).toBe(true);

    const empty = (await (await list('?view=history&period=all')).json()) as { matched: number; tasks: unknown[] };
    expect(empty.matched).toBe(0);
    expect(empty.tasks).toEqual([]);
  });
});

describe('GET /api/v1/tasks — границы DONE по моменту времени', () => {
  it('сегодня в Pacific/Auckland учитывает смену смещения', async () => {
    // 5 апреля 2026, 01:00 местного времени = 4 апреля 12:00Z.
    const local = createHarness({
      now: Math.floor(Date.parse('2026-04-04T12:00:00Z') / 1000),
    });
    try {
      const login = await local.login();
      const cookie = login.sessionCookie;
      const localUser = local.sql<{ id: string }>('SELECT id FROM users LIMIT 1')[0];
      if (!localUser) throw new Error('user not created');
      const user = localUser.id;

      const insert = local.database.sqlite.prepare(
        `INSERT INTO tasks
           (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, '', 'DONE', 'NORMAL', 1, ?, ?, ?)`,
      );
      // Местная полночь в Pacific/Auckland — 2026-04-04T11:00:00Z.
      insert.run('d-before', user, 1, 'До полуночи', '2026-04-04T10:00:00Z', '2026-04-04T10:00:00Z', '2026-04-04T10:59:59Z');
      insert.run('d-at', user, 2, 'В полночь', '2026-04-04T10:00:00Z', '2026-04-04T10:00:00Z', '2026-04-04T11:00:00Z');

      const response = await local.request('/api/v1/tasks?period=today&tz=Pacific%2FAuckland', {
        headers: cookie ? { cookie } : {},
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        counts: { DONE: number };
        hiddenDone: number;
        tasks: Array<{ key: string }>;
      };
      expect(body.counts.DONE).toBe(1);
      expect(body.hiddenDone).toBe(1);
      expect(body.tasks.map((task) => task.key)).toEqual(['TSK-002']);
    } finally {
      local.close();
    }
  });

  it('Z и .000Z считаются одним моментом на границе 7d и сортируются по task_no', async () => {
    const boundary = new Date((BASE - 7 * 86400) * 1000).toISOString();
    const insert = harness.database.sqlite.prepare(
      `INSERT INTO tasks
         (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, '', 'DONE', 'NORMAL', 1, ?, ?, ?)`,
    );
    insert.run('e0000000-0000-4000-8000-000000000001', user, 12, 'Формат Z', boundary, boundary, '2026-01-03T10:00:00Z');
    insert.run('e0000000-0000-4000-8000-000000000002', user, 13, 'Формат .000Z', boundary, boundary, '2026-01-03T10:00:00.000Z');

    const response = await list('?period=7d&limit=100');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      counts: { DONE: number };
      hiddenDone: number;
      matched: number;
      tasks: Array<{ key: string }>;
    };
    expect(body.counts.DONE).toBe(7);
    expect(body.hiddenDone).toBe(2);
    expect(body.matched).toBe(10);

    const keys = body.tasks.map((task) => task.key);
    expect(keys.indexOf('TSK-013')).toBeLessThan(keys.indexOf('TSK-012'));
  });
});

describe('GET /api/v1/tasks — большой набор и несколько страниц', () => {
  it('board не теряет и не дублирует задачи на 128 строках', async () => {
    for (let index = 0; index < 120; index += 1) {
      insertTask({
        id: `f0000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        taskNo: 100 + index,
        summary: `Массовая ${index}`,
        status: 'BACKLOG',
        priority: 'NORMAL',
        createdAt: BASE + 1000 + index,
      });
    }

    const seen = new Set<string>();
    let pages = 0;
    let cursor: string | null = null;
    for (;;) {
      const query = cursor ? `?limit=25&cursor=${encodeURIComponent(cursor)}` : '?limit=25';
      const response = await list(query);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        matched: number;
        tasks: Array<{ id: string }>;
        nextCursor: string | null;
      };
      expect(body.matched).toBe(128);
      for (const task of body.tasks) {
        expect(seen.has(task.id)).toBe(false);
        seen.add(task.id);
      }
      pages += 1;
      cursor = body.nextCursor;
      if (!cursor) break;
      expect(pages).toBeLessThanOrEqual(6);
    }
    expect(pages).toBe(6);
    expect(seen.size).toBe(128);
  });

  it('поиск по ключам сортировки не теряет и не дублирует совпадения', async () => {
    for (let index = 0; index < 60; index += 1) {
      insertTask({
        id: `f1000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        taskNo: 200 + index,
        summary: `Поисковая фраза ${index}`,
        status: index % 2 === 0 ? 'DONE' : 'BACKLOG',
        priority: 'NORMAL',
        createdAt: BASE + 2000 + index,
        completedAt: index % 2 === 0 ? BASE - 10 * 86400 + index : null,
      });
    }

    const seen = new Set<string>();
    let pages = 0;
    let cursor: string | null = null;
    for (;;) {
      const query = cursor
        ? `?q=%D0%9F%D0%BE%D0%B8%D1%81%D0%BA%D0%BE%D0%B2%D0%B0%D1%8F&limit=20&cursor=${encodeURIComponent(cursor)}`
        : '?q=%D0%9F%D0%BE%D0%B8%D1%81%D0%BA%D0%BE%D0%B2%D0%B0%D1%8F&limit=20';
      const response = await list(query);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        matched: number;
        tasks: Array<{ id: string }>;
        nextCursor: string | null;
      };
      expect(body.matched).toBe(60);
      for (const task of body.tasks) {
        expect(seen.has(task.id)).toBe(false);
        seen.add(task.id);
      }
      pages += 1;
      cursor = body.nextCursor;
      if (!cursor) break;
      expect(pages).toBeLessThanOrEqual(3);
    }
    expect(pages).toBe(3);
    expect(seen.size).toBe(60);
  });
});

describe('GET /api/v1/tasks — пагинация и курсор', () => {
  it('страницы не пересекаются и заканчиваются null', async () => {
    const firstResponse = await list('?limit=3');
    const first = (await firstResponse.json()) as { tasks: Array<{ id: string }>; nextCursor: string | null };
    expect(first.tasks).toHaveLength(3);
    expect(first.nextCursor).not.toBeNull();

    const second = (await (await list(`?limit=3&cursor=${encodeURIComponent(first.nextCursor ?? '')}`)).json()) as {
      tasks: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(second.tasks).toHaveLength(3);

    const firstIds = first.tasks.map((task) => task.id);
    const secondIds = second.tasks.map((task) => task.id);
    expect(firstIds.some((id) => secondIds.includes(id))).toBe(false);

    const third = (await (await list(`?limit=3&cursor=${encodeURIComponent(second.nextCursor ?? '')}`)).json()) as {
      tasks: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(third.tasks.length).toBeGreaterThan(0);
    expect(third.nextCursor).toBeNull();
  });

  it('повреждённый и несовместимый курсор — 400', async () => {
    expect((await list('?cursor=abc')).status).toBe(400);

    const first = (await (await list('?limit=3')).json()) as { nextCursor: string | null };
    const incompatible = await list(`?limit=4&cursor=${encodeURIComponent(first.nextCursor ?? '')}`);
    expect(incompatible.status).toBe(400);
  });

  it('курсор с некорректной позицией сортировки — 400', async () => {
    const lower = new Date((BASE - 7 * 86400) * 1000).toISOString();
    const upper = new Date(BASE * 1000).toISOString();
    const base = {
      v: 2,
      userId: user,
      projectId: null,
      period: '7d',
      tz: 'UTC',
      view: 'board',
      q: null,
      limit: 3,
      lowerBound: lower,
      upperBound: upper,
    };

    const badSort = Buffer.from(
      JSON.stringify({ ...base, lastStatus: 'DONE', lastPriority: 'NORMAL', lastSort: 'not-a-date', lastTaskNo: 1 }),
    ).toString('base64url');
    expect((await list(`?cursor=${encodeURIComponent(badSort)}`)).status).toBe(400);

    const badStatus = Buffer.from(
      JSON.stringify({ ...base, lastStatus: 'ARCHIVED', lastPriority: 'NORMAL', lastSort: lower, lastTaskNo: 1 }),
    ).toString('base64url');
    expect((await list(`?cursor=${encodeURIComponent(badStatus)}`)).status).toBe(400);
  });

  it('курсор другого пользователя — 400', async () => {
    const first = (await (await list('?limit=3')).json()) as { nextCursor: string | null };

    harness.provider.claimsOverrides = { sub: 'sub-user-b', id: 200600 };
    const loginB = await harness.login();
    const foreignCookie = loginB.sessionCookie;

    const response = await harness.request(
      `/api/v1/tasks?limit=3&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
      { headers: foreignCookie ? { cookie: foreignCookie } : {} },
    );
    expect(response.status).toBe(400);
  });
});
