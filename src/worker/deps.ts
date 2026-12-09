import type { FetchLike } from './auth/oidc';

/** Внешние зависимости Worker, подменяемые в тестах. */
export interface AppDependencies {
  /** Текущее время в секундах Unix (UTC). */
  readonly nowSeconds: () => number;
  /** Сетевой клиент для discovery, JWKS и token endpoint. */
  readonly fetch: FetchLike;
}

export const defaultDependencies: AppDependencies = {
  nowSeconds: () => Math.floor(Date.now() / 1000),
  fetch: (input, init) => fetch(input, init),
};
