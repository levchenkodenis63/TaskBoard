import { describe, expect, it } from 'vitest';
import { registerServiceWorker, type ServiceWorkerContainerLike } from '../../src/web/pwa/register';

/**
 * PWA-01/PWA-02: регистрация SW только в production и secure context.
 */

function createContainer(result: 'resolve' | 'reject' = 'resolve') {
  const calls: Array<{ scriptUrl: string; scope?: string }> = [];
  const container: ServiceWorkerContainerLike = {
    register: async (scriptUrl, options) => {
      calls.push({ scriptUrl, ...(options?.scope ? { scope: options.scope } : {}) });
      if (result === 'reject') throw new Error('registration failed');
      return {};
    },
  };
  return { container, calls };
}

describe('PWA-02: регистрация service worker', () => {
  it('регистрирует /sw.js с корневым scope в production и secure context', async () => {
    const { container, calls } = createContainer();
    const registered = await registerServiceWorker({
      production: true,
      secureContext: true,
      container,
    });

    expect(registered).toBe(true);
    expect(calls).toEqual([{ scriptUrl: '/sw.js', scope: '/' }]);
  });

  it('dev/HMR, небезопасный контекст и отсутствие поддержки SW оставляют Web', async () => {
    const dev = createContainer();
    await expect(
      registerServiceWorker({ production: false, secureContext: true, container: dev.container }),
    ).resolves.toBe(false);
    expect(dev.calls).toHaveLength(0);

    const insecure = createContainer();
    await expect(
      registerServiceWorker({ production: true, secureContext: false, container: insecure.container }),
    ).resolves.toBe(false);
    expect(insecure.calls).toHaveLength(0);

    await expect(
      registerServiceWorker({ production: true, secureContext: true, container: null }),
    ).resolves.toBe(false);
  });

  it('ошибка регистрации не ломает приложение и передаётся обработчику', async () => {
    const { container } = createContainer('reject');
    const errors: unknown[] = [];
    const registered = await registerServiceWorker({
      production: true,
      secureContext: true,
      container,
      onError: (error) => errors.push(error),
    });

    expect(registered).toBe(false);
    expect(errors).toHaveLength(1);
  });
});
