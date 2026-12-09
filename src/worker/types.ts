/** Типы контекста Hono для Worker (без секретов в переменных контекста). */

export interface AuthContext {
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: string;
}

/** Минимальная проекция задачи для серверной проверки владения (TSK-005). */
export interface OwnedTask {
  readonly id: string;
  readonly userId: string;
  readonly taskNo: number;
  readonly version: number;
}

export interface AppVariables {
  auth?: AuthContext;
  task?: OwnedTask;
}
