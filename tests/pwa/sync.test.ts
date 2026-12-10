import { describe, expect, it } from 'vitest';
import { startSync, type SyncTarget } from '../../src/web/pwa/sync';

/**
 * PWA-05: события возврата объединяются, скрытая вкладка не читает данные.
 */

interface FakeTarget extends SyncTarget {
  fire(type: string, event?: unknown): void;
  readonly types: string[];
}

function createTarget(): FakeTarget {
  const listeners = new Map<string, Set<(event?: unknown) => void>>();
  return {
    types: [],
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
      this.types.push(type);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    fire(type, event) {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
}

function setup(options: { visible?: boolean } = {}) {
  const windowTarget = createTarget();
  const documentTarget = createTarget();
  let visible = options.visible ?? true;
  const deferred: Array<() => void> = [];
  let refreshes = 0;
  let offlineEvents = 0;
  const stop = startSync({
    refresh: () => {
      refreshes += 1;
    },
    isVisible: () => visible,
    windowTarget,
    documentTarget,
    onOffline: () => {
      offlineEvents += 1;
    },
    defer: (callback) => deferred.push(callback),
  });
  return {
    windowTarget,
    documentTarget,
    deferred,
    stop,
    refreshes: () => refreshes,
    offlineEvents: () => offlineEvents,
    async flush() {
      while (deferred.length > 0) deferred.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    },
    setVisible(value: boolean) {
      visible = value;
    },
  };
}

describe('PWA-05: события возврата', () => {
  it('подписан на возврат, сеть и потерю связи', () => {
    const sync = setup();
    expect(sync.windowTarget.types).toEqual(['focus', 'online', 'pageshow', 'offline']);
    expect(sync.documentTarget.types).toEqual(['visibilitychange']);
  });

  it('потеря связи обновляет статус без сетевого чтения', async () => {
    const sync = setup({ visible: false });
    sync.windowTarget.fire('offline');
    await sync.flush();
    expect(sync.offlineEvents()).toBe(1);
    // Скрытая вкладка и offline не запускают чтение.
    expect(sync.refreshes()).toBe(0);

    sync.setVisible(true);
    sync.windowTarget.fire('offline');
    await sync.flush();
    expect(sync.offlineEvents()).toBe(2);
    expect(sync.refreshes()).toBe(0);
  });

  it('фокус и видимость одного возврата дают одно обновление', async () => {
    const sync = setup();
    sync.windowTarget.fire('focus');
    sync.documentTarget.fire('visibilitychange');
    sync.windowTarget.fire('pageshow', { persisted: true });
    expect(sync.refreshes()).toBe(0);
    await sync.flush();
    expect(sync.refreshes()).toBe(1);
  });

  it('скрытая вкладка не инициирует фоновое обновление', async () => {
    const sync = setup({ visible: false });
    sync.windowTarget.fire('focus');
    sync.documentTarget.fire('visibilitychange');
    sync.windowTarget.fire('online');
    await sync.flush();
    expect(sync.refreshes()).toBe(0);

    sync.setVisible(true);
    sync.documentTarget.fire('visibilitychange');
    await sync.flush();
    expect(sync.refreshes()).toBe(1);
  });

  it('после отписки события больше не обновляют данные', async () => {
    const sync = setup();
    sync.stop();
    sync.windowTarget.fire('focus');
    sync.documentTarget.fire('visibilitychange');
    await sync.flush();
    expect(sync.refreshes()).toBe(0);
  });

  it('обновление во время выполняющегося запроса повторяется один раз', async () => {
    const windowTarget = createTarget();
    const documentTarget = createTarget();
    const deferred: Array<() => void> = [];
    const pending: { finish: (() => void) | null } = { finish: null };
    let refreshes = 0;
    startSync({
      refresh: () => {
        refreshes += 1;
        return new Promise<void>((resolve) => {
          pending.finish = resolve;
        });
      },
      isVisible: () => true,
      windowTarget,
      documentTarget,
      defer: (callback) => deferred.push(callback),
    });

    windowTarget.fire('focus');
    deferred.shift()?.();
    await Promise.resolve();
    expect(refreshes).toBe(1);

    // Сеть вернулась, пока чтение ещё выполнялось: запрос не теряется.
    windowTarget.fire('online');
    windowTarget.fire('focus');
    deferred.shift()?.();
    expect(refreshes).toBe(1);
    pending.finish?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshes).toBe(2);
  });

  it('событие во время чужого (ручного) чтения даёт повтор после него', async () => {
    const windowTarget = createTarget();
    const documentTarget = createTarget();
    const deferred: Array<() => void> = [];
    const resolvers: Array<() => void> = [];
    let manualInFlight = true;
    let refreshes = 0;
    startSync({
      refresh: () => {
        refreshes += 1;
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
      isBusy: () => manualInFlight,
      isVisible: () => true,
      windowTarget,
      documentTarget,
      defer: (callback) => deferred.push(callback),
    });

    // Событие online пришло, пока выполнялся ручной refresh.
    windowTarget.fire('online');
    deferred.shift()?.();
    await Promise.resolve();
    expect(refreshes).toBe(1);

    // Ручной запрос завершился: координатор запускает собственное чтение.
    manualInFlight = false;
    resolvers[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshes).toBe(2);
    resolvers[1]?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshes).toBe(2);
  });
});
