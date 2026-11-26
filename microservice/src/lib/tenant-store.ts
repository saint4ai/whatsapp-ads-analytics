// AsyncLocalStorage с tenantId ТЕКУЩЕГО запроса — для RLS-контекста БД.
//
// Ставится в requireTenantApiKey (клиентский tenant-запрос). Prisma-расширение (lib/prisma.ts)
// читает его и на КАЖДЫЙ tenant-scoped запрос выставляет Postgres app.current_tenant внутри
// транзакции → RLS-политики (миграция 006/007) замыкают ЧТЕНИЕ на этот tenant на уровне БД.
//
// ВАЖНО про scope: используем run() из onRequest-хука (server.ts) — на КАЖДЫЙ HTTP-запрос свежий
// объект-стор. НЕ enterWith: он не ограничивает контекст запросом и ТЕЧЁТ в фоновые/крон-пути
// (наблюдали: контекст дашборд-запроса бляйдил в reconcile-вставку → ложный отказ RLS). Крон/фон
// вне запроса → стора нет → контекст пуст → политика их пускает (доверенные внутренние пути).

import { AsyncLocalStorage } from 'node:async_hooks';

type Store = { tenant?: string };

export const tenantStore = new AsyncLocalStorage<Store>();

/** Обёртка запроса в свежий per-request scope. Зовётся onRequest-хуком (server.ts). */
export function runWithTenantScope(done: () => void): void {
  tenantStore.run({}, done);
}

/** Зафиксировать tenantId для текущего запроса (мутирует per-request объект из run()). */
export function setTenantContext(tenantId: string): void {
  const s = tenantStore.getStore();
  if (s) s.tenant = tenantId;
}

export function getTenantContext(): string | undefined {
  return tenantStore.getStore()?.tenant;
}
