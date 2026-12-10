import { afterEach, describe, expect, it } from 'vitest';
import { MAX_TELEGRAM_BODY_BYTES } from '../../src/worker/routes/telegram';
import { BOT_WRITE_MAX_ATTEMPTS, BOT_WRITE_WINDOW_SECONDS } from '../../src/worker/bot/rate-limit';
import { TEXTS } from '../../src/worker/bot/view';
import {
  BOT_TOKEN,
  WEBHOOK_SECRET,
  callbackUpdate,
  createBotHarness,
  messageUpdate,
  type BotHarness,
} from './support/harness';

/**
 * BOT-05 · AC-18, AC-04/07/07P: границы webhook. Пропущенный, неверный и
 * невалидный секрет, метод, контент-тип, oversized/malformed body,
 * неподдержанный Update и запрещённый чат не дают доступа, записи и outbound.
 */

const harnesses: BotHarness[] = [];

function harness(options: { withoutSecrets?: boolean } = {}): BotHarness {
  const created = createBotHarness(options);
  harnesses.push(created);
  return created;
}

afterEach(() => {
  for (const created of harnesses.splice(0)) created.close();
});

describe('POST /telegram/webhook — подлинность и конфигурация', () => {
  it('валидный Update от привязанного пользователя → 200 и no-store', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '5123456789012' });

    const response = await bot.webhook(messageUpdate({ telegramId: Number(user.telegramId), text: 'Позвонить клиенту' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('отсутствующая или невалидная конфигурация → нейтральный 503 без D1 и Telegram', async () => {
    const withoutSecret = harness({ withoutSecrets: true });
    const missing = await withoutSecret.webhook(
      messageUpdate({ telegramId: 500000001, text: 'Тест' }),
    );
    expect(missing.status).toBe(503);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    await expect(missing.json()).resolves.toMatchObject({ error: { code: 'TEMPORARILY_UNAVAILABLE' } });
    expect(withoutSecret.api.calls).toHaveLength(0);
    expect(withoutSecret.count('bot_updates')).toBe(0);

    const invalidFormat = harness();
    invalidFormat.env = { ...invalidFormat.env, TELEGRAM_WEBHOOK_SECRET: 'bad secret!' };
    const response = await invalidFormat.webhook(messageUpdate({ telegramId: 500000002, text: 'Тест' }));
    expect(response.status).toBe(503);
    expect(invalidFormat.api.calls).toHaveLength(0);

    const invalidToken = harness();
    invalidToken.env = { ...invalidToken.env, TELEGRAM_BOT_TOKEN: 'not-a-token' };
    const tokenResponse = await invalidToken.webhook(
      messageUpdate({ telegramId: 500000003, text: 'Тест' }),
    );
    expect(tokenResponse.status).toBe(503);
    expect(invalidToken.api.calls).toHaveLength(0);
  });

  it('пропущенный и неверный секрет → 403 без записи и без outbound', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500000010' });
    const update = messageUpdate({ telegramId: 500000010, text: 'Тест' });

    for (const secret of [null, '', 'synthetic-wrong-secret', `${WEBHOOK_SECRET}x`]) {
      const response = await bot.webhook(update, { secret });
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toMatchObject({ error: { code: 'FORBIDDEN' } });
    }

    expect(bot.api.calls).toHaveLength(0);
    expect(bot.count('tasks')).toBe(0);
    expect(bot.count('bot_updates')).toBe(0);
  });

  it('неверный контент-тип → 415, oversized body → 413, malformed → 400', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500000020' });
    const update = messageUpdate({ telegramId: 500000020, text: 'Тест' });

    const wrongType = await bot.webhook(update, { contentType: 'text/plain' });
    expect(wrongType.status).toBe(415);
    const missingType = await bot.webhook(update, { contentType: null });
    expect(missingType.status).toBe(415);

    const oversized = await bot.webhook(update, {
      rawBody: JSON.stringify({ update_id: 1, message: { text: 'x'.repeat(MAX_TELEGRAM_BODY_BYTES) } }),
    });
    expect(oversized.status).toBe(413);

    const broken = await bot.webhook(update, { rawBody: '{"update_id":' });
    expect(broken.status).toBe(400);

    const empty = await bot.webhook(update, { rawBody: '' });
    expect(empty.status).toBe(400);

    const notObject = await bot.webhook(update, { rawBody: '[]' });
    expect(notObject.status).toBe(400);

    expect(bot.api.calls).toHaveLength(0);
    expect(bot.count('bot_updates')).toBe(0);
  });

  it('тело без Content-Length учитывается при превышении лимита', async () => {
    const bot = harness();
    const tooLarge = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"update_id":1,"message":{"text":"'));
        controller.enqueue(new Uint8Array(MAX_TELEGRAM_BODY_BYTES + 16).fill(0x61));
        controller.enqueue(new TextEncoder().encode('"}}'));
        controller.close();
      },
    });

    const response = await bot.app.request(
      `${bot.origin}/telegram/webhook`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET,
        },
        body: tooLarge,
        // streaming body: Content-Length не выставляется
        duplex: 'half',
      } as RequestInit,
      bot.env,
    );

    expect(response.status).toBe(413);
    expect(bot.api.calls).toHaveLength(0);
  });

  it('повреждённый Update → 400 без записи', async () => {
    const bot = harness();
    const cases: unknown[] = [
      {},
      { update_id: 'x' },
      { update_id: 1.5 },
      { update_id: -3 },
      { update_id: 0 },
      { update_id: next(), message: 'текст' },
      { update_id: next(), callback_query: { from: { id: 5 } } },
      { update_id: next(), callback_query: { id: '', from: { id: 5 } } },
    ];
    for (const value of cases) {
      const response = await bot.webhook(value);
      expect(response.status).toBe(400);
    }
    expect(bot.api.calls).toHaveLength(0);
    expect(bot.count('bot_updates')).toBe(0);
  });

  it('метод не POST и неизвестный путь остаются JSON 404', async () => {
    const bot = harness();
    for (const path of ['/telegram/webhook', '/telegram/other']) {
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const response = await bot.app.request(`${bot.origin}${path}`, { method }, bot.env);
        expect(response.status).toBe(404);
        expect(response.headers.get('content-type')).toContain('application/json');
      }
    }
    expect(bot.api.calls).toHaveLength(0);
  });
});

