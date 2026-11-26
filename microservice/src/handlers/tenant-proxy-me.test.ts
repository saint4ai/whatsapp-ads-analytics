// GET /api/tenant/me — шапка нового дашборда берёт отсюда короткое название (shortName || name),
// а «Воронка рекламы» — источник данных (crmType: altegio → записи, amocrm/bitrix24 → сделки).
import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', () => ({ prisma: {} }));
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
  fbAdAccounts: [], siteDomain: null, crmType: 'altegio', shortName: null, ...over,
});

describe('GET /api/tenant/me', () => {
  it('отдаёт shortName и crmType', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValueOnce({ tenantId: 't1', tenant: tenant({ shortName: 'Улыбка' }) } as any);
    const res = await app.inject({ method: 'GET', url: '/api/tenant/me' });
    expect(res.statusCode).toBe(200);
    expect(res.json().tenant).toMatchObject({ shortName: 'Улыбка', crmType: 'altegio', analyticsSince: '2026-10-15', dataSince: '2026-10-15' });
  });

  it('без короткого названия shortName = null, фолбэк на name делает дашборд', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValueOnce({ tenantId: 't1', tenant: tenant({ crmType: 'bitrix24' }) } as any);
    const t = (await app.inject({ method: 'GET', url: '/api/tenant/me' })).json().tenant;
    expect(t.shortName).toBeNull();
    expect(t.name).toBe('Стоматологическая клиника Улыбка Алматы');
    expect(t.crmType).toBe('bitrix24');
  });

  it('paraplan: true только у тенанта с подключённым Параплан; сам шифротекст не уходит', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValueOnce({ tenantId: 't1', tenant: tenant({ crmType: 'amocrm', paraplanAccountsEnc: 'v1:enc' }) } as any);
    const withPp = (await app.inject({ method: 'GET', url: '/api/tenant/me' })).json().tenant;
    expect(withPp.paraplan).toBe(true);
    expect(JSON.stringify(withPp)).not.toContain('v1:enc');
    vi.mocked(requireTenantApiKey).mockResolvedValueOnce({ tenantId: 't1', tenant: tenant({ crmType: 'amocrm', paraplanAccountsEnc: null }) } as any);
    expect((await app.inject({ method: 'GET', url: '/api/tenant/me' })).json().tenant.paraplan).toBe(false);
  });
});
