import { PrismaClient } from '@prisma/client';
import { config } from './config.ts';
import { getTenantContext } from './tenant-store.ts';

// Явный размер пула соединений.
//
// Один входящий webhook = до ~8 последовательных запросов (upsert conv, attribution,
// TTFR, message, rematch, amo-link). Дефолтный пул Prisma (physical_cpu*2+1 ≈ 5 на
// 2-vCPU сервере) под бурстом сообщений упирается в pool_timeout → запрос падает, а
// т.к. обработка fire-and-forget — сообщение может потеряться. Ставим фиксированный
// лимит с запасом. max_connections Postgres по умолчанию 100; Evolution живёт на том же
// сервере, поэтому берём умеренные 15 (переопределяется через env при необходимости).
// Если параметр уже задан в DATABASE_URL — не трогаем.
function withPool(url: string): string {
  const limit = Number(process.env.PRISMA_CONNECTION_LIMIT ?? 15);
  const poolTimeout = Number(process.env.PRISMA_POOL_TIMEOUT ?? 20);
  try {
    const u = new URL(url);
    if (!u.searchParams.has('connection_limit')) u.searchParams.set('connection_limit', String(limit));
    if (!u.searchParams.has('pool_timeout')) u.searchParams.set('pool_timeout', String(poolTimeout));
    return u.toString();
  } catch {
    return url; // нестандартный URL — оставляем как есть, не ломаем запуск
  }
}

// НЕрасширённый клиент. Экспортируется для случаев, где нужен $transaction([...]) / интерактивная
// транзакция БЕЗ пере-входа в query-расширение (см. metric-cache.replaceRange): расширение оборачивает
// КАЖДУЮ операцию в свою base.$transaction под tenant-контекстом, и массив-транзакция на РАСШИРЕННОМ
// клиенте получил бы обычные Promise вместо PrismaPromise → сломанная атомарность/ошибка.
export const base = new PrismaClient({
  datasourceUrl: withPool(config.DATABASE_URL),
  log: config.LOG_LEVEL === 'debug' ? ['warn', 'error'] : ['error'],
});

// RLS-контекст: на КЛИЕНТСКИЙ tenant-запрос (ALS-контекст задан в requireTenantApiKey) выставляем
// Postgres app.current_tenant внутри транзакции и гоняем ту же операцию на ней → RLS-политики
// (миграция 006) замыкают выборку на этот tenant на уровне БД (defense-in-depth поверх app-фильтра).
// Без контекста (крон/админ/вебхуки) и на raw-операциях — идём как есть (политика их пускает).
// base.$transaction на НЕрасширённом клиенте → tx не триггерит расширение повторно (нет рекурсии).
// Реально начинает изолировать, когда роль приложения не SUPERUSER/BYPASSRLS (отдельный шаг).
export const prisma = base.$extends({
  query: {
    async $allOperations({ args, query, model, operation }) {
      const tenant = getTenantContext();
      if (!tenant || !model) return query(args);
      return base.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_tenant', ${tenant}, true)`;
        const delegate = (tx as Record<string, any>)[model.charAt(0).toLowerCase() + model.slice(1)];
        return delegate[operation](args);
      });
    },
  },
});

// Тип расширенного клиента — для функций, принимающих prisma параметром (сигнатура != PrismaClient).
export type Db = typeof prisma;

// RLS-durability чек: FORCE ROW LEVEL SECURITY — no-op, пока роль приложения SUPERUSER/BYPASSRLS
// (см. 006_rls.sql, 007_rls_read_only.sql). Свежий restore (перенос сервера) пересоздаёт bootstrap-роль
// СУПЕРЮЗЕРОМ → изоляция на слое БД молча отключается, ничего не падает. Этот чек делает потерю
// ГРОМКОЙ: вызывается на старте (server.ts) и отражается в /health. Ремедиация — ручной
// `ALTER ROLE <user> NOSUPERUSER NOBYPASSRLS;`. Возвращает статус, не бросает (app-фильтр tenantId цел).
export async function checkRlsRole(): Promise<{ user: string; superuser: boolean; bypassRls: boolean }> {
  const rows = await base.$queryRaw<Array<{ user: string; rolsuper: boolean; rolbypassrls: boolean }>>`
    SELECT current_user AS user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
  const r = rows[0];
  return { user: r?.user ?? 'unknown', superuser: !!r?.rolsuper, bypassRls: !!r?.rolbypassrls };
}
