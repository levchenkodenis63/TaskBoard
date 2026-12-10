import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_CALLBACK_BYTES,
  canEncodePageOffset,
  compactId,
  decodeCallback,
} from '../../src/worker/bot/callbacks';
import { PROJECT_ACTION_TTL_SECONDS } from '../../src/worker/bot/project-actions';
import { PROJECT_PAGE_SIZE, TEXTS, projectMenuKeyboard } from '../../src/worker/bot/view';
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

interface KeyboardButton {
  readonly text: string;
  readonly callback_data?: string;
  readonly url?: string;
}

/** Реальные inline-кнопки последнего сообщения: тесты нажимают то, что видит пользователь. */
function buttonsOf(bot: BotHarness): KeyboardButton[] {
  const markup = bot.lastSent()?.markup as
    | { inline_keyboard?: KeyboardButton[][] }
    | undefined;
  return markup?.inline_keyboard?.flat() ?? [];
}

function buttonData(bot: BotHarness, label: string): string {
  const button = buttonsOf(bot).find((candidate) => candidate.text === label);
  if (!button?.callback_data) throw new Error(`button not found: ${label}`);
  return button.callback_data;
}

function projectButtonData(bot: BotHarness, name: string): string {
  const button = buttonsOf(bot).find((candidate) => candidate.text === name);
  if (!button?.callback_data) throw new Error(`project button not found: ${name}`);
  return button.callback_data;
}

