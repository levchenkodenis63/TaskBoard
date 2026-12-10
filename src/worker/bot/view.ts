import type { Task } from '../../shared/dto';
import { PRIORITIES, type Priority, type Status } from '../../shared/enums';
import type { Period, StatusPage } from '../services/tasks';
import {
  MAX_MESSAGE_TEXT_LENGTH,
  type InlineKeyboardMarkup,
  type ReplyKeyboardMarkup,
} from './api';
import { canEncodePageOffset, encodeCallback } from './callbacks';

/**
 * Тексты и клавиатуры бота: plain text без parse_mode, чтобы приватное
 * содержимое задач не интерпретировалось как разметка. Все подписи кнопок
 * меню одновременно являются командами, поэтому их точное совпадение
 * перехватывается до создания задачи.
 */

export const MENU_NEW = 'Новая задача';
export const MENU_LIST = 'Мои задачи';
export const MENU_WIP = 'В работе';
export const MENU_BOARD = 'Открыть доску';

export const TEXTS = {
  welcome: 'Привет! Отправьте текст сообщением — сохраню его как задачу в BACKLOG с приоритетом NORMAL.',
  help:
    'Как это работает:\n' +
    '• Обычный текст создаёт задачу (Summary до 200 символов).\n' +
    '• «Мои задачи» — списки по статусам, «В работе» — текущие.\n' +
    '• В карточке: статус, приоритет, редактирование, проект.\n' +
    '• Редактирование — только после выбора поля, выход по /cancel.\n' +
    '• Удаление задачи — в Web.',
  promptNewTask:
    'Отправьте текст задачи. Он станет Summary; описание и проект можно добавить в карточке.',
  mediaHint: 'Пока понимаю только текст. Отправьте задачу сообщением.',
  unknownCommand: 'Не знаю такую команду. /help — что я умею.',
  unlinked: 'Чтобы начать, привяжите Telegram-вход на доске и подтвердите телефон:',
  summaryRequired: 'Пустой текст не станет задачей. Отправьте Summary и повторите.',
  summaryTooLong: 'Summary — до 200 символов. Сократите текст и отправьте снова.',
  descriptionTooLong: 'Description — до 10 000 символов. Сократите текст и отправьте снова.',
  rateLimited: 'Слишком много изменений подряд. Подождите минуту и повторите.',
  cancelled: 'Режим редактирования закрыт. Следующий текст снова создаст задачу.',
  nothingToCancel: 'Сейчас нечего отменять. Отправьте текст — создам задачу.',
  editSummaryPrompt: 'Отправьте новое Summary (1–200 символов) или /cancel.',
  editDescriptionPrompt: 'Отправьте новое Description (до 10 000 символов) или /cancel.',
  newProjectPrompt: 'Отправьте название проекта (1–80 символов) или /cancel.',
  editChooser: 'Что изменить?',
  projectChooser: 'Выберите проект для задачи:',
  projectNameConflict: 'Проект с таким названием уже есть — он показан в списке.',
  projectUnavailable: 'Проект больше недоступен. Откройте список проектов заново.',
  stale: 'Задача уже изменилась. Вот актуальное состояние.',
  unavailable: 'Задача недоступна: возможно, она удалена.',
  expiredButton: 'Кнопка устарела. Откройте карточку или список заново.',
  saved: 'Сохранено.',
  done: 'Готово.',
  listEmpty: 'Пока пусто.',
  boardHint: 'Доска открывается в Web.',
} as const;

export const STATUS_LABELS: Readonly<Record<Status, string>> = {
  BACKLOG: 'BACKLOG',
  IN_PROGRESS: 'IN PROGRESS',
  DONE: 'DONE',
};

export const PERIOD_LABELS: Readonly<Record<Period, string>> = {
  today: 'Сегодня',
  '7d': '7 дней',
  '30d': '30 дней',
  all: 'Все',
};

const MAX_LIST_SUMMARY = 80;
const MAX_CARD_SUMMARY = 300;
const MAX_CARD_DESCRIPTION = 300;
/** Сколько личных проектов показывается на одной странице меню выбора. */
export const PROJECT_PAGE_SIZE = 10;

/** Подпись меню проектов: страница и общее число доступных проектов. */
export function targetProjectMenuText(total: number, offset: number): string {
  if (total === 0) {
    return `${TEXTS.projectChooser}\nПроектов пока нет — создайте первый или оставьте задачу без проекта.`;
  }
  const page = Math.floor(offset / PROJECT_PAGE_SIZE) + 1;
  const pages = Math.ceil(total / PROJECT_PAGE_SIZE);
  return pages > 1
    ? `${TEXTS.projectChooser}\nПроекты ${offset + 1}–${Math.min(offset + PROJECT_PAGE_SIZE, total)} из ${total} · страница ${page}/${pages}`
    : TEXTS.projectChooser;
}

