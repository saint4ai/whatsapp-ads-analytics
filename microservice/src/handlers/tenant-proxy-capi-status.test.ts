// GET /api/tenant/capi/status — блок «Пиксель Meta» на «Обзоре» (ТЗ §5.7). Только чтение:
// connected/pixel из конфига тенанта, sent — из capi_sent_events по окну Алматы.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Мок с настоящей фильтрацией по where: сценарии «событие вне периода» и «23:30 UTC — уже
// следующий день по Алматы» проверяются на реальном сравнении дат, а не на вере в аргументы.
const events: Array<{ tenantId: string; eventName: string; sentAt: Date }> = [];
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    capiSentEvent: {
      groupBy: vi.fn(async ({ where }: any) => {
        const inWin = events.filter((e) =>
          e.tenantId === where.tenantId &&
          e.sentAt.getTime() >= where.sentAt.gte.getTime() &&
          e.sentAt.getTime() <= where.sentAt.lte.getTime(),
        );
        const byName = new Map<string, number>();
        for (const e of inWin) byName.set(e.eventName, (byName.get(e.eventName) ?? 0) + 1);
        return Array.from(byName, ([eventName, n]) => ({ eventName, _count: { _all: n } }));
      }),
      findFirst: vi.fn(async ({ where }: any) => {
        const own = events
          .filter((e) => e.tenantId === where.tenantId)
          .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime());
        return own[0] ? { sentAt: own[0].sentAt } : null;
      }),
    },
  },
}));
vi.mock('../services/analytics-since.ts', () => ({ analyticsSinceOf: vi.fn(async () => '2026-10-15'), dataSinceOf: vi.fn(async () => '2026-10-15') }));
vi.mock('../lib/tenant-context.ts', () => ({ requireTenantApiKey: vi.fn() }));
vi.mock('../services/tenant-fb.ts', () => ({
  fetchInsights: vi.fn(), classifyCampaigns: vi.fn(), fetchFbStatuses: vi.fn(), fetchFbAccountHealth: vi.fn(),
  fetchAdPreviewSrc: vi.fn(),
}));

import { requireTenantApiKey } from '../lib/tenant-context.ts';

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantProxy } = await import('./tenant-proxy.ts');
  app = Fastify();
  await registerTenantProxy(app);
  await app.ready();
});

const tenant = (over: Record<string, unknown>) => ({
  slug: 'luma', name: 'Стоматологическая клиника Улыбка Алматы', amoSubdomain: null,
  fbAdAccounts: [], siteDomain: null, crmType: 'altegio', shortName: null,
  capiEnabled: false, capiPixelId: null, ...over,
});

const authTenant = (over: Record<string, unknown>) =>
  vi.mocked(requireTenantApiKey).mockResolvedValueOnce({ tenantId: 't1', tenant: tenant(over) } as any);

// Период 2026-10-01..2026-10-07 по Алматы = 2026-09-30T19:00Z .. 2026-10-07T18:29:59.999Z
const URL = '/api/tenant/capi/status?from=2026-10-01&to=2026-10-07';

describe('GET /api/tenant/capi/status', () => {
  it('не подключён → connected:false, pixel:null', async () => {
    authTenant({ capiEnabled: false, capiPixelId: null });
    const res = await app.inject({ method: 'GET', url: URL });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ connected: false, pixel: null });
  });

  it('подключён → pixel маскирован, полный id пикселя в ответе не встречается', async () => {
    events.length = 0;
    authTenant({ capiEnabled: true, capiPixelId: '1122334455667788' });
    const res = await app.inject({ method: 'GET', url: URL });
    const body = res.body;
    expect(res.json().pixel).toBe('…7788');
    expect(body).not.toContain('1122334455667788');
  });

  it('события вне периода не считаются; lastSentAt — без фильтра по периоду', async () => {
    events.length = 0;
    events.push(
      { tenantId: 't1', eventName: 'Lead', sentAt: new Date('2026-10-02T10:00:00Z') }, // в периоде
      { tenantId: 't1', eventName: 'Purchase', sentAt: new Date('2026-10-02T12:00:00Z') }, // в периоде
      { tenantId: 't1', eventName: 'Lead', sentAt: new Date('2026-10-20T10:00:00Z') }, // после периода
      { tenantId: 'other', eventName: 'Lead', sentAt: new Date('2026-10-03T10:00:00Z') }, // чужой тенант
    );
    authTenant({ capiEnabled: true, capiPixelId: '1122334455667788' });
    const json = (await app.inject({ method: 'GET', url: URL })).json();
    expect(json.sent).toEqual({ total: 2, byEvent: { Lead: 1, Purchase: 1 } });
    expect(json.lastSentAt).toBe('2026-10-20T10:00:00.000Z'); // позже периода, но последнее по тенанту
  });

  it('событие в 23:30 UTC последнего дня не считается: по Алматы это уже следующий день', async () => {
    events.length = 0;
    events.push(
      { tenantId: 't1', eventName: 'Lead', sentAt: new Date('2026-10-07T23:30:00Z') }, // 04:30 Алматы 10-08
      { tenantId: 't1', eventName: 'Lead', sentAt: new Date('2026-10-07T18:29:59.999Z') }, // 23:29:59 Алматы 10-07 — край окна
    );
    authTenant({ capiEnabled: true, capiPixelId: '1122334455667788' });
    const json = (await app.inject({ method: 'GET', url: URL })).json();
    expect(json.sent).toEqual({ total: 1, byEvent: { Lead: 1 } });
  });

  it('Altegio: события этапов подписаны названием статуса, а не транслитом (23.10)', async () => {
    events.length = 0;
    authTenant({ capiEnabled: true, capiPixelId: '1122334455667788', capiEventMap: {
      '0': 'StageUpdate_zapisi_vizity_altegio_zapisalsya_ozhidanie_vizita',
      '-1': 'StageUpdate_zapisi_vizity_altegio_ne_prishel_otmenena',
    } });
    const res = await app.inject({ method: 'GET', url: URL });
    expect(res.json().labels).toEqual({
      StageUpdate_zapisi_vizity_altegio_zapisalsya_ozhidanie_vizita: 'Записался — ожидание визита',
      StageUpdate_zapisi_vizity_altegio_ne_prishel_otmenena: 'Не пришёл / отменена',
    });
  });

  it('CRM: подписей нет — экран показывает транслит, живых запросов в CRM нет', async () => {
    authTenant({ crmType: 'bitrix24', capiEnabled: true, capiPixelId: '1122334455667788', capiEventMap: { 'C3:WON': 'StageUpdate_c3_oplacheno' } });
    const res = await app.inject({ method: 'GET', url: URL });
    expect(res.json().labels).toEqual({});
  });

  it('кривые даты → 400', async () => {
    authTenant({});
    expect((await app.inject({ method: 'GET', url: '/api/tenant/capi/status?from=oops&to=2026-10-07' })).statusCode).toBe(400);
    authTenant({});
    expect((await app.inject({ method: 'GET', url: '/api/tenant/capi/status?from=2026-10-01' })).statusCode).toBe(400);
  });
});
