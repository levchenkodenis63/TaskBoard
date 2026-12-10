import { findUserByTelegramId } from '../auth/identity';
import { parseCreateProjectInput } from '../../shared/projects';
import { validateDescription, validateSummary } from '../../shared/validation';
import type { Priority, Status } from '../../shared/enums';
import type { Task } from '../../shared/dto';
import {
  STATUS_PAGE_DEFAULT_LIMIT,
  createTaskBatch,
  getTask,
  listStatusPage,
  updateTaskBatch,
  type Period,
} from '../services/tasks';
import {
  createProjectStatements,
  getProject,
  listProjects,
  isProjectNameConflict,
} from '../services/projects';
import type { TelegramApi } from './api';
import { decodeCallback } from './callbacks';
import type { ParsedCallback, ParsedMessage } from './parse';
import { checkBotWriteLimit } from './rate-limit';
import {
  botStateClearStatement,
  botStateStatement,
  cleanupBotData,
  dedupeStatement,
  readBotState,
  runDedupedBatch,
  type BotState,
} from './store';
import {
  MENU_BOARD,
  MENU_LIST,
  MENU_NEW,
  MENU_WIP,
  TEXTS,
  boardKeyboard,
  cardKeyboard,
  cardText,
  clampText,
  editMenuKeyboard,
  listKeyboard,
  listText,
  loginKeyboard,
  mainMenuKeyboard,
  priorityKeyboard,
  projectMenuKeyboard,
  targetProjectMenuText,
  statusListKeyboard,
} from './view';

/**
 * Обработка распознанного Update (API.md §4).
 * Порядок: привязка по проверенному `from.id` → чтение состояния → дедупликация
 * вместе с мутацией → ответ после commit. Любая ошибка D1, кроме повтора
 * Update, пробрасывается: маршрут отвечает 500 и Telegram повторяет доставку.
 */

export interface BotContext {
  readonly db: D1Database;
  readonly nowSeconds: number;
  readonly appOrigin: string;
  readonly api: TelegramApi;
}

const DEFAULT_LIST_PERIOD: Period = '7d';

interface BotCommand {
  readonly name: string;
}

/** `/start@some_bot payload` → `start`: суффикс Telegram не часть команды. */
export function parseCommand(text: string): BotCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/') || trimmed.length < 2) return undefined;
  const token = trimmed.slice(1).split(/\s/u, 1)[0] ?? '';
  const name = token.split('@', 1)[0]?.toLowerCase() ?? '';
  // Текст с «/» всегда команда, даже если имя пустое: он не станет задачей.
  return { name };
}

function menuAction(text: string): 'new' | 'list' | 'wip' | 'board' | undefined {
  const trimmed = text.trim();
  if (trimmed === MENU_NEW) return 'new';
  if (trimmed === MENU_LIST) return 'list';
  if (trimmed === MENU_WIP) return 'wip';
  if (trimmed === MENU_BOARD) return 'board';
  return undefined;
}

async function reply(
  ctx: BotContext,
  chatId: number,
  text: string,
  markup?: Parameters<TelegramApi['sendMessage']>[2],
): Promise<void> {
  await ctx.api.sendMessage(chatId, clampText(text), markup);
}

/** Отметка «обработано» без мутации: только для чтений и подсказок. */
async function markProcessed(ctx: BotContext, updateId: string): Promise<boolean> {
  const result = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, updateId, ctx.nowSeconds),
  ]);
  return result.ok;
}

/**
 * Ограничение частоты записи на actor после проверки webhook (TSK-008).
 * Общий IP-лимит для доставок Telegram не применяется. false — запись не нужна.
 */
async function allowWrite(
  ctx: BotContext,
  updateId: string,
  actorId: string,
  chatId: number,
): Promise<boolean> {
  const limit = await checkBotWriteLimit(ctx.db, actorId, ctx.nowSeconds);
  if (limit.ok) return true;
  if (!(await markProcessed(ctx, updateId))) return false;
  await reply(ctx, chatId, TEXTS.rateLimited, mainMenuKeyboard());
  return false;
}

async function projectNameOf(ctx: BotContext, userId: string, task: Task): Promise<string | null> {
  if (!task.projectId) return null;
  const project = await getProject(ctx.db, userId, task.projectId);
  return project?.name ?? null;
}

