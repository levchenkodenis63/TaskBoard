import { afterEach, describe, expect, it } from 'vitest';
import { MAX_CALLBACK_BYTES } from '../../src/worker/bot/callbacks';
import { TEXTS } from '../../src/worker/bot/view';
import { projectNameKey } from '../../src/shared/projects';
import {
  WEBHOOK_SECRET,
  callbackUpdate,
  createBotHarness,
  messageUpdate,
  type BotHarness,
} from './support/harness';

/**
 * BOT-03 · AC-17, AC-06/06D/08H и BOT-04 · P13, AC-05P/07P/08P, AC-UI-PH.
 * Меню, переходы статусов, приоритет, completedAt, явное редактирование,
 * stale-кнопки, выбор/создание проекта и отказы без частичных изменений.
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

interface TaskRow {
  id: string;
  summary: string;
  description: string;
  status: string;
  priority: string;
  version: number;
  project_id: string | null;
  completed_at: string | null;
}

async function createTask(bot: BotHarness, telegramId: number, summary: string): Promise<TaskRow> {
  await bot.webhook(messageUpdate({ telegramId, text: summary }), { secret: WEBHOOK_SECRET });
  const rows = bot.sql<TaskRow>('SELECT * FROM tasks ORDER BY task_no DESC LIMIT 1');
  const row = rows[0];
  if (!row) throw new Error('task was not created');
  return row;
}

async function click(bot: BotHarness, telegramId: number, data: string): Promise<void> {
  const response = await bot.webhook(callbackUpdate({ telegramId, data }), {
    secret: WEBHOOK_SECRET,
  });
  expect(response.status).toBe(200);
}

function taskOf(bot: BotHarness, taskId: string): TaskRow {
  const rows = bot.sql<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  const row = rows[0];
  if (!row) throw new Error('task disappeared');
  return row;
}

describe('BOT-03 — карточка, статусы и приоритет', () => {
  it('переходы статусов соблюдают completedAt и версию', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002000' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Переходы');

    await click(bot, id, `s:P:${task.id}:1`);
    expect(taskOf(bot, task.id)).toMatchObject({
      status: 'IN_PROGRESS',
      version: 2,
      completed_at: null,
    });

    await click(bot, id, `s:D:${task.id}:2`);
    const done = taskOf(bot, task.id);
    expect(done.status).toBe('DONE');
    expect(done.version).toBe(3);
    expect(done.completed_at).toBe(new Date(bot.now * 1000).toISOString());

    // Правка внутри DONE сохраняет дату завершения.
    bot.now += 60;
    await click(bot, id, `r:B:${task.id}:3`);
    expect(taskOf(bot, task.id)).toMatchObject({
      priority: 'BLOCKER',
      status: 'DONE',
      completed_at: done.completed_at,
      version: 4,
    });

    // Возврат в работу очищает completedAt.
    await click(bot, id, `s:B:${task.id}:4`);
    expect(taskOf(bot, task.id)).toMatchObject({
      status: 'BACKLOG',
      completed_at: null,
      version: 5,
    });
  });

  it('stale-кнопка не перезаписывает задачу и показывает актуальное состояние', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002010' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Устаревшая кнопка');

    bot.sql(
      `UPDATE tasks SET status = 'IN_PROGRESS', version = 2 WHERE id = ?`,
      task.id,
    );
    bot.api.reset();

    await click(bot, id, `s:D:${task.id}:1`);

    expect(taskOf(bot, task.id)).toMatchObject({ status: 'IN_PROGRESS', version: 2 });
    expect(bot.api.answers()).toEqual([TEXTS.stale]);
    expect(bot.lastSent()?.text).toContain('IN PROGRESS');
  });

  it('недоступная и чужая задача не дают доступа и записи', async () => {
    const bot = harness();
    const owner = bot.addUser({ id: 'user-a', telegramId: '500002020' });
    const stranger = bot.addUser({ id: 'user-b', telegramId: '500002021' });
    const task = await createTask(bot, Number(owner.telegramId), 'Чужая задача');

    bot.api.reset();
    await click(bot, Number(stranger.telegramId), `s:D:${task.id}:1`);

    expect(taskOf(bot, task.id)).toMatchObject({ status: 'BACKLOG', version: 1 });
    expect(bot.api.answers()).toEqual([TEXTS.unavailable]);
    expect(bot.lastSent()?.text).toBe(TEXTS.unavailable);
  });

  it('приоритет меняется только явным выбором', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002030' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Приоритет');

    bot.api.reset();
    await click(bot, id, `p:${task.id}:1`);
    expect(bot.lastSent()?.text).toBe('Выберите приоритет:');

    await click(bot, id, `r:C:${task.id}:1`);
    expect(taskOf(bot, task.id)).toMatchObject({ priority: 'CRITICAL', status: 'BACKLOG' });
  });

  it('все callback_data укладываются в 64 байта', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002040' });
    const id = Number(user.telegramId);
    await createTask(bot, id, 'Длина кнопок');

    for (const data of ['m:l', 'l:B7', 'l:Dt']) await click(bot, id, data);

    const buttons = bot.api
      .sent()
      .flatMap((message) => {
        const markup = message.markup as
          | { inline_keyboard?: Array<Array<{ callback_data?: string }>> }
          | undefined;
        return markup?.inline_keyboard?.flat() ?? [];
      })
      .filter((button) => typeof button.callback_data === 'string');

    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      const payload = button.callback_data ?? '';
      expect(new TextEncoder().encode(payload).byteLength).toBeLessThanOrEqual(MAX_CALLBACK_BYTES);
    }
  });
});

describe('BOT-03 — явное редактирование', () => {
  it('меняет Summary после выбора поля и выходит из режима', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002100' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Старое Summary');

    await click(bot, id, `e:${task.id}`);
    expect(bot.lastSent()?.text).toBe(TEXTS.editChooser);

    await click(bot, id, `f:s:${task.id}`);
    expect(bot.lastSent()?.text).toBe(TEXTS.editSummaryPrompt);
    expect(bot.count('bot_state')).toBe(1);

    await bot.webhook(messageUpdate({ telegramId: id, text: 'Новое Summary' }), {
      secret: WEBHOOK_SECRET,
    });

    expect(taskOf(bot, task.id)).toMatchObject({
      summary: 'Новое Summary',
      version: 2,
    });
    expect(bot.count('bot_state')).toBe(0);

    // После выхода обычный текст снова создаёт задачу.
    await bot.webhook(messageUpdate({ telegramId: id, text: 'Ещё одна' }), { secret: WEBHOOK_SECRET });
    expect(bot.sql('SELECT COUNT(*) AS count FROM tasks')).toEqual([{ count: 2 }]);
  });

  it('меняет Description и сохраняет Summary', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002110' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'С описанием');

    await click(bot, id, `f:d:${task.id}`);
    await bot.webhook(messageUpdate({ telegramId: id, text: 'Подробности задачи' }), {
      secret: WEBHOOK_SECRET,
    });

    expect(taskOf(bot, task.id)).toMatchObject({
      summary: 'С описанием',
      description: 'Подробности задачи',
      version: 2,
    });
  });

  it('/cancel закрывает режим, следующий текст снова создаёт задачу', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002120' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Отмена');

    await click(bot, id, `f:s:${task.id}`);
    await bot.webhook(messageUpdate({ telegramId: id, text: '/cancel' }), { secret: WEBHOOK_SECRET });

    expect(bot.count('bot_state')).toBe(0);
    expect(bot.lastSent()?.text).toBe(TEXTS.cancelled);

    await bot.webhook(messageUpdate({ telegramId: id, text: 'После отмены' }), {
      secret: WEBHOOK_SECRET,
    });
    expect(taskOf(bot, task.id).summary).toBe('Отмена');
    expect(bot.sql('SELECT COUNT(*) AS count FROM tasks')).toEqual([{ count: 2 }]);
  });

  it('невалидный ввод не выходит из режима и не меняет задачу', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002130' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Валидация');

    await click(bot, id, `f:s:${task.id}`);
    await bot.webhook(messageUpdate({ telegramId: id, text: '   ' }), { secret: WEBHOOK_SECRET });

    expect(bot.lastSent()?.text).toContain(TEXTS.summaryRequired);
    expect(taskOf(bot, task.id)).toMatchObject({ summary: 'Валидация', version: 1 });
    expect(bot.count('bot_state')).toBe(1);
  });

  it('правка с устаревшей версией не перезаписывает задачу из Web', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002140' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Конфликт');

    await click(bot, id, `f:s:${task.id}`);
    // Конкурентная правка из Web между входом в режим и отправкой текста.
    bot.sql(`UPDATE tasks SET summary = 'Из Web', version = 2 WHERE id = ?`, task.id);
    bot.api.reset();

    await bot.webhook(messageUpdate({ telegramId: id, text: 'Из бота' }), { secret: WEBHOOK_SECRET });

    expect(taskOf(bot, task.id)).toMatchObject({ summary: 'Из Web', version: 2 });
    expect(bot.api.answers()).toEqual([]);
    expect(bot.api.sent().some((message) => message.text === TEXTS.stale)).toBe(true);
    expect(bot.count('bot_state')).toBe(0);
  });

  it('режим редактирования истекает через 10 минут', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500002150' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Таймаут');

    await click(bot, id, `f:s:${task.id}`);
    bot.now += 601;
    await bot.webhook(messageUpdate({ telegramId: id, text: 'Новая вместо правки' }), {
      secret: WEBHOOK_SECRET,
    });

    expect(taskOf(bot, task.id).summary).toBe('Таймаут');
    expect(bot.sql('SELECT COUNT(*) AS count FROM tasks')).toEqual([{ count: 2 }]);
  });
});

describe('BOT-04 — проекты в сценарии назначения', () => {
  async function withProject(
    bot: BotHarness,
    userId: string,
    name: string,
  ): Promise<{ id: string; color: string }> {
    const id = crypto.randomUUID();
    bot.sql(
      `INSERT INTO projects (id, user_id, name, name_key, color, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, '#8b5cf6', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      id,
      userId,
      name,
      projectNameKey(name),
    );
    return { id, color: '#8b5cf6' };
  }

  it('выбирает, меняет и снимает свой проект', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003000' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Задача с проектом');
    const planning = await withProject(bot, user.id, 'Planning');
    const work = await withProject(bot, user.id, 'Work');

    await click(bot, id, `j:${task.id}`);
    expect(bot.lastSent()?.text).toBe(TEXTS.projectChooser);
    expect(JSON.stringify(bot.lastSent()?.markup)).toContain('Planning');

    await click(bot, id, `a:${planning.id}`);
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: planning.id, version: 2 });
    expect(bot.lastSent()?.text).toContain('Planning');

    await click(bot, id, `j:${task.id}`);
    await click(bot, id, `a:${work.id}`);
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: work.id, version: 3 });

    await click(bot, id, `j:${task.id}`);
    await click(bot, id, 'x');
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 4 });
  });

  it('явно создаёт проект, назначает его и выдаёт цвет по умолчанию', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003010' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Новый проект');

    await click(bot, id, `j:${task.id}`);
    await click(bot, id, 'y');
    expect(bot.lastSent()?.text).toBe(TEXTS.newProjectPrompt);

    await bot.webhook(messageUpdate({ telegramId: id, text: '  Личный   проект  ' }), {
      secret: WEBHOOK_SECRET,
    });

    const projects = bot.sql<{ id: string; name: string; name_key: string; color: string }>(
      'SELECT id, name, name_key, color FROM projects',
    );
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      name: 'Личный проект',
      name_key: 'личный проект',
      color: '#8b5cf6',
    });
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: projects[0]?.id, version: 2 });
    expect(bot.count('bot_state')).toBe(0);
  });

  it('Unicode-дубликат имени не создаёт второй проект и не меняет задачу', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003020' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Дубликат имени');
    await withProject(bot, user.id, 'Stra\u00dfe');

    await click(bot, id, `j:${task.id}`);
    await click(bot, id, 'y');
    await bot.webhook(messageUpdate({ telegramId: id, text: 'STRASSE' }), { secret: WEBHOOK_SECRET });

    expect(bot.sql('SELECT COUNT(*) AS count FROM projects')).toEqual([{ count: 1 }]);
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 1 });
    expect(bot.lastSent()?.text).toBe(TEXTS.projectNameConflict);
  });

  it('чужой и удалённый проект не назначаются', async () => {
    const bot = harness();
    const owner = bot.addUser({ id: 'user-a', telegramId: '500003030' });
    const stranger = bot.addUser({ id: 'user-b', telegramId: '500003031' });
    const id = Number(owner.telegramId);
    const task = await createTask(bot, id, 'Чужой проект');
    const foreign = await withProject(bot, stranger.id, 'Чужой');

    await click(bot, id, `j:${task.id}`);
    await click(bot, id, `a:${foreign.id}`);
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 1 });
    expect(bot.api.answers()).toContain(TEXTS.projectUnavailable);

    const own = await withProject(bot, owner.id, 'Свой');
    await click(bot, id, `j:${task.id}`);
    bot.sql('DELETE FROM projects WHERE id = ?', own.id);
    await click(bot, id, `a:${own.id}`);

    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 1 });
    expect(bot.api.answers().at(-1)).toBe(TEXTS.projectUnavailable);
  });

  it('конкурентная смена версии в сценарии создания не оставляет проект', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003040' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Гонка проекта');

    await click(bot, id, `j:${task.id}`);
    await click(bot, id, 'y');
    // Задачу изменили в Web, пока пользователь вводил название проекта.
    bot.sql(`UPDATE tasks SET summary = 'Из Web', version = 2 WHERE id = ?`, task.id);

    await bot.webhook(messageUpdate({ telegramId: id, text: 'Поздний проект' }), {
      secret: WEBHOOK_SECRET,
    });

    expect(bot.sql('SELECT COUNT(*) AS count FROM projects')).toEqual([{ count: 0 }]);
    expect(taskOf(bot, task.id)).toMatchObject({
      summary: 'Из Web',
      project_id: null,
      version: 2,
    });
    expect(bot.lastSent()?.text).toContain('Из Web');
    expect(bot.api.sent().some((message) => message.text === TEXTS.stale)).toBe(true);
    expect(bot.count('bot_state')).toBe(0);
  });
});
