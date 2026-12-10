/**
 * Канал смены сессии между вкладками (TSK-010, PWA-07).
 *
 * Выход или вход в одной вкладке меняет общую cookie, поэтому другие вкладки
 * должны скрыть приватный снимок прежнего пользователя. Сообщение не содержит
 * идентификаторов, задач и секретов: только причина и время, по которым
 * вкладка сама перечитывает `/me`.
 *
 * Транспорт: `BroadcastChannel`, если браузер его поддерживает, иначе событие
 * `storage` общего localStorage. Модуль не зависит от DOM: оба транспорта
 * внедряются, поэтому сценарии проверяются в Node.
 */

export const SESSION_CHANNEL_NAME = 'taskboard:session';
export const SESSION_STORAGE_KEY = 'taskboard:session-change';

export type SessionChangeReason = 'logout' | 'login';

export interface SessionMessage {
  readonly type: typeof SESSION_CHANNEL_NAME;
  readonly reason: SessionChangeReason;
  /** Монотонное время публикации: повторное чтение одного сообщения не нужно. */
  readonly at: number;
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data?: unknown }) => void) | null;
}

export interface StorageEventTargetLike {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SessionChannel {
  /** Опубликовать смену сессии; вызывается после выхода или входа. */
  publish(reason: SessionChangeReason): void;
  /** Подписка на смену сессии в другой вкладке. */
  subscribe(listener: () => void): () => void;
  close(): void;
}

export interface SessionChannelOptions {
  createChannel?: (name: string) => BroadcastChannelLike | null;
  storage?: StorageLike | null;
  storageTarget?: StorageEventTargetLike | null;
  now?: () => number;
}

function parseMessage(raw: string | null | undefined): SessionMessage | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const reason = record.reason;
  if (record.type !== SESSION_CHANNEL_NAME) return null;
  if (reason !== 'logout' && reason !== 'login') return null;
  const at = typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : 0;
  return { type: SESSION_CHANNEL_NAME, reason, at };
}

export function createSessionChannel(options: SessionChannelOptions = {}): SessionChannel {
  const now = options.now ?? (() => Date.now());
  const channel = options.createChannel
    ? options.createChannel(SESSION_CHANNEL_NAME)
    : typeof globalThis.BroadcastChannel === 'function'
      ? (new globalThis.BroadcastChannel(SESSION_CHANNEL_NAME) as BroadcastChannelLike)
      : null;
  const storage = options.storage ?? null;
  const storageTarget = options.storageTarget ?? null;
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const onMessage = (event: { data?: unknown }): void => {
    const message = parseMessage(
      typeof event.data === 'string' ? event.data : JSON.stringify(event.data),
    );
    if (message) notify();
  };

  const onStorage = (event: unknown): void => {
    const record = event as { key?: string; newValue?: string | null } | null;
    if (!record || record.key !== SESSION_STORAGE_KEY) return;
    const message = parseMessage(record.newValue);
    if (message) notify();
  };

  if (channel) channel.onmessage = onMessage;
  storageTarget?.addEventListener('storage', onStorage);

  return {
    publish(reason) {
      const message: SessionMessage = { type: SESSION_CHANNEL_NAME, reason, at: now() };
      channel?.postMessage(message);
      try {
        storage?.setItem(SESSION_STORAGE_KEY, JSON.stringify(message));
      } catch {
        // Приватный режим без storage: остаётся BroadcastChannel.
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      listeners.clear();
      storageTarget?.removeEventListener('storage', onStorage);
      if (channel) {
        channel.onmessage = null;
        channel.close();
      }
    },
  };
}
