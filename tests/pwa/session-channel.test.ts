import { describe, expect, it } from 'vitest';
import {
  createSessionChannel,
  SESSION_STORAGE_KEY,
  type BroadcastChannelLike,
  type StorageEventTargetLike,
} from '../../src/web/pwa/session-channel';

/**
 * PWA-07: смена сессии между вкладками без персональных данных в сообщении.
 */

function createBroadcast() {
  const channels: Array<{
    name: string;
    posted: unknown[];
    onmessage: ((event: { data?: unknown }) => void) | null;
    closed: boolean;
  }> = [];
  const createChannel = (name: string): BroadcastChannelLike => {
    const channel = {
      name,
      posted: [] as unknown[],
      onmessage: null as ((event: { data?: unknown }) => void) | null,
      closed: false,
      postMessage(message: unknown) {
        channel.posted.push(message);
        for (const other of channels) {
          if (other === channel) continue;
          other.onmessage?.({ data: message });
        }
      },
      close() {
        channel.closed = true;
      },
    };
    channels.push(channel);
    return channel;
  };
  return { channels, createChannel };
}

function createStorageTarget() {
  const listeners = new Set<(event: unknown) => void>();
  const target: StorageEventTargetLike = {
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
  return {
    target,
    emit(event: unknown) {
      for (const listener of listeners) listener(event);
    },
    count: () => listeners.size,
  };
}

describe('PWA-07: канал смены сессии', () => {
  it('выход в одной вкладке уведомляет другую без данных', () => {
    const broadcast = createBroadcast();
    const first = createSessionChannel({ createChannel: broadcast.createChannel, now: () => 42 });
    const second = createSessionChannel({ createChannel: broadcast.createChannel, now: () => 42 });
    let notified = 0;
    second.subscribe(() => {
      notified += 1;
    });

    first.publish('logout');

    expect(notified).toBe(1);
    const message = broadcast.channels[0]?.posted[0] as Record<string, unknown>;
    expect(Object.keys(message).sort()).toEqual(['at', 'reason', 'type']);
    expect(message.reason).toBe('logout');
    expect(JSON.stringify(message)).not.toContain('user');
  });

  it('без BroadcastChannel работает событие storage общего localStorage', () => {
    const storageTarget = createStorageTarget();
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const channel = createSessionChannel({
      createChannel: () => null,
      storage,
      storageTarget: storageTarget.target,
      now: () => 7,
    });
    let notified = 0;
    channel.subscribe(() => {
      notified += 1;
    });

    channel.publish('login');
    expect(values.has(SESSION_STORAGE_KEY)).toBe(true);

    // Соседняя вкладка получает событие storage с тем же ключом.
    storageTarget.emit({ key: SESSION_STORAGE_KEY, newValue: values.get(SESSION_STORAGE_KEY) });
    expect(notified).toBe(1);

    // Чужой ключ и повреждённое значение не уведомляют.
    storageTarget.emit({ key: 'taskboard.ui.v1.user', newValue: '{}' });
    storageTarget.emit({ key: SESSION_STORAGE_KEY, newValue: 'not json' });
    expect(notified).toBe(1);
  });

  it('после close подписка и транспорт не работают', () => {
    const broadcast = createBroadcast();
    const target = createStorageTarget();
    const values = new Map<string, string>();
    const channel = createSessionChannel({
      createChannel: broadcast.createChannel,
      storage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          values.set(key, value);
        },
      },
      storageTarget: target.target,
    });
    let notified = 0;
    channel.subscribe(() => {
      notified += 1;
    });
    channel.close();

    expect(broadcast.channels[0]?.closed).toBe(true);
    expect(target.count()).toBe(0);
    expect(notified).toBe(0);
  });
});
