import { randomToken } from '../auth/crypto';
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
  type StatusPageBounds,
  type StatusPageCursor,
  type WriteCondition,
} from '../services/tasks';
import {
  createProjectStatements,
  getProject,
  listProjects,
  isProjectNameConflict,
} from '../services/projects';
import type { TelegramApi } from './api';
import { decodeCallback } from './callbacks';
import { listCursorStatement, readListCursor } from './list-cursors';
import type { ParsedCallback, ParsedMessage } from './parse';
import {
  issueProjectActions,
  projectActionDeleteStatement,
  readProjectAction,
} from './project-actions';
import { createWriteGate, isWriteAllowed } from './rate-limit';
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
  PROJECT_PAGE_SIZE,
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

interface GatedBatchBody<T> {
  readonly statements: D1PreparedStatement[];
  readonly resolve: (results: readonly D1Result[]) => Promise<T>;
}

type WriteOutcome<T> =
  | { readonly status: 'duplicate' }
  | { readonly status: 'rate_limited' }
  | { readonly status: 'done'; readonly value: T };

/**
 * Мутация атомарно вместе с дедупликацией и учётом квоты (TSK-008).
 * Повтор Update падает на UNIQUE `bot_updates` и откатывает весь batch, поэтому
 * не создаёт второй записи и не расходует квоту. Если квота уже исчерпана,
 * инкремент в той же транзакции не срабатывает, а условие записи не пропускает
 * мутацию: Update отмечается обработанным, задача не меняется.
 */
async function runGatedBatch<T>(
  ctx: BotContext,
  updateId: string,
  actorId: string,
  build: (
    condition: WriteCondition,
  ) => GatedBatchBody<T> | Promise<GatedBatchBody<T>>,
): Promise<WriteOutcome<T>> {
  const gate = await createWriteGate(ctx.db, actorId, ctx.nowSeconds);
  const built = await build(gate.condition);
  const batch = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, updateId, ctx.nowSeconds),
    gate.statement,
    ...built.statements,
  ]);
  if (!batch.ok) return { status: 'duplicate' };
  if (!isWriteAllowed(batch.results, 1, gate.limit)) return { status: 'rate_limited' };
  return { status: 'done', value: await built.resolve(batch.results.slice(2)) };
}

async function replyRateLimited(ctx: BotContext, chatId: number): Promise<void> {
  await reply(ctx, chatId, TEXTS.rateLimited, mainMenuKeyboard());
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
  await createTaskFromText(ctx, message, userId, text, state !== undefined);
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
      await sendList(ctx, message.chatId, userId, message.updateId, 'IN_PROGRESS', DEFAULT_LIST_PERIOD);
      return;
    }
    case 'board': {
      if (!(await markProcessed(ctx, message.updateId))) return;
      await reply(ctx, message.chatId, TEXTS.boardHint, boardKeyboard(ctx.appOrigin));
    }
  }
}

/**
 * Первая страница списка. Продолжение хранится на сервере: в кнопке «Дальше»
 * уходит только токен, поэтому жёсткого предела смещения нет, а период DONE
 * фиксируется на моменте расчёта первой страницы.
 */
async function sendList(
  ctx: BotContext,
  chatId: number,
  userId: string,
  updateId: string,
  status: Status,
  period: Period,
): Promise<void> {
  await renderListPage(ctx, chatId, userId, updateId, {
    status,
    period,
    cursor: null,
    bounds: null,
  });
}

/** Следующая страница по серверному токену; истёкший токен — понятный отказ. */
async function sendListPage(
  ctx: BotContext,
  chatId: number,
  userId: string,
  updateId: string,
  token: string,
): Promise<void> {
  const stored = await readListCursor(ctx.db, token, userId, ctx.nowSeconds);
  if (!stored) {
    if (!(await markProcessed(ctx, updateId))) return;
    await reply(ctx, chatId, TEXTS.expiredButton, statusListKeyboard());
    return;
  }
  await renderListPage(ctx, chatId, userId, updateId, stored);
}