async function sendCard(ctx: BotContext, chatId: number, userId: string, task: Task): Promise<void> {
  const projectName = await projectNameOf(ctx, userId, task);
  await reply(ctx, chatId, cardText(task, projectName), cardKeyboard(task, ctx.appOrigin));
}

async function sendCardById(
  ctx: BotContext,
  chatId: number,
  userId: string,
  taskId: string,
): Promise<boolean> {
  const task = await getTask(ctx.db, userId, taskId);
  if (!task) {
    await reply(ctx, chatId, TEXTS.unavailable, statusListKeyboard());
    return false;
  }
  await sendCard(ctx, chatId, userId, task);
  return true;
}

export async function handleParsedUpdate(
  ctx: BotContext,
  update: ParsedMessage | ParsedCallback,
): Promise<void> {
  await cleanupBotData(ctx.db, ctx.nowSeconds);
  if (update.kind === 'message') {
    await handleMessage(ctx, update);
    return;
  }
  await handleCallback(ctx, update);
}

async function handleMessage(ctx: BotContext, message: ParsedMessage): Promise<void> {
  const userId = (await findUserByTelegramId(ctx.db, message.actorId))?.id;
  if (!userId) {
    // Непривязанный пользователь не создаёт ни задачи, ни профиль: только ссылка.
    if (!(await markProcessed(ctx, message.updateId))) return;
    await reply(ctx, message.chatId, TEXTS.unlinked, loginKeyboard(ctx.appOrigin));
    return;
  }

  const text = message.text;
  if (text === null) {
    if (!(await markProcessed(ctx, message.updateId))) return;
    await reply(ctx, message.chatId, TEXTS.mediaHint, mainMenuKeyboard());
    return;
  }

  const command = parseCommand(text);
  if (command) {
    await handleCommand(ctx, message, userId, command);
    return;
  }

  const action = menuAction(text);
  if (action) {
    await handleMenu(ctx, message, userId, action);
    return;
  }

  const state = await readBotState(ctx.db, userId, ctx.nowSeconds);
  if (state && (state.action === 'edit_summary' || state.action === 'edit_description')) {
    await applyFieldEdit(ctx, message, userId, state, text);
    return;
  }
  if (state && state.action === 'new_project') {
    await createProjectForTask(ctx, message, userId, state, text);
    return;
  }
  // Любое иное или истёкшее состояние не перехватывает текст: обычный ввод
  // снова создаёт задачу. Закрытие режима и создание — один batch с одной
  // отметкой `update_id`, поэтому конфликта дедупликации нет.
  const extra = state ? [botStateClearStatement(ctx.db, userId)] : [];
  await createTaskFromText(ctx, message, userId, text, extra);
}

async function handleCommand(
  ctx: BotContext,
  message: ParsedMessage,
  userId: string,
  command: BotCommand,
): Promise<void> {
  switch (command.name) {
    case 'start':
    case 'help': {
      if (!(await markProcessed(ctx, message.updateId))) return;
      await reply(
        ctx,
        message.chatId,
        command.name === 'start' ? TEXTS.welcome : TEXTS.help,
        mainMenuKeyboard(),
      );
      return;
    }
    case 'cancel': {
      const cleared = await runDedupedBatch(ctx.db, [
        dedupeStatement(ctx.db, message.updateId, ctx.nowSeconds),
        botStateClearStatement(ctx.db, userId),
      ]);
      if (!cleared.ok) return;
      const hadState = cleared.results[1]?.meta.changes ?? 0;
      await reply(
        ctx,
        message.chatId,
        hadState > 0 ? TEXTS.cancelled : TEXTS.nothingToCancel,
        mainMenuKeyboard(),
      );
      return;
    }
    default: {
      // Неизвестная команда и команда с суффиксом Telegram — не задача.
      if (!(await markProcessed(ctx, message.updateId))) return;
      await reply(ctx, message.chatId, TEXTS.unknownCommand, mainMenuKeyboard());
    }
  }
}