function compact(taskId: string): string {
  return compactId(taskId);
}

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

  /** Меню проектов открывается из меню редактирования задачи. */
  async function openProjectMenu(bot: BotHarness, telegramId: number, taskId: string): Promise<void> {
    await click(bot, telegramId, `e:${taskId}`);
    await click(bot, telegramId, buttonData(bot, 'Проект'));
  }

  it('выбирает, меняет и снимает свой проект', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003000' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Задача с проектом');
    const planning = await withProject(bot, user.id, 'Planning');
    const work = await withProject(bot, user.id, 'Work');

    await openProjectMenu(bot, id, task.id);
    expect(bot.lastSent()?.text).toBe(TEXTS.projectChooser);
    expect(JSON.stringify(bot.lastSent()?.markup)).toContain('Planning');

    await click(bot, id, projectButtonData(bot, 'Planning'));
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: planning.id, version: 2 });
    expect(bot.lastSent()?.text).toContain('Planning');

    await openProjectMenu(bot, id, task.id);
    await click(bot, id, projectButtonData(bot, 'Work'));
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: work.id, version: 3 });

    await openProjectMenu(bot, id, task.id);
    await click(bot, id, buttonData(bot, 'Без проекта'));
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 4 });
  });

  it('явно создаёт проект, назначает его и выдаёт цвет по умолчанию', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003010' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Новый проект');

    await openProjectMenu(bot, id, task.id);
    await click(bot, id, buttonData(bot, 'Новый проект'));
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

    await openProjectMenu(bot, id, task.id);
    await click(bot, id, buttonData(bot, 'Новый проект'));
    await bot.webhook(messageUpdate({ telegramId: id, text: 'STRASSE' }), { secret: WEBHOOK_SECRET });

    expect(bot.sql('SELECT COUNT(*) AS count FROM projects')).toEqual([{ count: 1 }]);
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 1 });
    expect(bot.lastSent()?.text).toBe(TEXTS.projectNameConflict);
  });

  it('чужой токен и удалённый проект не назначаются', async () => {
    const bot = harness();
    const owner = bot.addUser({ id: 'user-a', telegramId: '500003030' });
    const stranger = bot.addUser({ id: 'user-b', telegramId: '500003031' });
    const id = Number(owner.telegramId);
    const task = await createTask(bot, id, 'Чужой проект');
    const own = await withProject(bot, owner.id, 'Свой');
    await withProject(bot, stranger.id, 'Чужой');

    // Токен выдан другому владельцу в его меню: чужой callback не даёт записи.
    await createTask(bot, Number(stranger.telegramId), 'Задача B');
    const strangerTaskId = (
      bot.sql<{ id: string }>('SELECT id FROM tasks WHERE user_id = ?', stranger.id)[0] as {
        id: string;
      }
    ).id;
    await openProjectMenu(bot, Number(stranger.telegramId), strangerTaskId);
    const foreignToken = projectButtonData(bot, 'Чужой');
    await click(bot, id, foreignToken);

    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 1 });
    expect(taskOf(bot, strangerTaskId)).toMatchObject({ project_id: null, version: 1 });
    expect(bot.api.answers()).toContain(TEXTS.expiredButton);

    // Удалённый проект: кнопка осталась у пользователя, проект исчез.
    await openProjectMenu(bot, id, task.id);
    const deleted = projectButtonData(bot, 'Свой');
    bot.sql('DELETE FROM projects WHERE id = ?', own.id);
    await click(bot, id, deleted);

    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 1 });
    expect(bot.api.answers().at(-1)).toBe(TEXTS.projectUnavailable);
  });

  it('кнопка из старого меню задачи A не меняет задачу B', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003050' });
    const id = Number(user.telegramId);
    const first = await createTask(bot, id, 'Задача A');
    const second = await createTask(bot, id, 'Задача B');
    const planning = await withProject(bot, user.id, 'Planning');

    // Пользователь открыл меню A, затем меню B, затем нажал кнопку из меню A.
    await openProjectMenu(bot, id, first.id);
    const menuA = projectButtonData(bot, 'Planning');
    await openProjectMenu(bot, id, second.id);
    await click(bot, id, menuA);

    expect(taskOf(bot, first.id)).toMatchObject({ project_id: planning.id, version: 2 });
    expect(taskOf(bot, second.id)).toMatchObject({ project_id: null, version: 1 });
  });

  it('все личные проекты доступны по страницам, включая последний', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003060' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Много проектов');

    const names: string[] = [];
    for (let index = 1; index <= 25; index += 1) {
      const name = `Проект ${String(index).padStart(2, '0')}`;
      names.push(name);
      await withProject(bot, user.id, name);
    }
    const last = names[names.length - 1] ?? '';

    await click(bot, id, `j:${compact(task.id)}:0`);
    expect(bot.lastSent()?.text).toContain('Проекты 1–10 из 25');
    expect(buttonsOf(bot).some((button) => button.text === last)).toBe(false);

    await click(bot, id, buttonData(bot, 'Дальше'));
    expect(bot.lastSent()?.text).toContain('Проекты 11–20 из 25');
    await click(bot, id, buttonData(bot, 'Дальше'));
    expect(bot.lastSent()?.text).toContain('Проекты 21–25 из 25');
    expect(buttonsOf(bot).some((button) => button.text === 'Дальше')).toBe(false);

    const lastButton = projectButtonData(bot, last);
    await click(bot, id, lastButton);
    const expected = bot.sql<{ id: string }>('SELECT id FROM projects WHERE name = ?', last)[0];
    expect(taskOf(bot, task.id)).toMatchObject({ project_id: expected?.id, version: 2 });
  });

  it('конкурентная смена версии блокирует кнопки проекта до частичных изменений', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003040' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Гонка проекта');

    await openProjectMenu(bot, id, task.id);
    const create = buttonData(bot, 'Новый проект');
    // Задачу изменили в Web, пока меню было открыто.
    bot.sql(`UPDATE tasks SET summary = 'Из Web', version = 2 WHERE id = ?`, task.id);
    bot.api.reset();

    await click(bot, id, create);

    expect(bot.sql('SELECT COUNT(*) AS count FROM projects')).toEqual([{ count: 0 }]);
    expect(taskOf(bot, task.id)).toMatchObject({ summary: 'Из Web', project_id: null, version: 2 });
    expect(bot.api.answers()).toEqual([TEXTS.stale]);
    expect(bot.count('bot_state')).toBe(0);
  });

  it('смена версии во время ввода имени не оставляет проект', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003070' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Гонка ввода');

    await openProjectMenu(bot, id, task.id);
    await click(bot, id, buttonData(bot, 'Новый проект'));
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
    expect(bot.api.sent().some((message) => message.text === TEXTS.stale)).toBe(true);
    expect(bot.count('bot_state')).toBe(0);
  });

  it('кнопки назначения, снятия и создания истекают через 10 минут', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003100' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Срок кнопки');
    await withProject(bot, user.id, 'Planning');

    await openProjectMenu(bot, id, task.id);
    const assign = projectButtonData(bot, 'Planning');
    const clear = buttonData(bot, 'Без проекта');
    const create = buttonData(bot, 'Новый проект');

    // Срок истёк, версия задачи не менялась.
    bot.now += PROJECT_ACTION_TTL_SECONDS + 1;
    bot.api.reset();

    await click(bot, id, assign);
    expect(bot.api.answers()).toEqual([TEXTS.expiredButton]);
    await click(bot, id, clear);
    expect(bot.api.answers().at(-1)).toBe(TEXTS.expiredButton);
    await click(bot, id, create);
    expect(bot.api.answers().at(-1)).toBe(TEXTS.expiredButton);

    expect(taskOf(bot, task.id)).toMatchObject({ project_id: null, version: 1 });
    expect(bot.count('bot_state')).toBe(0);
    expect(bot.sql('SELECT COUNT(*) AS count FROM projects')).toEqual([{ count: 1 }]);
  });

  it('свежая кнопка работает до истечения срока', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003110' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Свежая кнопка');
    const planning = await withProject(bot, user.id, 'Planning');

    await openProjectMenu(bot, id, task.id);
    const assign = projectButtonData(bot, 'Planning');
    bot.now += PROJECT_ACTION_TTL_SECONDS - 5;
    await click(bot, id, assign);

    expect(taskOf(bot, task.id)).toMatchObject({ project_id: planning.id, version: 2 });
    expect(bot.sql('SELECT COUNT(*) AS count FROM bot_project_actions WHERE token = ?', assign)).toEqual([
      { count: 0 },
    ]);
  });

  it('меню проектов не выдаёт недопустимое продолжение', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003120' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Навигация проектов');
    for (let index = 1; index <= 25; index += 1) {
      await withProject(bot, user.id, `Проект ${String(index).padStart(2, '0')}`);
    }

    await click(bot, id, `j:${compact(task.id)}:0`);
    const visited: string[] = [];
    for (;;) {
      visited.push(bot.lastSent()?.text ?? '');
      const next = buttonsOf(bot).find((button) => button.text === 'Дальше');
      if (!next?.callback_data) break;
      await click(bot, id, next.callback_data);
      expect(bot.lastSent()?.text).toContain(TEXTS.projectChooser);
    }

    expect(visited).toHaveLength(3);
    expect(visited[0]).toContain('Проекты 1–10 из 25');
    expect(visited[2]).toContain('Проекты 21–25 из 25');

    // «Назад» возвращает на предыдущую страницу без пустых ответов.
    const back = buttonsOf(bot).find((button) => button.text === 'Назад');
    expect(back?.callback_data).toBeDefined();
    await click(bot, id, back?.callback_data ?? '');
    expect(bot.lastSent()?.text).toContain('Проекты 11–20 из 25');
  });

  it('все callback_data кнопок проекта укладываются в 64 байта', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003090' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Лимит кнопок');
    await withProject(bot, user.id, 'Planning');

    await openProjectMenu(bot, id, task.id);

    const payloads = buttonsOf(bot)
      .map((button) => button.callback_data)
      .filter((value): value is string => typeof value === 'string');
    expect(payloads.length).toBeGreaterThan(0);
    for (const payload of payloads) {
      expect(new TextEncoder().encode(payload).byteLength).toBeLessThanOrEqual(MAX_CALLBACK_BYTES);
    }
  });

  it('обычный текст при открытом выборе проекта создаёт ровно одну задачу', async () => {
    const bot = harness();
    const user = bot.addUser({ id: 'user-a', telegramId: '500003080' });
    const id = Number(user.telegramId);
    const task = await createTask(bot, id, 'Открытое меню');

    await openProjectMenu(bot, id, task.id);

    const update = messageUpdate({ updateId: 555_001, telegramId: id, text: 'Новая из текста' });
    const first = await bot.webhook(update);
    const redelivery = await bot.webhook(update);

    expect([first.status, redelivery.status]).toEqual([200, 200]);
    expect(bot.sql('SELECT summary FROM tasks ORDER BY task_no')).toEqual([
      { summary: 'Открытое меню' },
      { summary: 'Новая из текста' },
    ]);
    expect(bot.count('bot_state')).toBe(0);
    expect(bot.api.sent().filter((message) => message.text.includes('TSK-002'))).toHaveLength(1);
  });
});

