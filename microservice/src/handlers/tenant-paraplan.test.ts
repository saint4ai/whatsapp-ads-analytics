// GET /api/tenant/paraplan/summary: авторизация, проверка периода, ответ по филиалам без логинов и паролей.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', () => ({ prisma: {} }));
vi.mock('../lib/tenant-context.ts', () => ({ requireTenantApiKey: vi.fn() }));
vi.mock('../services/paraplan-summary.ts', () => ({ paraplanSummary: vi.fn() }));

import { requireTenantApiKey } from '../lib/tenant-context.ts';
import { paraplanSummary } from '../services/paraplan-summary.ts';

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantParaplan } = await import('./tenant-paraplan.ts');
  app = Fastify();
  await registerTenantParaplan(app);
  await app.ready();
});
beforeEach(() => { vi.clearAllMocks(); });

const branch = {
  companyId: '00000000-0000-4000-8000-00000000c0a1', branch: 'Филиал 1',
  status: { ok: false, reason: 'captcha', lastSyncAt: null, throttledUntil: null, lastTick: null },
  leads: null, newStudents: null, subscriptionSales: null, subscriptionSalesSum: null,
  payments: null, paymentsSum: null, paymentsByCategory: null, fromAds: null,
};

describe('GET /api/tenant/paraplan/summary', () => {
  it('без авторизации сводку не считает (ответ 401 отправляет requireTenantApiKey)', async () => {
    vi.mocked(requireTenantApiKey).mockImplementationOnce(async (_req, reply) => { reply.code(401).send({ error: 'invalid api key' }); return null; });
    const res = await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=2026-10-01&to=2026-10-23' });
    expect(res.statusCode).toBe(401);
    expect(paraplanSummary).not.toHaveBeenCalled();
  });

  it('неверный период → 400', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValue({ tenantId: 't1', tenant: {} } as any);
    expect((await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=вчера&to=2026-10-23' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary' })).statusCode).toBe(400);
    expect(paraplanSummary).not.toHaveBeenCalled();
  });

  it('отдаёт филиалы тенанта; остановленный филиал приходит с null, не с нулями', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValue({ tenantId: 't1', tenant: {} } as any);
    vi.mocked(paraplanSummary).mockResolvedValueOnce([branch] as any);
    const res = await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=2026-10-01&to=2026-10-23' });
    expect(res.statusCode).toBe(200);
    expect(paraplanSummary).toHaveBeenCalledWith('t1', '2026-10-01', '2026-10-23');
    expect(res.json()).toEqual({ branches: [branch] });
  });

  it('перевёрнутый период (from позже to) → 400', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValue({ tenantId: 't1', tenant: {} } as any);
    const res = await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=2026-10-23&to=2026-10-01' });
    expect(res.statusCode).toBe(400);
    expect(paraplanSummary).not.toHaveBeenCalled();
  });

  it('период длиннее 400 дней → 400, ровно 400 дней проходит', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValue({ tenantId: 't1', tenant: {} } as any);
    vi.mocked(paraplanSummary).mockResolvedValue([] as any);
    const tooLong = await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=2025-01-01&to=2026-10-23' });
    expect(tooLong.statusCode).toBe(400);
    expect(paraplanSummary).not.toHaveBeenCalled();
    // 2025-09-19 ... 2026-10-23 = 400 дней включительно
    const ok = await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=2025-09-19&to=2026-10-23' });
    expect(ok.statusCode).toBe(200);
    const tooLongByOne = await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=2025-09-18&to=2026-10-23' });
    expect(tooLongByOne.statusCode).toBe(400);
  });

  it('несуществующая дата в периоде → 400', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValue({ tenantId: 't1', tenant: {} } as any);
    const res = await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=2026-13-45&to=2026-10-23' });
    expect(res.statusCode).toBe(400);
  });

  it('сбой сводки → 502 без деталей', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValue({ tenantId: 't1', tenant: {} } as any);
    vi.mocked(paraplanSummary).mockRejectedValueOnce(new Error('paraplanAccountsEnc: неверная форма'));
    const res = await app.inject({ method: 'GET', url: '/api/tenant/paraplan/summary?from=2026-10-01&to=2026-10-23' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'upstream error' });
  });
});