async function handleMenu(
  ctx: BotContext,
  message: ParsedMessage,
  userId: string,
  action: 'new' | 'list' | 'wip' | 'board',
): Promise<void> {
  switch (action) {
    case 'new': {
      if (!(await markProcessed(ctx, message.updateId))) return;
      await reply(ctx, message.chatId, TEXTS.promptNewTask, mainMenuKeyboard());
      return;
    }
    case 'list': {
      if (!(await markProcessed(ctx, message.updateId))) return;
      await reply(ctx, message.chatId, 'Выберите статус:', statusListKeyboard());
      return;
    }
    case 'wip': {
      await sendList(ctx, message.chatId, userId, message.updateId, 'IN_PROGRESS', DEFAULT_LIST_PERIOD, 0);
      return;
    }
    case 'board': {
      if (!(await markProcessed(ctx, message.updateId))) return;
      await reply(ctx, message.chatId, TEXTS.boardHint, boardKeyboard(ctx.appOrigin));
    }
  }
}

async function sendList(
  ctx: BotContext,
  chatId: number,
  userId: string,
  updateId: string,
  status: Status,
  period: Period,
  offset: number,
): Promise<void> {
  if (!(await markProcessed(ctx, updateId))) return;
  const page = await listStatusPage(
    ctx.db,
    userId,
    { status, period, offset, limit: STATUS_PAGE_DEFAULT_LIMIT },
    ctx.nowSeconds,
  );
  await reply(ctx, chatId, listText(page, status, period), listKeyboard(page, status, period));
}

/**
 * Обычный текст создаёт ровно одну задачу. Дополнительные операторы (например,
 * закрытие режима выбора проекта) входят в тот же batch: один `update_id`
 * отмечается ровно один раз, иначе дедупликация отменила бы создание.
 */
async function createTaskFromText(
  ctx: BotContext,
  message: ParsedMessage,
  userId: string,
  text: string,
  extra: readonly D1PreparedStatement[] = [],
): Promise<void> {
  const summary = validateSummary(text);
  if (!summary.ok) {
    if (!(await markProcessed(ctx, message.updateId))) return;
    await reply(
      ctx,
      message.chatId,
      summary.error === 'summary_too_long' ? TEXTS.summaryTooLong : TEXTS.summaryRequired,
      mainMenuKeyboard(),
    );
    return;
  }

  if (!(await allowWrite(ctx, message.updateId, message.actorId, message.chatId))) return;

  const operation = createTaskBatch(
    ctx.db,
    userId,
    {
      summary: summary.value,
      description: '',
      status: 'BACKLOG',
      priority: 'NORMAL',
      projectId: null,
    },
    ctx.nowSeconds,
  );
  const result = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, message.updateId, ctx.nowSeconds),
    ...extra,
    ...operation.statements,
  ]);
  if (!result.ok) return;

  const created = await operation.resolve(result.results.slice(1 + extra.length));
  if (!created.ok) {
    await reply(ctx, message.chatId, TEXTS.summaryRequired, mainMenuKeyboard());
    return;
  }
  await sendCard(ctx, message.chatId, userId, created.task);
}

async function applyFieldEdit(
  ctx: BotContext,
  message: ParsedMessage,
  userId: string,
  state: BotState,
  text: string,
): Promise<void> {
  if (!(await allowWrite(ctx, message.updateId, message.actorId, message.chatId))) return;
  const isSummary = state.action === 'edit_summary';
  const validated = isSummary ? validateSummary(text) : validateDescription(text);
  if (!validated.ok) {
    const error = validated.error;
    const reason = error === 'summary_too_long'
      ? TEXTS.summaryTooLong
      : error === 'description_too_long'
        ? TEXTS.descriptionTooLong
        : TEXTS.summaryRequired;
    if (!(await markProcessed(ctx, message.updateId))) return;
    await reply(
      ctx,
      message.chatId,
      `${reason}\n${isSummary ? TEXTS.editSummaryPrompt : TEXTS.editDescriptionPrompt}`,
    );
    return;
  }

  if (state.version === null) {
    const cleared = await runDedupedBatch(ctx.db, [
      dedupeStatement(ctx.db, message.updateId, ctx.nowSeconds),
      botStateClearStatement(ctx.db, userId),
    ]);
    if (!cleared.ok) return;
    await reply(ctx, message.chatId, TEXTS.expiredButton, mainMenuKeyboard());
    return;
  }

  const operation = updateTaskBatch(
    ctx.db,
    userId,
    state.taskId,
    isSummary
      ? { version: state.version, summary: validated.value }
      : { version: state.version, description: validated.value },
    ctx.nowSeconds,
  );
  const result = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, message.updateId, ctx.nowSeconds),
    ...operation.statements,
    botStateClearStatement(ctx.db, userId),
  ]);
  if (!result.ok) return;

  const updated = await operation.resolve(result.results.slice(1, 2));
  if (!updated.ok) {
    if (updated.reason === 'not_found') {
      await reply(ctx, message.chatId, TEXTS.unavailable, mainMenuKeyboard());
      return;
    }
    await reply(ctx, message.chatId, TEXTS.stale);
    await sendCardById(ctx, message.chatId, userId, state.taskId);
    return;
  }
  await sendCard(ctx, message.chatId, userId, updated.task);
}