/** Обрезка по code points: предел sendMessage — 4096 символов. */
export function clampText(value: string, limit: number = MAX_MESSAGE_TEXT_LENGTH): string {
  const points = [...value];
  if (points.length <= limit) return value;
  return `${points.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

export function boardUrl(appOrigin: string): string {
  return `${appOrigin}/`;
}

export function taskUrl(appOrigin: string, taskId: string): string {
  return `${appOrigin}/tasks/${taskId}`;
}

export function loginUrl(appOrigin: string): string {
  return `${appOrigin}/auth/telegram/start`;
}

export function mainMenuKeyboard(): ReplyKeyboardMarkup {
  return {
    keyboard: [[{ text: MENU_NEW }, { text: MENU_LIST }], [{ text: MENU_WIP }, { text: MENU_BOARD }]],
    resize_keyboard: true,
    is_persistent: true,
  };
}

export function loginKeyboard(appOrigin: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [[{ text: 'Войти через Telegram', url: loginUrl(appOrigin) }]],
  };
}

export function boardKeyboard(appOrigin: string): InlineKeyboardMarkup {
  return { inline_keyboard: [[{ text: MENU_BOARD, url: boardUrl(appOrigin) }]] };
}

function projectLine(projectName: string | null): string {
  return projectName ? `\nПроект: ${clampText(projectName, 80)}` : '\nПроект: без проекта';
}

export function cardText(task: Task, projectName: string | null): string {
  const lines = [
    `${task.key} · ${STATUS_LABELS[task.status]} · ${task.priority}`,
    clampText(task.summary, MAX_CARD_SUMMARY),
  ];
  if (task.description.length > 0) {
    lines.push(clampText(task.description, MAX_CARD_DESCRIPTION));
  }
  lines.push(projectLine(projectName).trimStart());
  return clampText(lines.join('\n'));
}

export function cardKeyboard(task: Task, appOrigin: string): InlineKeyboardMarkup {
  const done = {
    text: 'Выполнено',
    callback_data: encodeCallback({
      kind: 'status',
      taskId: task.id,
      status: 'DONE',
      version: task.version,
    }),
  };
  const toWork = {
    text: 'В работу',
    callback_data: encodeCallback({
      kind: 'status',
      taskId: task.id,
      status: 'IN_PROGRESS',
      version: task.version,
    }),
  };
  // Кнопка не предлагает уже действующий статус: лишних мутаций нет.
  const statusButtons =
    task.status === 'DONE'
      ? [
          {
            text: 'Вернуть в работу',
            callback_data: encodeCallback({
              kind: 'status',
              taskId: task.id,
              status: 'BACKLOG',
              version: task.version,
            }),
          },
        ]
      : task.status === 'IN_PROGRESS'
        ? [done]
        : [toWork, done];

  return {
    inline_keyboard: [
      statusButtons,
      [
        {
          text: 'Приоритет',
          callback_data: encodeCallback({
            kind: 'priorityMenu',
            taskId: task.id,
            version: task.version,
          }),
        },
        { text: 'Редактировать', callback_data: encodeCallback({ kind: 'editMenu', taskId: task.id }) },
      ],
      [{ text: 'Открыть задачу', url: taskUrl(appOrigin, task.id) }],
    ],
  };
}

export function priorityKeyboard(task: Task): InlineKeyboardMarkup {
  const row: Array<{ text: string; callback_data: string }> = [];
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (const priority of PRIORITIES) {
    row.push({
      text: priority === task.priority ? `• ${priority}` : priority,
      callback_data: encodeCallback({
        kind: 'priority',
        taskId: task.id,
        priority: priority as Priority,
        version: task.version,
      }),
    });
    if (row.length === 3) {
      rows.push(row.splice(0, row.length));
    }
  }
  if (row.length > 0) rows.push(row);
  rows.push([{ text: 'Назад', callback_data: encodeCallback({ kind: 'card', taskId: task.id }) }]);
  return { inline_keyboard: rows };
}

export function editMenuKeyboard(task: Task): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        {
          text: 'Summary',
          callback_data: encodeCallback({ kind: 'editField', taskId: task.id, field: 'summary' }),
        },
        {
          text: 'Description',
          callback_data: encodeCallback({ kind: 'editField', taskId: task.id, field: 'description' }),
        },
      ],
      [
        {
          text: 'Проект',
          callback_data: encodeCallback({ kind: 'projectMenu', taskId: task.id, offset: 0 }),
        },
      ],
      [{ text: 'Назад', callback_data: encodeCallback({ kind: 'card', taskId: task.id }) }],
    ],
  };
}

/**
 * Меню проектов для конкретной задачи: каждая кнопка несёт серверный токен с
 * владельцем, задачей, версией и сроком, поэтому кнопка из старого меню не
 * изменит другую задачу и истекает. Доступны все личные проекты — страницами
 * по 10, продолжение строится только при реально существующей странице.
 */
export interface ProjectMenuEntries {
  readonly taskId: string;
  /** Проекты текущей страницы в порядке отображения. */
  readonly items: ReadonlyArray<{ readonly name: string; readonly token: string }>;
  readonly clearToken: string;
  readonly createToken: string;
  readonly offset: number;
  readonly total: number;
}

export function projectMenuKeyboard(entries: ProjectMenuEntries): InlineKeyboardMarkup {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (const item of entries.items) {
    rows.push([
      {
        text: clampText(item.name, 48),
        callback_data: encodeCallback({ kind: 'assign', token: item.token }),
      },
    ]);
  }
  rows.push([
    { text: 'Без проекта', callback_data: encodeCallback({ kind: 'clearProject', token: entries.clearToken }) },
    { text: 'Новый проект', callback_data: encodeCallback({ kind: 'newProject', token: entries.createToken }) },
  ]);

  const navigation: Array<{ text: string; callback_data: string }> = [];
  if (entries.offset > 0) {
    navigation.push({
      text: 'Назад',
      callback_data: encodeCallback({
        kind: 'projectMenu',
        taskId: entries.taskId,
        offset: Math.max(0, entries.offset - PROJECT_PAGE_SIZE),
      }),
    });
  }
  const nextOffset = entries.offset + PROJECT_PAGE_SIZE;
  if (entries.offset + entries.items.length < entries.total && canEncodePageOffset(nextOffset)) {
    navigation.push({
      text: 'Дальше',
      callback_data: encodeCallback({
        kind: 'projectMenu',
        taskId: entries.taskId,
        offset: nextOffset,
      }),
    });
  }
  if (navigation.length > 0) rows.push(navigation);

  rows.push([{ text: 'К задаче', callback_data: encodeCallback({ kind: 'card', taskId: entries.taskId }) }]);
  return { inline_keyboard: rows };
}

export function statusListKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: 'BACKLOG', callback_data: encodeCallback({ kind: 'list', status: 'BACKLOG', period: '7d' }) },
        {
          text: 'IN PROGRESS',
          callback_data: encodeCallback({ kind: 'list', status: 'IN_PROGRESS', period: '7d' }),
        },
      ],
      [{ text: 'DONE', callback_data: encodeCallback({ kind: 'list', status: 'DONE', period: '7d' }) }],
    ],
  };
}

export function listText(page: StatusPage, status: Status, period: Period): string {
  const header =
    status === 'DONE'
      ? `${STATUS_LABELS[status]} · ${PERIOD_LABELS[period]} · всего ${page.total}`
      : `${STATUS_LABELS[status]} · всего ${page.total}`;

  if (page.tasks.length === 0) {
    const footer =
      status === 'DONE' && page.hiddenDone > 0
        ? `\nСкрыто за пределами периода: ${page.hiddenDone}. Откройте «30 дней» или «Все».`
        : '';
    return clampText(`${header}\n\n${TEXTS.listEmpty}${footer}`);
  }

  const lines: string[] = [header];
  let currentPriority: Priority | null = null;
  for (const task of page.tasks) {
    if (task.priority !== currentPriority) {
      currentPriority = task.priority;
      lines.push('', currentPriority);
    }
    lines.push(`· ${task.key} — ${clampText(task.summary, MAX_LIST_SUMMARY)}`);
  }

  lines.push('', `На странице ${page.tasks.length} из ${page.total}`);
  if (status === 'DONE' && page.hiddenDone > 0) {
    lines.push(`Скрыто за пределами периода: ${page.hiddenDone}.`);
  }
  lines.push(page.nextCursor !== null ? 'Есть ещё — кнопка «Дальше».' : 'Это конец списка.');
  return clampText(lines.join('\n'));
}

export function listKeyboard(
  page: StatusPage,
  status: Status,
  period: Period,
  nextToken: string | null,
): InlineKeyboardMarkup {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  // Кнопка продолжения выдаётся только вместе с серверным токеном страницы.
  if (page.nextCursor !== null && nextToken !== null) {
    rows.push([{ text: 'Дальше', callback_data: encodeCallback({ kind: 'next', token: nextToken }) }]);
  }
  if (status === 'DONE') {
    const periods: Period[] = ['today', '7d', '30d', 'all'];
    rows.push(
      periods.map((value) => ({
        text: value === period ? `• ${PERIOD_LABELS[value]}` : PERIOD_LABELS[value],
        callback_data: encodeCallback({ kind: 'list', status, period: value }),
      })),
    );
  }
  rows.push([{ text: 'К статусам', callback_data: encodeCallback({ kind: 'menu', action: 'list' }) }]);
  return { inline_keyboard: rows };
}
