import { afterEach, describe, expect, it } from 'vitest';
import {
  MENU_BOARD,
  MENU_LIST,
  MENU_NEW,
  MENU_WIP,
  TEXTS,
} from '../../src/worker/bot/view';
import { WEBHOOK_SECRET, createBotHarness, messageUpdate, type BotHarness } from './support/harness';

/**
 * BOT-01 · AC-16, AC-03/05: быстрый ввод от привязанного OIDC-пользователя.
 * Пользователь создаётся синтетическим SQL-владельцем; проверяется общая
 * идентичность, defaults, валидация ввода, команды, меню и медиа.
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

async function send(bot: BotHarness, telegramId: number, text: string): Promise<void> {
  const response = await bot.webhook(messageUpdate({ telegramId, text }), { secret: WEBHOOK_SECRET });
  expect(response.status).toBe(200);
}

describe('BOT-01 — создание задачи обычным текстом', () => {
  it('создаёт одну задачу с defaults и показывает её на той же доске Web', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '5123456789012' });

    await send(bot, Number(user.telegramId), 'Позвонить клиенту');

    const tasks = bot.sql<{
      user_id: string;
      task_no: number;
      summary: string;
      description: string;
      status: string;
      priority: string;
      project_id: string | null;
      version: number;
      completed_at: string | null;
    }>('SELECT * FROM tasks');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      user_id: 'user-a',
      task_no: 1,
      summary: 'Позвонить клиенту',
      description: '',
      status: 'BACKLOG',
      priority: 'NORMAL',
      project_id: null,
      version: 1,
      completed_at: null,
    });
    // Большая Telegram ID хранится строкой без 32-битного сужения.
    expect(bot.sql('SELECT telegram_id FROM users')).toEqual([{ telegram_id: '5123456789012' }]);
    expect(bot.sql('SELECT next_task_no FROM users')).toEqual([{ next_task_no: 2 }]);

    // Подтверждение содержит TSK-key и действия карточки.
    const card = bot.lastSent();
    expect(card?.text).toContain('TSK-001');
    expect(card?.text).toContain('Позвонить клиенту');
    expect(JSON.stringify(card?.markup)).toContain('Открыть задачу');

    // Та же доска Web: задача видна через действующий защищённый API.
    const cookie = await bot.webSession(user.id);
    const board = await bot.webRequest('/api/v1/tasks?view=board&period=7d', cookie);
    expect(board.status).toBe(200);
    const snapshot = (await board.json()) as { tasks: Array<{ key: string; summary: string }> };
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0]).toMatchObject({ key: 'TSK-001', summary: 'Позвонить клиенту' });
  });

  it('приводит Summary к trim и считает лимит в code points', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500000100' });

    await send(bot, Number(user.telegramId), '   Пробелы вокруг   ');
    expect(bot.sql('SELECT summary FROM tasks')).toEqual([{ summary: 'Пробелы вокруг' }]);

    await send(bot, Number(user.telegramId), '🔥'.repeat(200));
    expect(bot.sql('SELECT COUNT(*) AS count FROM tasks')).toEqual([{ count: 2 }]);
  });

  it('отклоняет пустой и слишком длинный ввод без создания задачи', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500000110' });

    await send(bot, Number(user.telegramId), '    ');
    expect(bot.lastSent()?.text).toBe(TEXTS.summaryRequired);

    await send(bot, Number(user.telegramId), 'a'.repeat(201));
    expect(bot.lastSent()?.text).toBe(TEXTS.summaryTooLong);

    expect(bot.count('tasks')).toBe(0);
  });

  it('непривязанный пользователь получает рабочую ссылку входа без записи', async () => {
    const bot = harness();

    await send(bot, 500000120, 'Задача без привязки');

    const sent = bot.lastSent();
    expect(sent?.text).toBe(TEXTS.unlinked);
    expect(JSON.stringify(sent?.markup)).toContain('https://taskboard.example/auth/telegram/start');

    // Ссылка действительно обслуживается действующим OIDC-маршрутом.
    const login = await bot.webRequest('/auth/telegram/start');
    expect([302, 503]).toContain(login.status);
    expect(login.headers.get('location') ?? '').not.toContain('undefined');

    expect(bot.count('users')).toBe(0);
    expect(bot.count('tasks')).toBe(0);
    expect(bot.count('sessions')).toBe(0);
  });

  it('разные Telegram ID с одинаковым телефоном и разными sub не объединяются', async () => {
    const bot = harness();
    const first = bot.addUser({
      id: 'user-a',
      telegramId: '500000130',
      oidcSub: 'sub-a',
      phone: '+79990000001',
    });
    const second = bot.addUser({
      id: 'user-b',
      telegramId: '500000131',
      oidcSub: 'sub-b',
      phone: '+79990000001',
    });

    await send(bot, Number(first.telegramId), 'Задача A');
    await send(bot, Number(second.telegramId), 'Задача B');

    const rows = bot.sql<{ user_id: string; summary: string }>(
      'SELECT user_id, summary FROM tasks ORDER BY task_no',
    );
    expect(rows).toEqual([
      { user_id: 'user-a', summary: 'Задача A' },
      { user_id: 'user-b', summary: 'Задача B' },
    ]);

    const cookie = await bot.webSession(first.id);
    const board = await bot.webRequest('/api/v1/tasks?view=board&period=7d', cookie);
    const snapshot = (await board.json()) as { tasks: Array<{ summary: string }> };
    expect(snapshot.tasks.map((task) => task.summary)).toEqual(['Задача A']);
  });
});

describe('BOT-01 — команды, меню и медиа не создают задачи', () => {
  it('команды и их Telegram-суффиксы обрабатываются как команды', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500000140' });
    const id = Number(user.telegramId);

    for (const text of ['/start', '/help', '/cancel', '/start@taskboard_bot', '/help@taskboard_bot', '/unknown']) {
      await send(bot, id, text);
    }

    expect(bot.count('tasks')).toBe(0);
    expect(bot.api.sent().length).toBeGreaterThan(0);
    // /start и /help отвечают меню, /cancel — «нечего отменять».
    expect(bot.api.sent().some((message) => message.text === TEXTS.nothingToCancel)).toBe(true);
    expect(bot.api.sent().some((message) => message.text === TEXTS.unknownCommand)).toBe(true);
  });

  it('кнопки меню не становятся задачами', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500000150' });
    const id = Number(user.telegramId);

    await send(bot, id, MENU_NEW);
    expect(bot.lastSent()?.text).toBe(TEXTS.promptNewTask);

    await send(bot, id, MENU_LIST);
    expect(JSON.stringify(bot.lastSent()?.markup)).toContain('BACKLOG');

    await send(bot, id, MENU_WIP);
    expect(bot.lastSent()?.text).toContain('IN PROGRESS');

    await send(bot, id, MENU_BOARD);
    expect(JSON.stringify(bot.lastSent()?.markup)).toContain('https://taskboard.example/');

    expect(bot.count('tasks')).toBe(0);
  });

  it('медиа и caption получают подсказку и не создают задачу', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500000160' });
    const id = Number(user.telegramId);

    await bot.webhook(messageUpdate({ telegramId: id, media: true }), { secret: WEBHOOK_SECRET });
    expect(bot.lastSent()?.text).toBe(TEXTS.mediaHint);

    await bot.webhook(messageUpdate({ telegramId: id, caption: 'Подпись к фото', media: true }), {
      secret: WEBHOOK_SECRET,
    });
    expect(bot.lastSent()?.text).toBe(TEXTS.mediaHint);

    await bot.webhook(messageUpdate({ telegramId: id, caption: 'Подпись без медиа' }), {
      secret: WEBHOOK_SECRET,
    });
    expect(bot.lastSent()?.text).toBe(TEXTS.mediaHint);

    expect(bot.count('tasks')).toBe(0);
  });

  it('в ответе нет телефона, токена и внутренних идентификаторов', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500000170', phone: '+79995550000' });
    await send(bot, 500000170, 'Секретная задача');

    const payload = JSON.stringify(bot.api.calls);
    expect(payload).not.toContain('+79995550000');
    expect(payload).not.toContain('123456789:synthetic-bot-token');
    expect(payload).not.toContain(WEBHOOK_SECRET);
  });
});
