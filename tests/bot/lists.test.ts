import { afterEach, describe, expect, it } from 'vitest';
import { LIST_CURSOR_TTL_SECONDS } from '../../src/worker/bot/list-cursors';
import { TEXTS } from '../../src/worker/bot/view';
import {
  WEBHOOK_SECRET,
  callbackUpdate,
  createBotHarness,
  messageUpdate,
  type BotHarness,
} from './support/harness';

/**
 * BOT-03 · AC-17: списки по статусам и история DONE порциями.
 * Проверяется порядок групп приоритета, отсутствие пропусков при стабильных
 * данных, periods DONE и число скрытых задач.
 */

const harnesses: BotHarness[] = [];

function harness(): BotHarness {
  const created = createBotHarness();
  harnesses.push(created);
  return created;
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.close();
});

interface SeedTask {
  readonly summary: string;
  readonly status: 'BACKLOG' | 'IN_PROGRESS' | 'DONE';
  readonly priority: 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'NORMAL' | 'LOW';
  readonly completedAgoSeconds?: number;
  readonly createdAgoSeconds?: number;
}

function seed(bot: BotHarness, userId: string, tasks: readonly SeedTask[]): void {
  tasks.forEach((task, index) => {
    const createdAgo = task.createdAgoSeconds ?? 60;
    bot.sql(
      `INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version,
                          created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, '', ?, ?, 1, ?, ?, ?)`,
      `task-${index + 1}`,
      userId,
      index + 1,
      task.summary,
      task.status,
      task.priority,
      new Date((bot.now - createdAgo) * 1000).toISOString(),
      new Date((bot.now - createdAgo) * 1000).toISOString(),
      task.status === 'DONE'
        ? new Date((bot.now - (task.completedAgoSeconds ?? 60)) * 1000).toISOString()
        : null,
    );
  });
  bot.sql('UPDATE users SET next_task_no = ? WHERE id = ?', tasks.length + 1, userId);
}

async function click(bot: BotHarness, telegramId: number, data: string): Promise<void> {
  const response = await bot.webhook(callbackUpdate({ telegramId, data }), {
    secret: WEBHOOK_SECRET,
  });
  expect(response.status).toBe(200);
}

interface KeyboardButton {
  readonly text: string;
  readonly callback_data?: string;
}

function keyboard(bot: BotHarness): KeyboardButton[] {
  const markup = bot.lastSent()?.markup as
    | { inline_keyboard?: KeyboardButton[][] }
    | undefined;
  return markup?.inline_keyboard?.flat() ?? [];
}

function buttons(bot: BotHarness): string[] {
  return keyboard(bot)
    .map((button) => button.callback_data)
    .filter((value): value is string => typeof value === 'string');
}