describe('POST /telegram/webhook — неподдержанные и запрещённые Update', () => {
  it('групповой чат, edited_message, channel_post и канал игнорируются с 200', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500000030' });

    const updates: unknown[] = [
      messageUpdate({ telegramId: 500000030, text: 'В группу', chatType: 'group' }),
      messageUpdate({ telegramId: 500000030, text: 'В супергруппу', chatType: 'supergroup' }),
      messageUpdate({ telegramId: 500000030, text: 'Без отправителя', noFrom: true }),
      {
        update_id: next(),
        edited_message: {
          message_id: 1,
          date: 1,
          chat: { id: 500000030, type: 'private' },
          from: { id: 500000030, is_bot: false },
          text: 'Правка',
        },
      },
      {
        update_id: next(),
        channel_post: {
          message_id: 1,
          date: 1,
          chat: { id: -100, type: 'channel' },
          text: 'Канал',
        },
      },
      {
        update_id: next(),
        my_chat_member: {
          chat: { id: 500000030, type: 'private' },
          from: { id: 500000030, is_bot: false },
        },
      },
    ];

    for (const update of updates) {
      const response = await bot.webhook(update);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }

    expect(bot.count('tasks')).toBe(0);
    expect(bot.count('bot_updates')).toBe(0);
    expect(bot.api.calls).toHaveLength(0);
  });

  it('callback из группового чата и подменённый payload не дают записи', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500000040' });
    const task = seedTask(bot, user.id, 'Задача A');

    const group = await bot.webhook(
      callbackUpdate({ telegramId: Number(user.telegramId), data: `c:${task}`, chatType: 'group' }),
    );
    expect(group.status).toBe(200);

    for (const data of ['nonsense', 's:XX:not-a-uuid:1', 'a:not-a-uuid', `${'x'.repeat(65)}`]) {
      const response = await bot.webhook(callbackUpdate({ telegramId: Number(user.telegramId), data }));
      expect(response.status).toBe(200);
    }

    expect(bot.api.calls).toHaveLength(0);
    expect(bot.count('bot_updates')).toBe(0);
    expect(bot.sql('SELECT status, version FROM tasks WHERE id = ?', task)).toEqual([
      { status: 'BACKLOG', version: 1 },
    ]);
  });
});

function next(): number {
  return Math.floor(Date.now() % 1_000_000) + Math.floor(Math.random() * 1_000_000);
}

function seedTask(bot: BotHarness, userId: string, summary: string): string {
  const id = crypto.randomUUID();
  bot.sql(
    `INSERT INTO tasks (id, user_id, task_no, summary, description, status, priority, version, created_at, updated_at)
     VALUES (?, ?, 1, ?, '', 'BACKLOG', 'NORMAL', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    id,
    userId,
    summary,
  );
  bot.sql('UPDATE users SET next_task_no = 2 WHERE id = ?', userId);
  return id;
}

describe('Telegram webhook — лимит записи на actor', () => {
  it('превышение частоты не создаёт задач и не требует повтора доставки', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500000060' });

    for (let index = 0; index <= BOT_WRITE_MAX_ATTEMPTS; index += 1) {
      const response = await bot.webhook(
        messageUpdate({ updateId: 200_000 + index, telegramId: 500000060, text: `Задача ${index}` }),
      );
      expect(response.status).toBe(200);
    }

    expect(bot.count('tasks')).toBe(BOT_WRITE_MAX_ATTEMPTS);
    expect(bot.lastSent()?.text).toBe(TEXTS.rateLimited);

    // Следующее окно снова доступно.
    bot.now += BOT_WRITE_WINDOW_SECONDS;
    await bot.webhook(
      messageUpdate({ updateId: 200_999, telegramId: 500000060, text: 'После окна' }),
    );
    expect(bot.count('tasks')).toBe(BOT_WRITE_MAX_ATTEMPTS + 1);
  });
});

describe('Telegram webhook — бюджет и отсутствие утечек', () => {  it('bot token и секрет не попадают в тело ответа и в исходящие данные', async () => {
    const bot = harness();
    bot.addUser({ id: 'user-a', telegramId: '500000050' });
    const response = await bot.webhook(
      messageUpdate({ telegramId: 500000050, text: 'Проверка утечки' }),
    );
    const payload = await response.text();

    expect(payload).not.toContain(WEBHOOK_SECRET);
    expect(payload).not.toContain(BOT_TOKEN);
    expect(payload).not.toContain('Проверка утечки');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
