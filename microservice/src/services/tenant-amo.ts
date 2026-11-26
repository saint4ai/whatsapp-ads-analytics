// Per-tenant AmoCRM-клиент. В отличие от amocrm-client.ts (legacy single-tenant
// для Orbita admin UI), берёт credentials из Tenant и автоматически рефрешит токен
// через amo-oauth.ts.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { getAccessToken } from './amo-oauth.ts';
import { amoGate, amoRecord } from '../lib/amo-throttle.ts';
import { amoWritesEnabled } from '../integrations/status.ts';
import type { AmoPipeline } from './amocrm-client.ts';

const log = logger.child({ component: 'tenant-amo' });

/** Запись в amoCRM выключена у проекта (переключатель «Запись в amoCRM», ТЗ §10 п.1). */
export class AmoWritesDisabledError extends Error {
  constructor() {
    super('Запись в amoCRM выключена у проекта');
    this.name = 'AmoWritesDisabledError';
  }
}

const AMO_READ_METHODS = new Set(['GET', 'HEAD']);

export interface TenantAmoClient {
  tenantId: string;
  subdomain: string;
  fetch: <T = any>(path: string, init?: RequestInit) => Promise<T>;
  fetchPipelines: () => Promise<AmoPipeline[]>;
  testConnection: () => Promise<{ ok: true; account: { id: number; name: string } } | { ok: false; error: string }>;
}

/**
 * Создать клиент для конкретного tenant'а. Каждый вызов резолвит актуальный токен
 * (с auto-refresh). Не кешируем сам клиент — изменения OAuth-состояния в БД
 * должны сразу подхватываться.
 */
export async function getTenantAmoClient(tenantId: string): Promise<TenantAmoClient> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`tenant ${tenantId} не найден`);
  if (!tenant.amoSubdomain) {
    throw new Error(`tenant ${tenantId}: amoSubdomain не задан`);
  }
  const subdomain = tenant.amoSubdomain;
  const connected = !!tenant.amoAccessTokenEnc;

  async function authedFetch<T = any>(path: string, init?: RequestInit): Promise<T> {
    // Замок на ВСЕ записи через этот клиент (POST/PATCH/PUT/DELETE: поля, сделки, подписки на вебхуки,
    // и всё, что появится потом). Выключено → сетевого вызова нет. Чтение (GET) не затрагивается.
    // Флаг читаем перед каждой записью: выключили посреди прогона — следующая запись не уйдёт.
    if (!AMO_READ_METHODS.has(String(init?.method ?? 'GET').toUpperCase()) && !(await amoWritesEnabled(tenantId, connected))) {
      throw new AmoWritesDisabledError();
    }
    // Троттл + circuit-breaker: держим темп ниже лимита amo и НЕ долбим забаненный endpoint.
    // При открытой цепи (кулдаун после 403) amoGate сразу бросит — сетевого вызова не будет.
    await amoGate();
    const token = await getAccessToken(tenantId);
    const url = `https://${subdomain}${path.startsWith('/') ? path : '/' + path}`;
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init?.headers || {}),
      },
      signal: init?.signal ?? AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      amoRecord(res.status); // 403/429 → разомкнуть цепь на кулдаун (перестаём долбить)
      const body = await res.text().catch(() => '');
      log.warn({ tenantId, path, status: res.status, body: body.slice(0, 200) }, 'amo api error');
      throw new Error(`Amo HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    amoRecord('ok'); // успех → замкнуть цепь
    // amo на УСПЕХ часто отвечает 204 без тела (DELETE /webhooks, пустые списки). Слепой res.json()
    // бросал «Unexpected end of JSON input» → успешная операция засчитывалась как ошибка: в логах
    // «не удалось удалить подписку», хотя она удалена. Пустое тело → null, это валидный успех.
    if (res.status === 204) return null as T;
    const text = await res.text();
    if (!text) return null as T;
    return JSON.parse(text) as T;
  }

  return {
    tenantId,
    subdomain,
    fetch: authedFetch,

    async fetchPipelines() {
      const data = await authedFetch<any>('/api/v4/leads/pipelines');
      const pipelines: AmoPipeline[] = (data._embedded?.pipelines || []).map((p: any) => ({
        id: p.id,
        name: p.name,
        is_main: !!p.is_main,
        is_archive: !!p.is_archive,
        sort: p.sort || 0,
        statuses: (p._embedded?.statuses || []).map((s: any) => ({
          id: s.id,
          name: s.name,
          type: s.type || 0,
          sort: s.sort || 0,
          color: s.color || '',
        })),
      }));
      return pipelines;
    },

    async testConnection() {
      try {
        const acc = await authedFetch<any>('/api/v4/account');
        return { ok: true, account: { id: acc.id, name: acc.name } };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
  };
}

// Валюта аккаунта amoCRM (F6): одна на весь аккаунт, неизменна → кешируем (успешные ответы). Источник —
// GET /api/v4/account top-level `currency` (недокументировано в текущей v4-таблице, но возвращается как
// base-поле; подтверждено v2-доками + community-обёртками). Фолбэк 'KZT' если поле отсутствует/ошибка —
// НЕ кешируем фолбэк, чтобы позже дочитать реальное значение.
const acctCurrencyCache = new Map<string, string>();
export async function getAccountCurrency(tenantId: string): Promise<string> {
  const hit = acctCurrencyCache.get(tenantId);
  if (hit) return hit;
  try {
    const client = await getTenantAmoClient(tenantId);
    const acc = await client.fetch<any>('/api/v4/account');
    if (acc?.currency) {
      const cur = String(acc.currency).toUpperCase();
      acctCurrencyCache.set(tenantId, cur);
      return cur;
    }
  } catch (e) {
    log.warn({ tenantId, err: (e as Error).message }, 'amo account currency: фолбэк KZT');
  }
  return 'KZT';
}