describe('BOT-03 — списки по статусам', () => {
  it('«В работе» показывает только IN_PROGRESS и группирует по приоритету', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500004000' });
    const id = Number(user.telegramId);
    seed(bot, user.id, [
      { summary: 'Обычная', status: 'IN_PROGRESS', priority: 'NORMAL' },
      { summary: 'Блокер', status: 'IN_PROGRESS', priority: 'BLOCKER' },
      { summary: 'В бэклоге', status: 'BACKLOG', priority: 'BLOCKER' },
    ]);

    await bot.webhook(messageUpdate({ telegramId: id, text: 'В работе' }), { secret: WEBHOOK_SECRET });

    const text = bot.lastSent()?.text ?? '';
    expect(text).toContain('IN PROGRESS · всего 2');
    expect(text).not.toContain('В бэклоге');
    // Порядок групп: BLOCKER → NORMAL.
    expect(text.indexOf('BLOCKER')).toBeLessThan(text.indexOf('NORMAL'));
    expect(text).toContain('TSK-002');
  });

  it('страницы не пересекаются и не теряют строки', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500004010' });
    const id = Number(user.telegramId);
    seed(
      bot,
      user.id,
      Array.from({ length: 12 }, (_, index) => ({
        summary: `Задача ${index + 1}`,
        status: 'BACKLOG' as const,
        priority: 'NORMAL' as const,
        createdAgoSeconds: 60 + index * 60,
      })),
    );

    await click(bot, id, 'l:B7');
    const first = bot.lastSent()?.text ?? '';
    expect(first).toContain('На странице 10 из 12');
    const next = keyboard(bot).find((button) => button.text === 'Дальше')?.callback_data;
    expect(next).toBeDefined();

    await click(bot, id, next ?? '');
    const second = bot.lastSent()?.text ?? '';
    expect(second).toContain('На странице 2 из 12');
    expect(second).toContain('Это конец списка');
    expect(keyboard(bot).some((button) => button.text === 'Дальше')).toBe(false);

    const keys = [...first.matchAll(/TSK-\d{3}/g), ...second.matchAll(/TSK-\d{3}/g)].map(
      (match) => match[0],
    );
    expect(new Set(keys).size).toBe(12);
    expect(keys).toHaveLength(12);
  });

  it('пустой список сообщает об этом без кнопки «Дальше»', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500004020' });

    await click(bot, Number(user.telegramId), 'l:P7');

    expect(bot.lastSent()?.text).toContain(TEXTS.listEmpty);
    expect(keyboard(bot).some((button) => button.text === 'Дальше')).toBe(false);
  });
});

describe('BOT-03 — история DONE по периодам', () => {
  it('по умолчанию показывает 7 дней, считает скрытые и открывает 30 дней', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500004100' });
    const id = Number(user.telegramId);
    seed(bot, user.id, [
      { summary: 'Свежая', status: 'DONE', priority: 'NORMAL', completedAgoSeconds: 2 * 24 * 3600 },
      { summary: 'Старая', status: 'DONE', priority: 'NORMAL', completedAgoSeconds: 10 * 24 * 3600 },
    ]);

    await click(bot, id, 'l:D7');
    const week = bot.lastSent()?.text ?? '';
    expect(week).toContain('DONE · 7 дней · всего 1');
    expect(week).toContain('Свежая');
    expect(week).not.toContain('Старая');
    expect(week).toContain('Скрыто за пределами периода: 1');
    expect(buttons(bot)).toEqual(expect.arrayContaining(['l:Dt', 'l:D3', 'l:Da', 'm:l']));

    await click(bot, id, 'l:D3');
    const month = bot.lastSent()?.text ?? '';
    expect(month).toContain('DONE · 30 дней · всего 2');
    expect(month).toContain('Старая');

    await click(bot, id, 'l:Da');
    expect(bot.lastSent()?.text).toContain('DONE · Все · всего 2');
  });

  it('внутри приоритета новые завершения сверху', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500004110' });
    const id = Number(user.telegramId);
    seed(bot, user.id, [
      { summary: 'Раньше', status: 'DONE', priority: 'NORMAL', completedAgoSeconds: 3 * 3600 },
      { summary: 'Позже', status: 'DONE', priority: 'NORMAL', completedAgoSeconds: 3600 },
    ]);

    await click(bot, id, 'l:D7');
    const text = bot.lastSent()?.text ?? '';
    expect(text.indexOf('Позже')).toBeLessThan(text.indexOf('Раньше'));
  });
});

/**
 * Регрессия пагинации (TSK-008, цикл 2): при стабильном списке «Дальше» должна
 * доводить до конца без повторов и пропусков на объёме больше прежнего предела
 * смещения (1025 записей, 103 страницы по 10).
 */