async function createProjectForTask(
  ctx: BotContext,
  message: ParsedMessage,
  userId: string,
  state: BotState,
  text: string,
): Promise<void> {
  if (!(await allowWrite(ctx, message.updateId, message.actorId, message.chatId))) return;
  const parsed = parseCreateProjectInput({ name: text });
  if (!parsed.ok) {
    if (!(await markProcessed(ctx, message.updateId))) return;
    await reply(ctx, message.chatId, `${TEXTS.newProjectPrompt}`);
    return;
  }
  if (state.version === null) {
    const cleared = await runDedupedBatch(ctx.db, [
      dedupeStatement(ctx.db, message.updateId, ctx.nowSeconds),
      botStateClearStatement(ctx.db, userId),
    ]);
    if (!cleared.ok) return;
    await reply(ctx, message.chatId, TEXTS.expiredButton, mainMenuKeyboard());
    return;
  }

  // Проект создаётся только если версия задачи всё ещё ожидаемая: тогда и
  // назначение в том же batch гарантированно срабатывает, частичного создания нет.
  const project = await createProjectStatements(ctx.db, userId, parsed.value, ctx.nowSeconds, {
    taskId: state.taskId,
    version: state.version,
  });
  const assignment = updateTaskBatch(
    ctx.db,
    userId,
    state.taskId,
    { version: state.version, projectId: project.project.id },
    ctx.nowSeconds,
  );

  let batch: Awaited<ReturnType<typeof runDedupedBatch>>;
  try {
    batch = await runDedupedBatch(ctx.db, [
      dedupeStatement(ctx.db, message.updateId, ctx.nowSeconds),
      ...project.statements,
      ...assignment.statements,
      botStateClearStatement(ctx.db, userId),
    ]);
  } catch (error) {
    if (!isProjectNameConflict(error)) throw error;
    if (!(await markProcessed(ctx, message.updateId))) return;
    const projects = await listProjects(ctx.db, userId);
    await reply(
      ctx,
      message.chatId,
      TEXTS.projectNameConflict,
      projectMenuKeyboard(projects, state.taskId, state.version, 0),
    );
    return;
  }
  if (!batch.ok) return;

  const projectCreated = batch.results[1]?.meta.changes ?? 0;
  const updated = await assignment.resolve(
    batch.results.slice(1 + project.statements.length, 2 + project.statements.length),
  );
  if (projectCreated === 0 || !updated.ok) {
    await reply(ctx, message.chatId, TEXTS.stale);
    await sendCardById(ctx, message.chatId, userId, state.taskId);
    return;
  }
  await sendCard(ctx, message.chatId, userId, updated.task);
}

