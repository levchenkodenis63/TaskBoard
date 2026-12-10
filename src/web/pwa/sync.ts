/**
 * Синхронизация по событиям жизненного цикла (TSK-010, PWA-05).
 *
 * Один процесс обновления для возврата в приложение: `visibilitychange`,
 * focus, восстановление страницы из BFCache (`pageshow`) и `online`.
 * События одного возврата объединяются; скрытая вкладка не инициирует
 * фоновое чтение. Во время выполняющегося обновления запрос не дублируется,
 * а необходимый следующий запуск выполняется один раз после него.
 *
 * Модуль не зависит от DOM и React: цели событий внедряются, поэтому
 * сценарии проверяются в Node.
 */

export interface SyncTarget {
  addEventListener(type: string, listener: (event?: unknown) => void): void;
  removeEventListener(type: string, listener: (event?: unknown) => void): void;
}

export interface SyncOptions {
  refresh: () => void | Promise<void>;
  isVisible: () => boolean;
  windowTarget: SyncTarget;
  documentTarget: SyncTarget;
  /** Планировщик объединения событий одного возврата; по умолчанию микрозадача. */
  defer?: (callback: () => void) => void;
}

const WINDOW_EVENTS = ['focus', 'online', 'pageshow'] as const;
const DOCUMENT_EVENTS = ['visibilitychange'] as const;

/**
 * Подписывается на события и возвращает функцию отписки.
 * Ручное обновление идёт мимо координатора и объединяется в контроллере.
 */
export function startSync(options: SyncOptions): () => void {
  const defer = options.defer ?? ((callback: () => void) => void Promise.resolve().then(callback));
  let queued = false;
  let scheduled = false;
  let running = false;

  const runRefresh = (): void => {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    queued = false;
    void Promise.resolve()
      .then(options.refresh)
      .catch(() => undefined)
      .then(() => {
        running = false;
        if (queued) runRefresh();
      });
  };

  const flush = (): void => {
    scheduled = false;
    if (!queued) return;
    queued = false;
    runRefresh();
  };

  const trigger = (): void => {
    queued = true;
    if (scheduled) return;
    scheduled = true;
    defer(flush);
  };

  const onReturn = (): void => {
    if (!options.isVisible()) return;
    trigger();
  };

  for (const type of WINDOW_EVENTS) options.windowTarget.addEventListener(type, onReturn);
  for (const type of DOCUMENT_EVENTS) options.documentTarget.addEventListener(type, onReturn);

  return () => {
    for (const type of WINDOW_EVENTS) options.windowTarget.removeEventListener(type, onReturn);
    for (const type of DOCUMENT_EVENTS) {
      options.documentTarget.removeEventListener(type, onReturn);
    }
  };
}