describe('BOT-03 — пагинация большого списка', () => {
  it('1025 задач просматриваются до конца без повторов и пропусков', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500005000' });
    const id = Number(user.telegramId);
    const total = 1025;

    bot.sql(
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
       INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version,
                          created_at, updated_at)
       SELECT 'bulk-' || n, ?, n, 'Bulk task ' || n, '', 'BACKLOG', 'NORMAL', 1,
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
       FROM seq`,
      total,
      user.id,
    );
    bot.sql('UPDATE users SET next_task_no = ? WHERE id = ?', total + 1, user.id);

    await click(bot, id, 'l:B7');
    const keys: string[] = [];
    let pages = 0;

    for (;;) {
      const text = bot.lastSent()?.text ?? '';
      keys.push(...[...text.matchAll(/TSK-\d{3,}/g)].map((match) => match[0]));
      const next = keyboard(bot).find((button) => button.text === 'Дальше')?.callback_data;
      if (!next) break;
      pages += 1;
      expect(pages).toBeLessThanOrEqual(Math.ceil(total / 10) + 1);
      await click(bot, id, next);
    }

    expect(keys).toHaveLength(total);
    expect(new Set(keys).size).toBe(total);
    expect(keys[0]).toBe('TSK-1025');
    expect(keys.at(-1)).toBe('TSK-001');
    for (const button of keyboard(bot)) {
      if (button.callback_data) {
        expect(new TextEncoder().encode(button.callback_data).byteLength).toBeLessThanOrEqual(64);
      }
    }
  });
});

/**
 * Регрессия цикла 3: продолжение списка идёт по последней строке сортировки,
 * поэтому прежний предел смещения 100 000 больше ничего не ограничивает.
 * Проверяется страница сразу за этой границей и её конец.
 */
describe('BOT-03 — продолжение без предела смещения', () => {
  const total = 100_005;

  function seedBulk(bot: BotHarness, userId: string): void {
    bot.sql(
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
       INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version,
                          created_at, updated_at)
       SELECT 'bulk-' || n, ?, n, 'Bulk ' || n, '', 'BACKLOG', 'NORMAL', 1,
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
       FROM seq`,
      total,
      userId,
    );
    bot.sql('UPDATE users SET next_task_no = ? WHERE id = ?', total + 1, userId);
  }

  /** Серверный токен продолжения: позиция после строки с указанным task_no. */
  function seedCursor(
    bot: BotHarness,
    userId: string,
    token: string,
    taskNo: number,
    ttlSeconds = LIST_CURSOR_TTL_SECONDS,
  ): void {
    const created = new Date(bot.now * 1000).toISOString();
    const expires = new Date((bot.now + ttlSeconds) * 1000).toISOString();
    bot.sql(
      `INSERT INTO bot_list_cursors
         (token, user_id, status, period, priority, sort_at, task_no,
          lower_bound, upper_bound, created_at, expires_at)
       VALUES (?, ?, 'BACKLOG', '7d', 'NORMAL', '2026-01-01T00:00:00.000Z', ?, NULL, NULL, ?, ?)`,
      token,
      userId,
      taskNo,
      created,
      expires,
    );
  }

  it('продолжение работает на границе 100 000 и доходит до конца', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500007000' });
    const id = Number(user.telegramId);
    seedBulk(bot, user.id);

    const token = 'Kk'.repeat(11);
    seedCursor(bot, user.id, token, 16);

    await click(bot, id, `n:${token}`);
    const page = bot.lastSent()?.text ?? '';
    expect(page).toContain('BACKLOG · всего 100005');
    expect(page).toContain('На странице 10 из 100005');
    expect([...page.matchAll(/TSK-\d{3,}/g)].map((match) => match[0])).toEqual([
      'TSK-015',
      'TSK-014',
      'TSK-013',
      'TSK-012',
      'TSK-011',
      'TSK-010',
      'TSK-009',
      'TSK-008',
      'TSK-007',
      'TSK-006',
    ]);

    const next = keyboard(bot).find((button) => button.text === 'Дальше')?.callback_data;
    expect(next).toBeDefined();
    await click(bot, id, next ?? '');

    const lastPage = bot.lastSent()?.text ?? '';
    expect(lastPage).toContain('Это конец списка');
    expect([...lastPage.matchAll(/TSK-\d{3,}/g)].map((match) => match[0])).toEqual([
      'TSK-005',
      'TSK-004',
      'TSK-003',
      'TSK-002',
      'TSK-001',
    ]);
    expect(keyboard(bot).some((button) => button.text === 'Дальше')).toBe(false);
  }, 30_000);

  it('токен продолжения живёт 30 минут, затем даёт понятный отказ', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500007100' });
    const id = Number(user.telegramId);
    seedBulk(bot, user.id);
    const token = 'Mm'.repeat(11);
    seedCursor(bot, user.id, token, 100);

    // За 5 секунд до истечения страница доступна.
    bot.now += LIST_CURSOR_TTL_SECONDS - 5;
    await click(bot, id, `n:${token}`);
    expect(bot.lastSent()?.text).toContain('TSK-099');

    // Тот же токен после 30 минут отклоняется понятным отказом.
    bot.now += 6;
    await click(bot, id, `n:${token}`);
    expect(bot.lastSent()?.text).toBe(TEXTS.expiredButton);
  }, 30_000);
});