async function renderListPage(
  ctx: BotContext,
  chatId: number,
  userId: string,
  updateId: string,
  context: {
    readonly status: Status;
    readonly period: Period;
    readonly cursor: StatusPageCursor | null;
    readonly bounds: StatusPageBounds | null;
  },
): Promise<void> {
  const page = await listStatusPage(
    ctx.db,
    userId,
    {
      status: context.status,
      period: context.period,
      limit: STATUS_PAGE_DEFAULT_LIMIT,
      cursor: context.cursor,
      bounds: context.bounds,
    },
    ctx.nowSeconds,
  );

  const statements: D1PreparedStatement[] = [
    dedupeStatement(ctx.db, updateId, ctx.nowSeconds),
  ];
  let nextToken: string | null = null;
  if (page.nextCursor) {
    nextToken = randomToken(16);
    statements.push(
      listCursorStatement(
        ctx.db,
        nextToken,
        userId,
        {
          status: context.status,
          period: context.period,
          cursor: page.nextCursor,
          bounds: page.bounds,
        },
        ctx.nowSeconds,
      ),
    );
  }
  const batch = await runDedupedBatch(ctx.db, statements);
  if (!batch.ok) return;
  await reply(
    ctx,
    chatId,
    listText(page, context.status, context.period),
    listKeyboard(page, context.status, context.period, nextToken),
  );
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
  withStateClear = false,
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

  const run = await runGatedBatch(ctx, message.updateId, message.actorId, (condition) => {
    const create = createTaskBatch(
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
      condition,
    );
    const statements = [...create.statements];
    if (withStateClear) {
      statements.push(botStateClearStatement(ctx.db, userId, condition));
    }
    return {
      statements,
      resolve: (results: readonly D1Result[]) =>
        create.resolve(results.slice(0, create.statements.length)),
    };
  });

  if (run.status === 'duplicate') return;
  if (run.status === 'rate_limited') {
    await replyRateLimited(ctx, message.chatId);
    return;
  }
  const created = run.value;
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

  const version = state.version;
  if (version === null) {
    const cleared = await runDedupedBatch(ctx.db, [
      dedupeStatement(ctx.db, message.updateId, ctx.nowSeconds),
      botStateClearStatement(ctx.db, userId),
    ]);
    if (!cleared.ok) return;
    await reply(ctx, message.chatId, TEXTS.expiredButton, mainMenuKeyboard());
    return;
  }

  const run = await runGatedBatch(ctx, message.updateId, message.actorId, (condition) => {
    const update = updateTaskBatch(
      ctx.db,
      userId,
      state.taskId,
      isSummary ? { version, summary: validated.value } : { version, description: validated.value },
      ctx.nowSeconds,
      condition,
    );
    return {
      statements: [...update.statements, botStateClearStatement(ctx.db, userId, condition)],
      resolve: (results: readonly D1Result[]) =>
        update.resolve(results.slice(0, update.statements.length)),
    };
  });

  if (run.status === 'duplicate') return;
  if (run.status === 'rate_limited') {
    await replyRateLimited(ctx, message.chatId);
    return;
  }
  const updated = run.value;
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
  const parsed = parseCreateProjectInput({ name: text });
  if (!parsed.ok) {
    if (!(await markProcessed(ctx, message.updateId))) return;
    await reply(ctx, message.chatId, TEXTS.newProjectPrompt);
    return;
  }
  const version = state.version;
  if (version === null) {
    const cleared = await runDedupedBatch(ctx.db, [
      dedupeStatement(ctx.db, message.updateId, ctx.nowSeconds),
      botStateClearStatement(ctx.db, userId),
    ]);
    if (!cleared.ok) return;
    await reply(ctx, message.chatId, TEXTS.expiredButton, mainMenuKeyboard());
    return;
  }

  let run: WriteOutcome<Awaited<ReturnType<ReturnType<typeof updateTaskBatch>['resolve']>>>;
  try {
    // Проект создаётся только при ожидаемой версии задачи: тогда назначение в
    // том же batch гарантированно срабатывает и частичного создания не остаётся.
    run = await runGatedBatch(ctx, message.updateId, message.actorId, async (condition) => {
      const project = await createProjectStatements(
        ctx.db,
        userId,
        parsed.value,
        ctx.nowSeconds,
        { taskId: state.taskId, version },
        condition,
      );
      const assignment = updateTaskBatch(
        ctx.db,
        userId,
        state.taskId,
        { version, projectId: project.project.id },
        ctx.nowSeconds,
        condition,
      );
      return {
        statements: [
          ...project.statements,
          ...assignment.statements,
          botStateClearStatement(ctx.db, userId, condition),
        ],
        resolve: (results: readonly D1Result[]) =>
          assignment.resolve(
            results.slice(project.statements.length, project.statements.length + assignment.statements.length),
          ),
      };
    });
  } catch (error) {
    if (!isProjectNameConflict(error)) throw error;
    const task = await getTask(ctx.db, userId, state.taskId);
    if (!task) {
      if (!(await markProcessed(ctx, message.updateId))) return;
      await reply(ctx, message.chatId, TEXTS.unavailable, mainMenuKeyboard());
      return;
    }
    await sendProjectMenu(
      ctx,
      message.chatId,
      userId,
      message.updateId,
      task,
      0,
      TEXTS.projectNameConflict,
    );
    return;
  }

  if (run.status === 'duplicate') return;
  if (run.status === 'rate_limited') {
    await replyRateLimited(ctx, message.chatId);
    return;
  }
  const updated = run.value;
  if (!updated.ok) {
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
      );
      break;
    case 'next':
      await sendListPage(ctx, callback.chatId, userId, callback.updateId, action.token);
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
      answer = await assignProject(ctx, callback, userId, action.token);
      break;
    case 'clearProject':
      answer = await assignProject(ctx, callback, userId, action.token);
      break;
    case 'newProject':
      answer = await startProjectCreation(ctx, callback, userId, action.token);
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
 * Меню проектов: каждая кнопка получает серверный токен с владельцем, задачей,
 * версией и сроком. Состояние выбора в bot_state не пишется, поэтому меню задачи
 * A не влияет на задачу B, а кнопка истекает через 10 минут. Все проекты
 * владельца доступны страницами по 10, и продолжение выдаётся только при
 * реально существующей следующей странице.
 */
async function sendProjectMenu(
  ctx: BotContext,
  chatId: number,
  userId: string,
  updateId: string,
  task: Task,
  offset: number,
  notice?: string,
): Promise<'ok' | 'duplicate' | 'expired'> {
  const projects = await listProjects(ctx.db, userId);
  if (offset > 0 && offset >= projects.length) {
    if (!(await markProcessed(ctx, updateId))) return 'duplicate';
    return 'expired';
  }

  const pageProjects = projects.slice(offset, offset + PROJECT_PAGE_SIZE);
  const issued = issueProjectActions(ctx.db, {
    userId,
    taskId: task.id,
    version: task.version,
    projectIds: pageProjects.map((project) => project.id),
    nowSeconds: ctx.nowSeconds,
  });

  const batch = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, updateId, ctx.nowSeconds),
    ...issued.statements,
  ]);
  if (!batch.ok) return 'duplicate';

  await reply(
    ctx,
    chatId,
    notice ?? targetProjectMenuText(projects.length, offset),
    projectMenuKeyboard({
      taskId: task.id,
      items: pageProjects.map((project, index) => ({
        name: project.name,
        token: issued.assignTokens[index] ?? '',
      })),
      clearToken: issued.clearToken,
      createToken: issued.createToken,
      offset,
      total: projects.length,
    }),
  );
  return 'ok';
}

