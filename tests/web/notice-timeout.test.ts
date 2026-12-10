import { describe, expect, it } from 'vitest';
import {
  createNoticeTimers,
  NOTICE_TIMEOUT_MS,
  shouldAutoDismissNotice,
} from '../../src/web/components/useNoticeTimeout';

interface Scheduled {
  readonly handle: number;
  readonly delayMs: number;
  readonly callback: () => void;
}

/** Ручные часы: фиксируют задержки, отмены и порядок срабатывания. */
function createClock() {
  const scheduled = new Map<number, Scheduled>();
  const cancelled: number[] = [];
  let nextHandle = 0;
  return {
    scheduled,
    cancelled,
    schedule(callback: () => void, delayMs: number): unknown {
      nextHandle += 1;
      scheduled.set(nextHandle, { handle: nextHandle, delayMs, callback });
      return nextHandle;
    },
    cancel(handle: unknown): void {
      const id = handle as number;
      cancelled.push(id);
      scheduled.delete(id);
    },
    /** Имитация срабатывания таймера без удаления из плана. */
    fire(handle: number): void {
      scheduled.get(handle)?.callback();
    },
  };
}

describe('shouldAutoDismissNotice', () => {
  it('скрывает обычные подтверждения успеха', () => {
    expect(shouldAutoDismissNotice({ kind: 'success' })).toBe(true);
    expect(shouldAutoDismissNotice({ kind: 'success', needsRefresh: false })).toBe(true);
  });

  it('оставляет ошибки, info и сообщения с обязательным действием', () => {
    expect(shouldAutoDismissNotice({ kind: 'error' })).toBe(false);
    expect(shouldAutoDismissNotice({ kind: 'info' })).toBe(false);
    expect(shouldAutoDismissNotice({ kind: 'success', needsRefresh: true })).toBe(false);
  });
});

describe('createNoticeTimers', () => {
  it('назначает 8 секунд по умолчанию', () => {
    const clock = createClock();
    const fired: number[] = [];
    const timers = createNoticeTimers({
      onTimeout: (id) => fired.push(id),
      schedule: clock.schedule,
      cancel: clock.cancel,
    });

    timers.sync([1]);

    expect(clock.scheduled.get(1)?.delayMs).toBe(NOTICE_TIMEOUT_MS);
    expect(NOTICE_TIMEOUT_MS).toBe(8000);
  });

  it('ведёт независимые отсчёты и не сдвигает их при повторном sync', () => {
    const clock = createClock();
    const fired: number[] = [];
    const timers = createNoticeTimers({
      onTimeout: (id) => fired.push(id),
      schedule: clock.schedule,
      cancel: clock.cancel,
    });

    timers.sync([1]);
    const first = clock.scheduled.get(1);
    timers.sync([1]);
    expect(clock.scheduled.get(1)).toBe(first);
    expect(clock.cancelled).toEqual([]);

    timers.sync([1, 2]);
    expect(clock.scheduled.size).toBe(2);

    clock.fire(1);
    expect(fired).toEqual([1]);
    expect(timers.activeIds()).toEqual([2]);
    clock.fire(2);
    expect(fired).toEqual([1, 2]);
  });

  it('отменяет отсчёт при ручном закрытии', () => {
    const clock = createClock();
    const fired: number[] = [];
    const timers = createNoticeTimers({
      onTimeout: (id) => fired.push(id),
      schedule: clock.schedule,
      cancel: clock.cancel,
    });

    timers.sync([1]);
    timers.sync([]);

    expect(clock.cancelled).toEqual([1]);
    expect(timers.activeIds()).toEqual([]);
    expect(fired).toEqual([]);
  });

  it('поздний callback закрытого сообщения не закрывает новое', () => {
    const clock = createClock();
    const fired: number[] = [];
    const timers = createNoticeTimers({
      onTimeout: (id) => fired.push(id),
      schedule: clock.schedule,
      cancel: clock.cancel,
    });

    timers.sync([1]);
    const stale = clock.scheduled.get(1);
    timers.sync([]);
    timers.sync([2]);

    stale?.callback();
    expect(fired).toEqual([]);
    expect(timers.activeIds()).toEqual([2]);
  });

  it('clear отменяет все отсчёты', () => {
    const clock = createClock();
    const fired: number[] = [];
    const timers = createNoticeTimers({
      onTimeout: (id) => fired.push(id),
      schedule: clock.schedule,
      cancel: clock.cancel,
    });

    timers.sync([1, 2]);
    timers.clear();

    expect(timers.activeIds()).toEqual([]);
    expect(clock.cancelled.sort()).toEqual([1, 2]);
    clock.fire(1);
    clock.fire(2);
    expect(fired).toEqual([]);
  });
});
