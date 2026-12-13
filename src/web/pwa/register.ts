/**
 * Регистрация service worker (TSK-010).
 *
 * Без DOM-типов: модуль проверяется в Node-тестах. Регистрация выполняется
 * только для production-сборки в поддерживаемом secure context. HMR, dev,
 * отсутствие поддержки SW и ошибка регистрации оставляют рабочий Web.
 */

export interface ServiceWorkerContainerLike {
  register(scriptUrl: string, options?: { scope?: string }): Promise<unknown>;
}

export interface RegisterServiceWorkerOptions {
  /** Production-сборка: в dev/HMR service worker не регистрируется. */
  readonly production: boolean;
  /** window.isSecureContext: http://localhost считается secure. */
  readonly secureContext: boolean;
  /** navigator.serviceWorker или null, если браузер не поддерживает SW. */
  readonly container: ServiceWorkerContainerLike | null | undefined;
  readonly scriptUrl?: string;
  readonly scope?: string;
  readonly onError?: (error: unknown) => void;
}

export const SERVICE_WORKER_URL = '/sw.js';
export const SERVICE_WORKER_SCOPE = '/';

/** Возвращает true, если регистрация действительно запрошена. */
export async function registerServiceWorker(
  options: RegisterServiceWorkerOptions,
): Promise<boolean> {
  if (!options.production) return false;
  if (!options.secureContext) return false;
  const container = options.container;
  if (!container) return false;
  try {
    await container.register(options.scriptUrl ?? SERVICE_WORKER_URL, {
      scope: options.scope ?? SERVICE_WORKER_SCOPE,
    });
    return true;
  } catch (error) {
    options.onError?.(error);
    return false;
  }
}
