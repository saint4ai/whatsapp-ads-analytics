// GET /api/tenant/quiz-funnel: у тенанта с Парапланом квалы/продажи на переписках ставит Параплан
// (решение владельца 23.10 «Параплан главнее») — Bitrix-воронку не считаем, иначе удвоение.
// Без Параплана bitrix24 работает как раньше.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', () => ({ prisma: {} }));
vi.mock('../services/analytics-since.ts', () => ({ analyticsSinceOf: vi.fn(async () => '2026-10-15'), dataSinceOf: vi.fn(async () => '2026-10-15') }));
vi.mock('../lib/tenant-context.ts', () => ({ requireTenantApiKey: vi.fn() }));
vi.mock('../services/tenant-fb.ts', () => ({
  fetchInsights: vi.fn(), classifyCampaigns: vi.fn(), fetchFbStatuses: vi.fn(), fetchFbAccountHealth: vi.fn(),
  fetchAdPreviewSrc: vi.fn(),
}));
vi.mock('../services/bitrix-funnel.ts', () => ({ runBitrixSiteFunnel: vi.fn(async () => ({ QUIZ: 5 })) }));

import { requireTenantApiKey } from '../lib/tenant-context.ts';
import { runBitrixSiteFunnel } from '../services/bitrix-funnel.ts';

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantProxy } = await import('./tenant-proxy.ts');
  app = Fastify();
  await registerTenantProxy(app);
  await app.ready();
});

const tenant = (over: Record<string, unknown> = {}) => ({
  slug: 'luma', name: 'Клиника', amoSubdomain: null, fbAdAccounts: [], siteDomain: null,
  crmType: 'bitrix24', shortName: null, paraplanAccountsEnc: null, ...over,
});

const URL = '/api/tenant/quiz-funnel?from=2026-10-01&to=2026-10-07';

describe('GET /api/tenant/quiz-funnel — Параплан главнее', () => {
  it('bitrix24 + Параплан → пустой ответ, Bitrix-воронка не считается', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValueOnce({ tenantId: 't1', tenant: tenant({ paraplanAccountsEnc: 'v1:enc' }) } as any);
    const res = await app.inject({ method: 'GET', url: URL });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: {}, cached: false });
    expect(runBitrixSiteFunnel).not.toHaveBeenCalled();
  });

  it('bitrix24 без Параплана → Bitrix-воронка считается как раньше', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValueOnce({ tenantId: 't1', tenant: tenant() } as any);
    const res = await app.inject({ method: 'GET', url: URL });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { QUIZ: 5 }, cached: false });
    expect(runBitrixSiteFunnel).toHaveBeenCalledWith('t1', '2026-10-01', '2026-10-07');
  });
});