/**
 * Регрессия цикла 4: SQL-сортировка (`SORT DESC`) уводит строки без даты в
 * конец, поэтому курсор и предикат продолжения учитывают NULL: переход от
 * датированной строки к NULL и продолжение внутри группы NULL не теряют строк.
 */
describe('BOT-03 — строки без created_at', () => {
  function seedMixed(bot: BotHarness, userId: string, dated: number, undated: number): void {
    const total = dated + undated;
    for (let n = 1; n <= total; n += 1) {
      const hasDate = n <= dated;
      const createdAt = hasDate ? new Date((bot.now - n * 60) * 1000).toISOString() : null;
      bot.sql(
        `INSERT INTO tasks
           (id, user_id, task_no, summary, description, status, priority, version,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, '', 'BACKLOG', 'NORMAL', 1, ?, ?)`,
        `mixed-${n}`,
        userId,
        n,
        `Задача ${String(n).padStart(2, '0')}`,
        createdAt,
        createdAt,
      );
    }
    bot.sql('UPDATE users SET next_task_no = ? WHERE id = ?', total + 1, userId);
  }

  function pageKeys(bot: BotHarness): string[] {
    return [...(bot.lastSent()?.text ?? '').matchAll(/TSK-\d{3,}/g)].map((match) => match[0]);
  }

  it('переход от датированной строки к NULL не теряет строки', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500007200' });
    const id = Number(user.telegramId);
    seedMixed(bot, user.id, 5, 7);

    await click(bot, id, 'l:B7');
    const first = pageKeys(bot);
    expect(first).toHaveLength(10);
    expect(first).toEqual([
      'TSK-001',
      'TSK-002',
      'TSK-003',
      'TSK-004',
      'TSK-005',
      'TSK-012',
      'TSK-011',
      'TSK-010',
      'TSK-009',
      'TSK-008',
    ]);

    const next = keyboard(bot).find((button) => button.text === 'Дальше')?.callback_data;
    expect(next).toBeDefined();
    await click(bot, id, next ?? '');

    const second = pageKeys(bot);
    expect(second).toHaveLength(2);
    expect(second).toEqual(['TSK-007', 'TSK-006']);
    expect(bot.lastSent()?.text).toContain('Это конец списка');

    expect(new Set([...first, ...second]).size).toBe(12);
  });

  it('продолжение внутри группы NULL доходит до конца', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500007201' });
    const id = Number(user.telegramId);
    seedMixed(bot, user.id, 10, 2);

    await click(bot, id, 'l:B7');
    const first = pageKeys(bot);
    expect(first).toHaveLength(10);
    expect(first[9]).toBe('TSK-010');

    await click(bot, id, keyboard(bot).find((button) => button.text === 'Дальше')?.callback_data ?? '');
    const second = pageKeys(bot);
    expect(second).toEqual(['TSK-012', 'TSK-011']);
    expect(bot.lastSent()?.text).toContain('Это конец списка');
    expect(new Set([...first, ...second]).size).toBe(12);
  });
});