async function handleCallback(ctx: BotContext, callback: ParsedCallback): Promise<void> {
  const action = decodeCallback(callback.data);
  if (!action) return;

  const userId = (await findUserByTelegramId(ctx.db, callback.actorId))?.id;
  if (!userId) {
    if (!(await markProcessed(ctx, callback.updateId))) return;
    await ctx.api.answerCallbackQuery(callback.callbackId);
    await reply(ctx, callback.chatId, TEXTS.unlinked, loginKeyboard(ctx.appOrigin));
    return;
  }

  let answer: string | null | undefined;
  switch (action.kind) {
    case 'menu':
      answer = await handleMenuCallback(ctx, callback, userId, action.action);
      break;
    case 'list':
      await sendList(
        ctx,
        callback.chatId,
        userId,
        callback.updateId,
        action.status,
        action.period,
        0,
      );
      break;
    case 'next':
      await sendList(
        ctx,
        callback.chatId,
        userId,
        callback.updateId,
        action.status,
        action.period,
        action.offset,
      );
      break;
    case 'card':
      if (!(await markProcessed(ctx, callback.updateId))) return;
      await sendCardById(ctx, callback.chatId, userId, action.taskId);
      break;
    case 'priorityMenu':
      answer = await showPriorityMenu(ctx, callback, userId, action.taskId);
      break;
    case 'editMenu':
      answer = await showEditMenu(ctx, callback, userId, action.taskId);
      break;
    case 'projectMenu':
      answer = await showProjectMenu(ctx, callback, userId, action.taskId, action.offset);
      break;
    case 'status':
      answer = await changeStatus(ctx, callback, userId, action.taskId, action.status, action.version);
      break;
    case 'priority':
      answer = await changePriority(
        ctx,
        callback,
        userId,
        action.taskId,
        action.priority,
        action.version,
      );
      break;
    case 'editField':
      answer = await startFieldEdit(ctx, callback, userId, action.taskId, action.field);
      break;
    case 'assign':
      answer = await assignProject(
        ctx,
        callback,
        userId,
        action.taskId,
        action.projectId,
        action.version,
      );
      break;
    case 'clearProject':
      answer = await assignProject(ctx, callback, userId, action.taskId, null, action.version);
      break;
    case 'newProject':
      answer = await startProjectCreation(
        ctx,
        callback,
        userId,
        action.taskId,
        action.version,
      );
      break;
  }

  // null — повтор Update уже обработан: второй ответ на тот же callback не нужен.
  if (answer !== null) {
    await ctx.api.answerCallbackQuery(callback.callbackId, answer ?? undefined);
  }
}

async function handleMenuCallback(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  action: 'new' | 'list' | 'wip' | 'back',
): Promise<string | null | undefined> {
  if (action === 'wip') {
    await sendList(
      ctx,
      callback.chatId,
      userId,
      callback.updateId,
      'IN_PROGRESS',
      DEFAULT_LIST_PERIOD,
      0,
    );
    return undefined;
  }
  if (!(await markProcessed(ctx, callback.updateId))) return undefined;
  if (action === 'new') {
    await reply(ctx, callback.chatId, TEXTS.promptNewTask, mainMenuKeyboard());
    return undefined;
  }
  if (action === 'list') {
    await reply(ctx, callback.chatId, 'Выберите статус:', statusListKeyboard());
    return undefined;
  }
  await reply(ctx, callback.chatId, TEXTS.welcome, mainMenuKeyboard());
  return undefined;
}

async function showPriorityMenu(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
): Promise<string | null | undefined> {
  if (!(await markProcessed(ctx, callback.updateId))) return undefined;
  const task = await getTask(ctx.db, userId, taskId);
  if (!task) {
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  await reply(ctx, callback.chatId, 'Выберите приоритет:', priorityKeyboard(task));
  return undefined;
}

async function showEditMenu(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
): Promise<string | null | undefined> {
  if (!(await markProcessed(ctx, callback.updateId))) return undefined;
  const task = await getTask(ctx.db, userId, taskId);
  if (!task) {
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  await reply(ctx, callback.chatId, TEXTS.editChooser, editMenuKeyboard(task));
  return undefined;
}

/**
 * Меню проектов читается без записи состояния: контекст выбора живёт в самих
 * кнопках (задача + проект + версия), поэтому устаревшее меню задачи A не
 * изменит задачу B. Все проекты владельца доступны страницами по 10.
 */
async function showProjectMenu(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  offset: number,
): Promise<string | null | undefined> {
  if (!(await markProcessed(ctx, callback.updateId))) return null;
  const task = await getTask(ctx.db, userId, taskId);
  if (!task) {
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  const projects = await listProjects(ctx.db, userId);
  if (offset > 0 && offset >= projects.length) {
    return TEXTS.expiredButton;
  }
  await reply(
    ctx,
    callback.chatId,
    targetProjectMenuText(projects.length, offset),
    projectMenuKeyboard(projects, task.id, task.version, offset),
  );
  return undefined;
}

async function startFieldEdit(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  field: 'summary' | 'description',
): Promise<string | null | undefined> {
  if (!(await allowWrite(ctx, callback.updateId, callback.actorId, callback.chatId))) return null;
  const task = await getTask(ctx.db, userId, taskId);
  if (!task) {
    if (!(await markProcessed(ctx, callback.updateId))) return undefined;
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  const result = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, callback.updateId, ctx.nowSeconds),
    botStateStatement(
      ctx.db,
      userId,
      {
        action: field === 'summary' ? 'edit_summary' : 'edit_description',
        taskId: task.id,
        version: task.version,
      },
      ctx.nowSeconds,
    ),
  ]);
  if (!result.ok) return null;
  await reply(
    ctx,
    callback.chatId,
    field === 'summary' ? TEXTS.editSummaryPrompt : TEXTS.editDescriptionPrompt,
  );
  return undefined;
}

async function startProjectCreation(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  version: number,
): Promise<string | null | undefined> {
  if (!(await allowWrite(ctx, callback.updateId, callback.actorId, callback.chatId))) return null;

  const task = await getTask(ctx.db, userId, taskId);
  if (!task) {
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  if (task.version !== version) {
    await sendCardById(ctx, callback.chatId, userId, taskId);
    return TEXTS.stale;
  }

  const result = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, callback.updateId, ctx.nowSeconds),
    botStateStatement(
      ctx.db,
      userId,
      { action: 'new_project', taskId: task.id, version: task.version },
      ctx.nowSeconds,
    ),
  ]);
  if (!result.ok) return null;
  await reply(ctx, callback.chatId, TEXTS.newProjectPrompt);
  return undefined;
}

