import { afterEach, describe, expect, it } from 'vitest';
import {
  BOT_WRITE_MAX_ATTEMPTS,
  BOT_WRITE_WINDOW_SECONDS,
} from '../../src/worker/bot/rate-limit';
import { BOT_UPDATE_RETENTION_SECONDS } from '../../src/worker/bot/store';
import { TEXTS } from '../../src/worker/bot/view';
import { createFailingDatabase } from '../support/d1';
import {
  callbackUpdate,
  createBotHarness,
  messageUpdate,
  nextUpdateId,
  type BotHarness,
} from './support/harness';

/**
 * BOT-02 · AC-16, AC-08: повторы и сбои. Дедупликация и мутация входят в один
 * batch, поэтому дубль атомарно откатывается, а ошибка D1 не принимается за
 * дубликат. Проверяются номер задачи, счётчик и версия.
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

function tasksOf(bot: BotHarness): Array<{ task_no: number; summary: string; version: number }> {
  return bot.sql('SELECT task_no, summary, version FROM tasks ORDER BY task_no');
}

describe('BOT-02 — дедупликация Update', () => {
  it('последовательный повтор того же update_id создаёт одну задачу и один ответ', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500001000' });
    const update = messageUpdate({ updateId: 111_001, telegramId: 500001000, text: 'Одна задача' });

    const first = await bot.webhook(update);
    const second = await bot.webhook(update);
    const third = await bot.webhook(update);

    expect([first.status, second.status, third.status]).toEqual([200, 200, 200]);
    expect(tasksOf(bot)).toEqual([{ task_no: 1, summary: 'Одна задача', version: 1 }]);
    expect(bot.sql('SELECT next_task_no FROM users')).toEqual([{ next_task_no: 2 }]);
    expect(bot.count('bot_updates')).toBe(1);
    expect(bot.api.sent()).toHaveLength(1);
  });

  it('параллельный повтор того же update_id создаёт одну задачу', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500001010' });
    const update = messageUpdate({ updateId: 111_002, telegramId: 500001010, text: 'Гонка' });

    const responses = await Promise.all([
      bot.webhook(update),
      bot.webhook(update),
      bot.webhook(update),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(tasksOf(bot)).toHaveLength(1);
    expect(bot.sql('SELECT next_task_no FROM users')).toEqual([{ next_task_no: 2 }]);
  });

  it('два разных Update одновременно создают две задачи без пропуска номера', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500001020' });

    await Promise.all([
      bot.webhook(
        messageUpdate({ updateId: nextUpdateId(), telegramId: 500001020, text: 'Первая' }),
      ),
      bot.webhook(
        messageUpdate({ updateId: nextUpdateId(), telegramId: 500001020, text: 'Вторая' }),
      ),
    ]);

    expect(tasksOf(bot).map((task) => task.task_no)).toEqual([1, 2]);
    expect(bot.sql('SELECT next_task_no FROM users')).toEqual([{ next_task_no: 3 }]);
  });

  it('Telegram 429 после commit не повторяет запись и не дублирует задачу', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500001030' });
    const update = messageUpdate({ updateId: 111_003, telegramId: 500001030, text: 'Без доставки' });
    bot.api.status = 429;

    const response = await bot.webhook(update);
    expect(response.status).toBe(200);
    expect(tasksOf(bot)).toHaveLength(1);

    // Telegram повторяет доставку: дубль не создаёт вторую задачу и второй ответ.
    bot.api.reset();
    const redelivery = await bot.webhook(update);
    expect(redelivery.status).toBe(200);
    expect(tasksOf(bot)).toHaveLength(1);
    expect(bot.api.sent()).toHaveLength(0);
  });

  it('сетевой сбой Telegram после commit не отменяет запись', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500001040' });
    bot.api.offline = true;

    const response = await bot.webhook(
      messageUpdate({ updateId: 111_004, telegramId: 500001040, text: 'Сеть недоступна' }),
    );

    expect(response.status).toBe(200);
    expect(tasksOf(bot)).toHaveLength(1);
    expect(bot.count('bot_updates')).toBe(1);
  });

  it('дубль callback не меняет версию дважды', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500001050' });
    await bot.webhook(messageUpdate({ telegramId: Number(user.telegramId), text: 'Задача' }));
    const taskId = (
      bot.sql<{ id: string }>('SELECT id FROM tasks')[0] as { id: string }
    ).id;

    const update = callbackUpdate({
      updateId: 111_005,
      telegramId: Number(user.telegramId),
      data: `s:P:${taskId}:1`,
    });
    await bot.webhook(update);
    await bot.webhook(update);

    expect(bot.sql('SELECT status, version FROM tasks WHERE id = ?', taskId)).toEqual([
      { status: 'IN_PROGRESS', version: 2 },
    ]);
    expect(bot.api.answers()).toHaveLength(1);
  });
});

describe('BOT-02 — сбои D1 и границы хранения', () => {
  it('ошибка D1 после отметки дедупликации откатывает batch и допускает повтор', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500001060' });
    const update = messageUpdate({ updateId: 111_006, telegramId: 500001060, text: 'После сбоя' });

    bot.env = { ...bot.env, DB: createFailingDatabase(bot.database.db, 'INSERT INTO tasks') };
    const failed = await bot.webhook(update);

    // Сбой не признан дублем: маршрут отвечает 500, чтобы Telegram повторил доставку.
    expect(failed.status).toBe(500);
    expect(tasksOf(bot)).toHaveLength(0);
    expect(bot.count('bot_updates')).toBe(0);
    expect(bot.sql('SELECT next_task_no FROM users')).toEqual([{ next_task_no: 1 }]);

    bot.env = { ...bot.env, DB: bot.database.db };
    const retried = await bot.webhook(update);

    expect(retried.status).toBe(200);
    expect(tasksOf(bot)).toHaveLength(1);
    expect(bot.sql('SELECT next_task_no FROM users')).toEqual([{ next_task_no: 2 }]);
    expect(bot.count('bot_updates')).toBe(1);
  });

  it('сбой записи состояния не оставляет задачу созданной без отметки', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500001070' });
    bot.env = {
      ...bot.env,
      DB: createFailingDatabase(bot.database.db, 'UPDATE users SET next_task_no'),
    };

    const response = await bot.webhook(
      messageUpdate({ updateId: 111_007, telegramId: 500001070, text: 'Сбой счётчика' }),
    );

    expect(response.status).toBe(500);
    // Номер задачи и счётчик меняются только вместе.
    expect(tasksOf(bot)).toHaveLength(0);
    expect(bot.sql('SELECT next_task_no FROM users')).toEqual([{ next_task_no: 1 }]);
    expect(bot.count('bot_updates')).toBe(0);
  });

  it('удаляет истёкшие отметки и сохраняет свежие', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500001080' });
    const nowIso = new Date(bot.now * 1000).toISOString();
    const oldIso = new Date((bot.now - BOT_UPDATE_RETENTION_SECONDS - 60) * 1000).toISOString();

    bot.sql(
      'INSERT INTO bot_updates (update_id, processed_at) VALUES (?, ?), (?, ?)',
      'expired-1',
      oldIso,
      'recent-1',
      nowIso,
    );

    await bot.webhook(
      messageUpdate({ updateId: 111_008, telegramId: 500001080, text: 'Уборка' }),
    );

    const ids = bot
      .sql<{ update_id: string }>('SELECT update_id FROM bot_updates ORDER BY update_id')
      .map((row) => row.update_id);
    expect(ids).toEqual(['111008', 'recent-1']);
  });

  it('истёкший режим редактирования не перехватывает текст', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500001090' });
    await bot.webhook(messageUpdate({ telegramId: Number(user.telegramId), text: 'Первая' }));
    const taskId = (bot.sql<{ id: string }>('SELECT id FROM tasks')[0] as { id: string }).id;
    const version = (bot.sql<{ version: number }>('SELECT version FROM tasks')[0] as { version: number })
      .version;

    await bot.webhook(
      callbackUpdate({ telegramId: Number(user.telegramId), data: `f:s:${taskId}` }),
    );
    expect(bot.count('bot_state')).toBe(1);

    // Через 11 минут режим истёк: обычный текст снова создаёт задачу.
    bot.now += 11 * 60;
    await bot.webhook(messageUpdate({ telegramId: Number(user.telegramId), text: 'После таймаута' }));

    expect(tasksOf(bot).map((task) => task.summary)).toEqual(['Первая', 'После таймаута']);
    expect(bot.sql('SELECT summary FROM tasks WHERE id = ?', taskId)).toEqual([{ summary: 'Первая' }]);
    expect(bot.count('bot_state')).toBe(0);
    expect(version).toBe(1);
  });
});

/**
 * Регрессия цикла 3: дедупликация, квота и мутация входят в один `D1.batch()`.
 * Повторная доставка откатывает весь batch, поэтому не создаёт записи и не
 * расходует квоту; откат по ошибке D1 тоже не тратит квоту.
 */
