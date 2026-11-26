// Переключатель «Запись в amoCRM» (ТЗ §10 п.1) реально останавливает запись.
// Все места записи в amo из микросервиса:
//   1) tenant-amo-reconcile: POST /leads/custom_fields (поля «WA: …») и PATCH /leads/:id (write-back);
//   2) amo-webhook: DELETE и POST /webhooks (подписка), его же зовёт сторож amo-webhook-monitor;
//   3) замок в самом клиенте (tenant-amo): любой POST/PATCH/PUT/DELETE при выключенном флаге не уходит в сеть.
// Выключено → за прогон reconcile НИ ОДНОГО не-GET запроса к amo, чтение продолжается.
// Включено (или строки нет у уже подключённого проекта) → поведение прежнее.

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

import { describe, it, expect, beforeEach, vi } from 'vitest';

let flagRow: { state: string } | null = null;
let flagReadFails = false;
const calls: Array<{ method: string; url: string }> = [];
const alertSpy = vi.fn(async () => undefined);

const tenantRow = { id: 't1', slug: 't1', name: 'Тест', amoSubdomain: 't1.amocrm.ru', amoAccessTokenEnc: 'enc', active: true };

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async ({ select }: any) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, (tenantRow as any)[k]])) : tenantRow),
      findMany: async () => [tenantRow],
    },
    integrationStatus: {
      findUnique: async ({ where }: any) => {
        if (flagReadFails) throw new Error('db down');
        return where.tenantId_integrationId.integrationId === 'amocrm_writes' ? flagRow : null;
      },
      upsert: async () => ({}),
    },
    amoPipelineConfig: { findMany: async () => [{ pipelineId: 1, qualifiedStatusIds: [10], wonStatusId: 142, lossStatusId: 143 }] },
    conversation: {
      findMany: async ({ where }: any) => {
        if (where.amoLeadId === null) return [];                                   // свип CTWA-склейки
        return [{ contactPhone: '+77001112233' }];                                 // телефоны для reconcile
      },
    },
    $queryRaw: async () => [{ sourceAdId: 'ad1', amoLeadId: '555', sourceApp: null }], // write-back
    dailyMetric: { findMany: async () => [] },
    webhookConfig: { findFirst: async () => ({ token: 'wh-token' }) },
  },
}));
vi.mock('../services/amo-oauth.ts', () => ({ getAccessToken: async () => 'tok' }));
vi.mock('../lib/amo-throttle.ts', () => ({ amoGate: async () => undefined, amoRecord: () => undefined }));
vi.mock('../services/crm-leads.ts', () => ({ syncCrmLeads: async () => ({}) }));
vi.mock('../lib/heartbeat.ts', () => ({ beat: () => undefined, beatFail: () => undefined }));
vi.mock('../services/telegram.ts', () => ({ isTelegramConfigured: () => true }));
vi.mock('../services/tenant-telegram.ts', () => ({ alertTenantOrOps: (...a: unknown[]) => alertSpy(...(a as [])) }));

const WA_NAMES = ['WA: Источник', 'WA: Кампания', 'WA: Группа', 'WA: Объявление', 'WA: Ad ID'];

beforeEach(() => {
  flagRow = null;
  flagReadFails = false;
  calls.length = 0;
  alertSpy.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (url: any, init: any = {}) => {
    const u = String(url);
    const method = String(init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url: u });
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    if (u.includes('127.0.0.1')) return ok({ matched: 1 }); // наш собственный endpoint (база), не amo
    if (u.includes('/contacts?')) return ok({ _embedded: { contacts: [{ _embedded: { leads: [{ id: 555 }] } }] } });
    if (u.includes('/leads/custom_fields')) {
      return method === 'POST'
        ? ok({ _embedded: { custom_fields: WA_NAMES.map((name, i) => ({ id: i + 1, name })) } })
        : ok({ _embedded: { custom_fields: [] } });
    }
    if (u.includes('/leads/555')) return ok({ id: 555, pipeline_id: 1, status_id: 10, price: 1000, custom_fields_values: [] });
    if (u.includes('/webhooks')) return ok({ _embedded: { webhooks: [] } });
    return ok({});
  }));
});

const amoCalls = () => calls.filter((c) => c.url.includes('amocrm.ru'));
const amoWrites = () => amoCalls().filter((c) => c.method !== 'GET');

