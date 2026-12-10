import type { Notice } from '../board/types';

/**
 * Автоскрытие подтверждений успеха (BUG-003).
 *
 * Модуль намеренно не зависит от React и DOM: компоненты подключают его через
 * `useMemo`/`useEffect`, а логика отсчётов проверяется в Node целевом тесте.
 */

/** Сколько обычное подтверждение об успехе остаётся на экране. */
export const NOTICE_TIMEOUT_MS = 8000;

/**
 * Самостоятельно скрывается только обычное подтверждение успеха. Ошибки,
 * сообщения с обязательным действием (`needsRefresh`) и состояния загрузки
 * сохраняют прежнее поведение.
 */
export function shouldAutoDismissNotice(
  notice: Pick<Notice, 'kind' | 'needsRefresh'>,
): boolean {
  return notice.kind === 'success' && notice.needsRefresh !== true;
}

export interface NoticeTimersOptions {
  /** Вызывается по истечении отсчёта конкретного сообщения. */
  readonly onTimeout: (id: number) => void;
  readonly delayMs?: number;
  readonly schedule?: (callback: () => void, delayMs: number) => unknown;
  readonly cancel?: (handle: unknown) => void;
}

export interface NoticeTimers {
  /**
   * Приводит набор отсчётов к переданным ID: новые запускаются, исчезнувшие
   * отменяются. Уже идущий отсчёт не перезапускается, поэтому повторный рендер
   * и появление других сообщений не сдвигают срок.
   */
  sync(ids: readonly number[]): void;
  /** Отменяет все отсчёты (ручное закрытие, размонтирование, выход). */
  clear(): void;
  /** Текущие ID с активным отсчётом — для проверок и диагностики. */
  activeIds(): number[];
}

/**
 * Реестр независимых отсчётов: у каждого сообщения свой таймер, поздний callback
 * отменённого сообщения ничего не делает и не может закрыть новое.
 */
export function createNoticeTimers(options: NoticeTimersOptions): NoticeTimers {
  const delayMs = options.delayMs ?? NOTICE_TIMEOUT_MS;
  const schedule =
    options.schedule ?? ((callback: () => void, delay: number) => setTimeout(callback, delay));
  const cancel = options.cancel ?? ((handle: unknown) => clearTimeout(handle as number));
  const handles = new Map<number, unknown>();

  const cancelId = (id: number): void => {
    if (!handles.has(id)) return;
    const handle = handles.get(id);
    handles.delete(id);
    cancel(handle);
  };

  return {
    sync(ids) {
      const wanted = new Set(ids);
      for (const id of [...handles.keys()]) {
        if (!wanted.has(id)) cancelId(id);
      }
      for (const id of wanted) {
        if (handles.has(id)) continue;
        handles.set(
          id,
          schedule(() => {
            // Callback отменённого или уже скрытого сообщения игнорируется.
            if (!handles.has(id)) return;
            handles.delete(id);
            options.onTimeout(id);
          }, delayMs),
        );
      }
    },
    clear() {
      for (const id of [...handles.keys()]) cancelId(id);
    },
    activeIds() {
      return [...handles.keys()];
    },
  };
}
