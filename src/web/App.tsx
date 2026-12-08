import { STATUSES } from '../shared/enums';

/**
 * Минимальная оболочка scaffold: пустая доска-заглушка.
 * Реальные представления (Board/Compact) — отдельные задачи MVP.
 */
export function App() {
  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900 dark:bg-slate-900 dark:text-slate-100">
      <header className="border-b border-slate-200 px-4 py-3 dark:border-slate-700">
        <h1 className="text-lg font-semibold">TaskBoard</h1>
      </header>
      <main className="flex-1 px-4 py-6">
        <p className="mb-4 text-sm text-slate-600 dark:text-slate-400">
          Каркас приложения. Задачи и авторизация появятся в следующих задачах.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {STATUSES.map((status) => (
            <section
              key={status}
              aria-label={status}
              className="rounded-lg border border-dashed border-slate-300 p-4 text-center text-sm text-slate-500 dark:border-slate-600 dark:text-slate-400"
            >
              {status}
              <span className="mt-2 block text-xs">пусто</span>
            </section>
          ))}
        </div>
      </main>
    </div>
  );
}