describe('reconcile: флаг «Запись в amoCRM» выключен', () => {
  it('за прогон ни одного не-GET запроса к amo; чтение и синк в нашу базу идут', async () => {
    flagRow = { state: 'off' };
    const { runAllTenantsReconcile } = await import('./tenant-amo-reconcile.ts');
    await runAllTenantsReconcile();
    expect(amoCalls().length).toBeGreaterThan(0);                 // читаем сделки по телефону
    expect(amoWrites()).toEqual([]);                              // ни POST полей, ни PATCH сделки
    expect(calls.some((c) => c.url.includes('127.0.0.1'))).toBe(true); // события ушли в нашу базу
  });

  it('runWaWriteback напрямую: пусто и без единого запроса к amo', async () => {
    flagRow = { state: 'off' };
    const { runWaWriteback } = await import('./tenant-amo-reconcile.ts');
    expect(await runWaWriteback('t1')).toEqual({ written: 0, skipped: 0 });
    expect(amoCalls()).toEqual([]);
  });

  it('подписка на вебхуки: ни списка, ни POST, ни DELETE', async () => {
    flagRow = { state: 'off' };
    const { ensureAmoWebhook } = await import('../services/amo-webhook.ts');
    expect(await ensureAmoWebhook('t1')).toEqual({ ok: true, action: 'writes_disabled' });
    expect(amoCalls()).toEqual([]);
  });

  it('замок в клиенте: POST, PATCH, PUT, DELETE не уходят в сеть, GET работает', async () => {
    flagRow = { state: 'off' };
    const { getTenantAmoClient, AmoWritesDisabledError } = await import('../services/tenant-amo.ts');
    const client = await getTenantAmoClient('t1');
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      await expect(client.fetch('/api/v4/leads/555', { method, body: '{}' })).rejects.toBeInstanceOf(AmoWritesDisabledError);
    }
    expect(amoCalls()).toEqual([]);
    await client.fetch('/api/v4/leads/555');
    expect(amoCalls().map((c) => c.method)).toEqual(['GET']);
  });

  it('сторож подписки: молча пропускает, не «восстанавливает» и не шлёт алёрт', async () => {
    flagRow = { state: 'off' };
    const { runAmoWebhookCheck } = await import('./amo-webhook-monitor.ts');
    expect(await runAmoWebhookCheck()).toEqual({ checked: 1, fixed: 0 });
    expect(alertSpy).not.toHaveBeenCalled();
    expect(amoCalls()).toEqual([]);
  });

  it('база с флагом недоступна → считаем «выключено»: запись не уходит', async () => {
    flagReadFails = true;
    const { getTenantAmoClient, AmoWritesDisabledError } = await import('../services/tenant-amo.ts');
    const client = await getTenantAmoClient('t1');
    await expect(client.fetch('/api/v4/leads/555', { method: 'PATCH', body: '{}' })).rejects.toBeInstanceOf(AmoWritesDisabledError);
    expect(amoCalls()).toEqual([]);
  });
});

describe('reconcile: запись включена — поведение прежнее', () => {
  for (const [name, row] of [['строки нет (проект подключён до переключателя)', null], ['строка ok', { state: 'ok' }]] as const) {
    it(`${name}: поля WA создаются, сделка дописывается`, async () => {
      flagRow = row;
      const { runAllTenantsReconcile } = await import('./tenant-amo-reconcile.ts');
      await runAllTenantsReconcile();
      const w = amoWrites().map((c) => `${c.method} ${new URL(c.url).pathname}`);
      expect(w).toContain('POST /api/v4/leads/custom_fields');
      expect(w).toContain('PATCH /api/v4/leads/555');
    });
  }

  it('подписка на вебхуки создаётся (POST /webhooks)', async () => {
    flagRow = { state: 'ok' };
    const { ensureAmoWebhook } = await import('../services/amo-webhook.ts');
    expect((await ensureAmoWebhook('t1')).action).toBe('created');
    expect(amoWrites().map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(['POST /api/v4/webhooks']);
  });

  it('сторож подписки: восстановил подписку и алёртит', async () => {
    flagRow = { state: 'ok' };
    const { runAmoWebhookCheck } = await import('./amo-webhook-monitor.ts');
    expect(await runAmoWebhookCheck()).toEqual({ checked: 1, fixed: 1 });
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });
});