/**
 * Назначение, снятие и создание проекта привязаны к задаче и ожидаемой версии
 * из кнопки (BOT-04): условие `owner/version` действует в самой записи, поэтому
 * устаревшая кнопка не перезаписывает задачу, изменённую в Web.
 */
async function assignProject(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  projectId: string | null,
  version: number,
): Promise<string | null | undefined> {
  if (!(await allowWrite(ctx, callback.updateId, callback.actorId, callback.chatId))) return null;

  const task = await getTask(ctx.db, userId, taskId);
  if (!task) {
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  if (task.version !== version) {
    await sendCardById(ctx, callback.chatId, userId, taskId);
    return TEXTS.stale;
  }

  if (projectId !== null) {
    const project = await getProject(ctx.db, userId, projectId);
    if (!project) {
      const projects = await listProjects(ctx.db, userId);
      await reply(
        ctx,
        callback.chatId,
        TEXTS.projectUnavailable,
        projectMenuKeyboard(projects, task.id, task.version, 0),
      );
      return TEXTS.projectUnavailable;
    }
  }

  const operation = updateTaskBatch(
    ctx.db,
    userId,
    taskId,
    { version, projectId },
    ctx.nowSeconds,
  );
  const result = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, callback.updateId, ctx.nowSeconds),
    ...operation.statements,
  ]);
  if (!result.ok) return null;

  const updated = await operation.resolve(result.results.slice(1));
  if (!updated.ok) {
    await sendCardById(ctx, callback.chatId, userId, taskId);
    return updated.reason === 'not_found' ? TEXTS.unavailable : TEXTS.stale;
  }
  await sendCard(ctx, callback.chatId, userId, updated.task);
  return undefined;
}

async function changeStatus(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  status: Status,
  version: number,
): Promise<string | null | undefined> {
  return applyTaskMutation(ctx, callback, userId, taskId, { version, status });
}

async function changePriority(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  priority: Priority,
  version: number,
): Promise<string | null | undefined> {
  return applyTaskMutation(ctx, callback, userId, taskId, { version, priority });
}

async function applyTaskMutation(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  input: { version: number; status?: Status; priority?: Priority },
): Promise<string | null | undefined> {
  if (!(await allowWrite(ctx, callback.updateId, callback.actorId, callback.chatId))) return null;
  const operation = updateTaskBatch(ctx.db, userId, taskId, input, ctx.nowSeconds);
  const result = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, callback.updateId, ctx.nowSeconds),
    ...operation.statements,
  ]);
  if (!result.ok) return null;

  const updated = await operation.resolve(result.results.slice(1));
  if (!updated.ok) {
    // Устаревшая кнопка не перезаписывает задачу: показываем актуальное состояние.
    const shown = await sendCardById(ctx, callback.chatId, userId, taskId);
    return shown ? TEXTS.stale : TEXTS.unavailable;
  }
  await sendCard(ctx, callback.chatId, userId, updated.task);
  return undefined;
}
