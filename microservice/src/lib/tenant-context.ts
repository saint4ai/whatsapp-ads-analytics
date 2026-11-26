// Резолверы Tenant'а из разных идентификаторов: API key, slug, instanceName,
// AmoCRM subdomain. Все с in-memory LRU-кешем (TTL 60s) — чтобы не дёргать БД
// на каждый webhook. Использование: см. requireTenantApiKey() в этом файле.
//
// Параллельная интеграция: новый код использует эти helpers, существующий
// Orbita-код продолжает работать через config.APPS_SCRIPT_API_KEY → fallback
// на DEFAULT_TENANT_ID. Orbita ничего не замечает.

import type { Tenant } from '@prisma/client';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { createHmac } from 'node:crypto';
import { prisma } from './prisma.ts';
import { config } from './config.ts';
import { logger } from './logger.ts';
import { hmacKey } from './crypto.ts';
import { setTenantContext } from './tenant-store.ts';

const log = logger.child({ component: 'tenant-context' });

export type TenantContext = {
  tenantId: string;
  tenant: Tenant;
};

const TTL_MS = 60_000;
const MAX_ENTRIES = 1000;

type CacheEntry = { value: TenantContext | null; expiresAt: number };
const cache = new Map<string, CacheEntry>();

function getCached(key: string): TenantContext | null | undefined {
  const e = cache.get(key);
  if (!e) return undefined;
  if (e.expiresAt < Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return e.value;
}

function setCached(key: string, value: TenantContext | null): void {
  if (cache.size >= MAX_ENTRIES) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(key, { value, expiresAt: Date.now() + TTL_MS });
}

function asContext(tenant: Tenant | null): TenantContext | null {
  if (!tenant) return null;
  if (!tenant.active || tenant.deletedAt) return null;
  return { tenantId: tenant.id, tenant };
}

export async function resolveTenantByApiKey(apiKey: string): Promise<TenantContext | null> {
  const k = `apiKey:${apiKey}`;
  const c = getCached(k);
  if (c !== undefined) return c;
  // Резолв ТОЛЬКО по HMAC-индексу: плейнтекста ключа в БД больше нет (миграция 012 дропнула api_key).
  // Дамп/компрометация БД не отдаёт рабочие ключи. Бэкфилл отработал (left=0) до дропа колонки.
  const t = await prisma.tenant.findUnique({ where: { apiKeyHmac: hmacKey(apiKey) } });
  const ctx = asContext(t);
  setCached(k, ctx);
  return ctx;
}


export async function resolveTenantById(id: string): Promise<TenantContext | null> {
  const k = `id:${id}`;
  const c = getCached(k);
  if (c !== undefined) return c;
  const t = await prisma.tenant.findUnique({ where: { id } });
  const ctx = asContext(t);
  setCached(k, ctx);
  return ctx;
}

// Резолв тенанта по токену ВХОДЯЩЕГО вебхука (/api/hooks/in/:token). НЕ кешируем —
// токен может быть деактивирован/удалён, а stale-кеш = дыра. Возвращает и сам webhook-конфиг.
export async function resolveTenantByWebhookToken(
  token: string,
): Promise<{ ctx: TenantContext; webhook: import('@prisma/client').WebhookConfig } | null> {
  const wh = await prisma.webhookConfig.findUnique({ where: { token }, include: { tenant: true } });
  if (!wh || !wh.active || wh.direction !== 'in') return null;
  const ctx = asContext(wh.tenant);
  if (!ctx) return null;
  const { tenant, ...webhook } = wh;
  return { ctx, webhook: webhook as import('@prisma/client').WebhookConfig };
}

export function invalidateTenantCache(matcher?: (key: string) => boolean): void {
  if (!matcher) {
    cache.clear();
    return;
  }
  for (const k of cache.keys()) {
    if (matcher(k)) cache.delete(k);
  }
}

// ============== Fastify-helpers (без fastify-plugin) ==============
//
// Использование в handler'ах:
//   const tenant = await requireTenantApiKey(req, reply);
//   if (!tenant) return; // 401 уже отправлен
//   // tenant.tenantId доступен
//
// Backwards-compat: если X-API-Key совпадает с config.APPS_SCRIPT_API_KEY
// (legacy Orbita Apps Script), резолвим на DEFAULT_TENANT_ID. Это позволяет
// Orbita Apps Script работать без изменений во время cutover.

declare module 'fastify' {
  interface FastifyRequest {
    tenant?: TenantContext;
  }
}

// Cookie подписанной сессии серверного дашборда (/d/:slug). Значение = «tenantId:tag», где tag —
// HMAC от ТЕКУЩЕГО состояния код-пароля: задан → от хеша, не задан → открытый тег codeTagOf('')
// (см. dashSessionValue). Подпись всего значения — SESSION_SECRET через @fastify/cookie. Позволяет
// браузеру звать /api/tenant/* БЕЗ apiKey. Привязка к состоянию кода: смена код-пароля в админке
// мгновенно инвалидирует все выданные сессии тенанта, а задание кода закрывает открытые сессии
// (раньше сессия жила 30 дней независимо от смены кода — отозвать её было нечем).
export const DASH_COOKIE = 'dash_session';

/** Тег сессии: короткий HMAC от текущего состояния код-пароля (SESSION_SECRET как ключ).
 *  Пустой хеш = открытый проект (кода нет) — тоже стабильный тег, свой для этого состояния. */
export function codeTagOf(codeHash: string): string {
  return createHmac('sha256', config.SESSION_SECRET).update('dash-code:' + codeHash).digest('hex').slice(0, 16);
}

/** Значение dash_session для выданной сессии: tenantId + тег текущего состояния код-пароля
 *  (пустой хеш — для открытого проекта). */
export function dashSessionValue(tenantId: string, dashboardAccessCodeHash: string): string {
  return `${tenantId}:${codeTagOf(dashboardAccessCodeHash)}`;
}

async function resolveTenantByDashCookie(req: FastifyRequest): Promise<TenantContext | null> {
  const raw = req.cookies?.[DASH_COOKIE];
  if (!raw) return null;
  const r = req.unsignCookie?.(raw);
  if (!r?.valid || !r.value) return null;
  const sep = r.value.indexOf(':');
  if (sep <= 0) return null; // прежний формат «просто tenantId» больше не пускаем (см. отчёт: clean break)
  const ctx = await resolveTenantById(r.value.slice(0, sep));
  if (!ctx) return null;
  // Сессия валидна, только пока тег совпадает с ТЕКУЩИМ состоянием код-пароля тенанта:
  // код задан → тег от хеша (смена кода гасит сессии), кода нет → открытый тег.
  // Задание кода сразу гасит все сессии, выданные открытому проекту.
  const codeHash = ctx.tenant.dashboardAccessCodeHash ?? '';
  if (codeTagOf(codeHash) !== r.value.slice(sep + 1)) return null;
  return ctx;
}

export async function requireTenantApiKey(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<TenantContext | null> {
  const apiKey = req.headers['x-api-key'];

  // Ветка 1 — X-API-Key (Apps Script серверно, внешние интеграции).
  if (typeof apiKey === 'string' && apiKey) {
    let ctx = await resolveTenantByApiKey(apiKey);
    // Legacy fallback: APPS_SCRIPT_API_KEY → DEFAULT_TENANT_ID (пока Orbita Apps Script не переведён).
    if (!ctx && apiKey === config.APPS_SCRIPT_API_KEY) {
      ctx = await resolveTenantById(config.DEFAULT_TENANT_ID);
      if (ctx) log.debug({ tenantId: ctx.tenantId }, 'tenant resolved via legacy APPS_SCRIPT_API_KEY fallback');
    }
    if (!ctx) {
      reply.code(401).send({ error: 'invalid api key' });
      return null;
    }
    setTenantContext(ctx.tenantId); // RLS: замкнуть запросы этого запроса на tenant на уровне БД
    req.tenant = ctx;
    return ctx;
  }

  // Ветка 2 — cookie-сессия серверного дашборда (браузер; apiKey не уходит в клиент).
  const cookieCtx = await resolveTenantByDashCookie(req);
  if (cookieCtx) {
    setTenantContext(cookieCtx.tenantId); // RLS-контекст (см. tenant-store.ts)
    req.tenant = cookieCtx;
    return cookieCtx;
  }

  reply.code(401).send({ error: 'missing auth (X-API-Key or dashboard session)' });
  return null;
}