async function showProjectMenu(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  offset: number,
): Promise<string | null | undefined> {
  const task = await getTask(ctx.db, userId, taskId);
  if (!task) {
    if (!(await markProcessed(ctx, callback.updateId))) return null;
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  const outcome = await sendProjectMenu(
    ctx,
    callback.chatId,
    userId,
    callback.updateId,
    task,
    offset,
  );
  if (outcome === 'duplicate') return null;
  return outcome === 'expired' ? TEXTS.expiredButton : undefined;
}

async function startFieldEdit(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  taskId: string,
  field: 'summary' | 'description',
): Promise<string | null | undefined> {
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
  token: string,
): Promise<string | null | undefined> {
  const action = await readProjectAction(ctx.db, token, userId, ctx.nowSeconds);
  if (!action || action.action !== 'create') {
    if (!(await markProcessed(ctx, callback.updateId))) return null;
    return TEXTS.expiredButton;
  }

  const task = await getTask(ctx.db, userId, action.taskId);
  if (!task) {
    if (!(await markProcessed(ctx, callback.updateId))) return null;
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  if (task.version !== action.version) {
    if (!(await markProcessed(ctx, callback.updateId))) return null;
    await sendCardById(ctx, callback.chatId, userId, task.id);
    return TEXTS.stale;
  }

  const batch = await runDedupedBatch(ctx.db, [
    dedupeStatement(ctx.db, callback.updateId, ctx.nowSeconds),
    botStateStatement(
      ctx.db,
      userId,
      { action: 'new_project', taskId: task.id, version: task.version },
      ctx.nowSeconds,
    ),
    projectActionDeleteStatement(ctx.db, token),
  ]);
  if (!batch.ok) return null;
  await reply(ctx, callback.chatId, TEXTS.newProjectPrompt);
  return undefined;
}

/**
 * Назначение и снятие проекта по серверному токену кнопки (BOT-04): владелец,
 * задача, действие, проект и ожидаемая версия проверяются до записи, срок
 * действия токена — тоже. Условие `owner/version` действует в самой записи,
 * поэтому устаревшая или чужая кнопка не перезаписывает задачу.
 */
async function assignProject(
  ctx: BotContext,
  callback: ParsedCallback,
  userId: string,
  token: string,
): Promise<string | null | undefined> {
  const action = await readProjectAction(ctx.db, token, userId, ctx.nowSeconds);
  if (!action || (action.action !== 'assign' && action.action !== 'clear')) {
    if (!(await markProcessed(ctx, callback.updateId))) return null;
    return TEXTS.expiredButton;
  }

  const task = await getTask(ctx.db, userId, action.taskId);
  if (!task) {
    if (!(await markProcessed(ctx, callback.updateId))) return null;
    await reply(ctx, callback.chatId, TEXTS.unavailable, statusListKeyboard());
    return TEXTS.unavailable;
  }
  if (task.version !== action.version) {
    if (!(await markProcessed(ctx, callback.updateId))) return null;
    await sendCardById(ctx, callback.chatId, userId, task.id);
    return TEXTS.stale;
  }

  if (action.action === 'assign' && action.projectId !== null) {
    const project = await getProject(ctx.db, userId, action.projectId);
    if (!project) {
      const outcome = await sendProjectMenu(
        ctx,
        callback.chatId,
        userId,
        callback.updateId,
        task,
        0,
        TEXTS.projectUnavailable,
      );
      return outcome === 'duplicate' ? null : TEXTS.projectUnavailable;
    }
  }

  const run = await runGatedBatch(ctx, callback.updateId, callback.actorId, (condition) => {
    const update = updateTaskBatch(
      ctx.db,
      userId,
      action.taskId,
      {
        version: action.version,
        projectId: action.action === 'assign' ? action.projectId : null,
      },
      ctx.nowSeconds,
      condition,
    );
    return {
      statements: [
        ...update.statements,
        projectActionDeleteStatement(ctx.db, token, condition),
      ],
      resolve: (results: readonly D1Result[]) =>
        update.resolve(results.slice(0, update.statements.length)),
    };
  });

  if (run.status === 'duplicate') return null;
  // Отказ по квоте возвращается текстом ответа: answerCallbackQuery обязателен.
  if (run.status === 'rate_limited') return TEXTS.rateLimited;
  const updated = run.value;
  if (!updated.ok) {
    await sendCardById(ctx, callback.chatId, userId, action.taskId);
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
  const run = await runGatedBatch(ctx, callback.updateId, callback.actorId, (condition) => {
    const update = updateTaskBatch(ctx.db, userId, taskId, input, ctx.nowSeconds, condition);
    return {
      statements: update.statements,
      resolve: (results: readonly D1Result[]) =>
        update.resolve(results.slice(0, update.statements.length)),
    };
  });

  if (run.status === 'duplicate') return null;
  // Первое отклонение по квоте отвечает на callback, а не молчанием.
  if (run.status === 'rate_limited') return TEXTS.rateLimited;
  const updated = run.value;
  if (!updated.ok) {
    // Устаревшая кнопка не перезаписывает задачу: показываем актуальное состояние.
    const shown = await sendCardById(ctx, callback.chatId, userId, taskId);
    return shown ? TEXTS.stale : TEXTS.unavailable;
  }
  await sendCard(ctx, callback.chatId, userId, updated.task);
  return undefined;
}