describe('BOT-02 — квота записи и повторы доставки', () => {
  function quotaCount(bot: BotHarness): number {
    const rows = bot.sql<{ count: number }>('SELECT count FROM auth_rate_limits');
    return rows[0]?.count ?? 0;
  }

  it('последовательные дубли не расходуют квоту, новое сообщение расходует', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500006000' });
    const id = 500006000;

    for (let index = 0; index < BOT_WRITE_MAX_ATTEMPTS - 1; index += 1) {
      await bot.webhook(
        messageUpdate({ updateId: 400_000 + index, telegramId: id, text: `Задача ${index}` }),
      );
    }
    const last = messageUpdate({ updateId: 400_999, telegramId: id, text: 'Последняя' });
    await bot.webhook(last);
    expect(bot.count('tasks')).toBe(BOT_WRITE_MAX_ATTEMPTS);
    expect(quotaCount(bot)).toBe(BOT_WRITE_MAX_ATTEMPTS);

    for (let repeat = 0; repeat < 5; repeat += 1) {
      const response = await bot.webhook(last);
      expect(response.status).toBe(200);
    }
    expect(bot.count('tasks')).toBe(BOT_WRITE_MAX_ATTEMPTS);
    expect(quotaCount(bot)).toBe(BOT_WRITE_MAX_ATTEMPTS);

    // Квота исчерпана записями, а не дублями: следующая новая запись отклоняется.
    await bot.webhook(messageUpdate({ updateId: 401_000, telegramId: id, text: 'Сверх лимита' }));
    expect(bot.count('tasks')).toBe(BOT_WRITE_MAX_ATTEMPTS);
    expect(bot.lastSent()?.text).toBe(TEXTS.rateLimited);

    // Новое окно снова доступно.
    bot.now += BOT_WRITE_WINDOW_SECONDS;
    await bot.webhook(messageUpdate({ updateId: 401_001, telegramId: id, text: 'После окна' }));
    expect(bot.count('tasks')).toBe(BOT_WRITE_MAX_ATTEMPTS + 1);
  });

  it('параллельные дубли не расходуют квоту', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500006010' });
    const id = 500006010;

    for (let index = 0; index < BOT_WRITE_MAX_ATTEMPTS - 1; index += 1) {
      await bot.webhook(
        messageUpdate({ updateId: 410_000 + index, telegramId: id, text: `Задача ${index}` }),
      );
    }
    const duplicated = messageUpdate({ updateId: 410_999, telegramId: id, text: 'Дубли' });

    const responses = await Promise.all([
      bot.webhook(duplicated),
      bot.webhook(duplicated),
      bot.webhook(duplicated),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(bot.count('tasks')).toBe(BOT_WRITE_MAX_ATTEMPTS);
    expect(quotaCount(bot)).toBe(BOT_WRITE_MAX_ATTEMPTS);
  });

  it('откат по ошибке D1 не тратит квоту и допускает повтор', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500006020' });
    const update = messageUpdate({ updateId: 420_000, telegramId: 500006020, text: 'После отката' });

    bot.env = { ...bot.env, DB: createFailingDatabase(bot.database.db, 'INSERT INTO tasks') };
    const failed = await bot.webhook(update);
    expect(failed.status).toBe(500);
    expect(bot.count('tasks')).toBe(0);
    expect(quotaCount(bot)).toBe(0);

    bot.env = { ...bot.env, DB: bot.database.db };
    const retried = await bot.webhook(update);
    expect(retried.status).toBe(200);
    expect(bot.count('tasks')).toBe(1);
    expect(quotaCount(bot)).toBe(1);
  });

  it('мутации из кнопок считаются, отказ по квоте отвечает на callback', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500006030' });
    const id = Number(user.telegramId);
    await bot.webhook(messageUpdate({ telegramId: id, text: 'Квота кнопок' }));
    const task = bot.sql<{ id: string }>('SELECT id FROM tasks')[0] as { id: string };

    // Доводим квоту до предела обычными записями.
    for (let index = 1; index < BOT_WRITE_MAX_ATTEMPTS; index += 1) {
      await bot.webhook(
        messageUpdate({ updateId: 430_000 + index, telegramId: id, text: `Задача ${index}` }),
      );
    }

    bot.api.reset();
    const limited = callbackUpdate({
      updateId: 430_500,
      telegramId: id,
      data: `s:P:${task.id}:1`,
      callbackId: 'callback-quota-1',
    });
    const response = await bot.webhook(limited);
    expect(response.status).toBe(200);

    // Задача не изменилась: квота закрыла запись.
    expect(bot.sql('SELECT status, version FROM tasks WHERE id = ?', task.id)).toEqual([
      { status: 'BACKLOG', version: 1 },
    ]);
    // Первое отклонение отвечает на callback с правильным callback_query_id.
    const answers = bot.api.calls.filter((call) => call.method === 'answerCallbackQuery');
    expect(answers).toHaveLength(1);
    expect(answers[0]?.body['callback_query_id']).toBe('callback-quota-1');
    expect(answers[0]?.body['text']).toBe(TEXTS.rateLimited);
    const quotaAfterRejection = quotaCount(bot);

    // Повтор того же Update: без второй записи, ответа и расхода квоты.
    bot.api.reset();
    const repeated = await bot.webhook(limited);
    expect(repeated.status).toBe(200);
    expect(bot.sql('SELECT status, version FROM tasks WHERE id = ?', task.id)).toEqual([
      { status: 'BACKLOG', version: 1 },
    ]);
    expect(bot.api.calls).toHaveLength(0);
    expect(quotaCount(bot)).toBe(quotaAfterRejection);

    // Новое окно: кнопка применяется один раз.
    bot.now += BOT_WRITE_WINDOW_SECONDS;
    await bot.webhook(callbackUpdate({ telegramId: id, data: `s:P:${task.id}:1` }));
    expect(bot.sql('SELECT status, version FROM tasks WHERE id = ?', task.id)).toEqual([
      { status: 'IN_PROGRESS', version: 2 },
    ]);
  });
});