/**
 * Регрессия цикла 4: генератор «Дальше» и декодер согласованы. На синтетической
 * границе offset = 999 990, total = 1 000 001 кнопка выдаёт offset 1 000 000,
 * и следующая страница остаётся доступной.
 */
describe('BOT-04 — согласованность кнопки «Дальше» и декодера', () => {
  const taskId = '2e4eeb43-fc14-4d68-bc14-f1767f91d370';

  it('offset 1 000 000 кодируется и декодируется', () => {
    const entries = {
      taskId,
      items: Array.from({ length: PROJECT_PAGE_SIZE }, (_, index) => ({
        name: `Проект ${String(index).padStart(2, '0')}`,
        token: 'T'.repeat(22),
      })),
      clearToken: 'C'.repeat(22),
      createToken: 'N'.repeat(22),
      offset: 999_990,
      total: 1_000_001,
    };

    const keyboard = projectMenuKeyboard(entries);
    const next = keyboard.inline_keyboard
      .flat()
      .find((button) => button.text === 'Дальше');

    expect(next?.callback_data).toBeDefined();
    expect(decodeCallback(next?.callback_data ?? '')).toEqual({
      kind: 'projectMenu',
      taskId,
      offset: 1_000_000,
    });
    expect(new TextEncoder().encode(next?.callback_data ?? '').byteLength).toBeLessThanOrEqual(
      MAX_CALLBACK_BYTES,
    );
  });

  it('следующая страница на этом смещении действительно существует', () => {
    expect(canEncodePageOffset(1_000_000)).toBe(true);
    // Некодируемое смещение никогда не попадает в кнопку.
    expect(canEncodePageOffset(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(canEncodePageOffset(-1)).toBe(false);
    expect(decodeCallback(`j:${compactId(taskId)}:${'9'.repeat(17)}`)).toBeUndefined();
  });

  it('последняя страница не выдаёт «Дальше»', () => {
    const keyboard = projectMenuKeyboard({
      taskId,
      items: [{ name: 'Последний', token: 'T'.repeat(22) }],
      clearToken: 'C'.repeat(22),
      createToken: 'N'.repeat(22),
      offset: 1_000_000,
      total: 1_000_001,
    });

    expect(keyboard.inline_keyboard.flat().some((button) => button.text === 'Дальше')).toBe(false);
  });
});
