// GET /api/tenant/ai-recommendations: авторизация, проверка периода, пока пустой список групп (блок на дашборде скрыт).
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', () => ({ prisma: {} }));
vi.mock('../lib/tenant-context.ts', () => ({ requireTenantApiKey: vi.fn() }));

import { requireTenantApiKey } from '../lib/tenant-context.ts';

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantAiRecommendations } = await import('./tenant-ai-recommendations.ts');
  app = Fastify();
  await registerTenantAiRecommendations(app);
  await app.ready();
});
beforeEach(() => { vi.clearAllMocks(); });

describe('GET /api/tenant/ai-recommendations', () => {
  it('без авторизации — ответ requireTenantApiKey (401)', async () => {
    vi.mocked(requireTenantApiKey).mockImplementationOnce(async (_req, reply) => { reply.code(401).send({ error: 'invalid api key' }); return null; });
    const res = await app.inject({ method: 'GET', url: '/api/tenant/ai-recommendations?from=2026-10-01&to=2026-10-31' });
    expect(res.statusCode).toBe(401);
  });

  it('неверный, перевёрнутый или слишком длинный период → 400', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValue({ tenantId: 't1', tenant: {} } as any);
    for (const q of ['', '?from=вчера&to=2026-10-31', '?from=2026-10-31&to=2026-10-01', '?from=2025-01-01&to=2026-10-31']) {
      expect((await app.inject({ method: 'GET', url: '/api/tenant/ai-recommendations' + q })).statusCode, q).toBe(400);
    }
  });

  it('пока без генерации: период и пустой список групп — дашборд блок не показывает', async () => {
    vi.mocked(requireTenantApiKey).mockResolvedValue({ tenantId: 't1', tenant: {} } as any);
    const res = await app.inject({ method: 'GET', url: '/api/tenant/ai-recommendations?from=2026-10-01&to=2026-10-31' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ period: { from: '2026-10-01', to: '2026-10-31' }, generatedAt: null, groups: [] });
  });
});
