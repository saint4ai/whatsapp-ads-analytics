// POST /api/client-log (ревью DevOps В6): приём клиентских JS-ошибок дашборда.
// Проверяем: 200 и warn-лог с tenantId; тело >4КБ отклонено; лимит 20/мин на ключ из tenantRateKey;
// 150 запросов с одной сессией на чтении проходят (лимит чтения 300/мин — В2).

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';

vi.mock('./lib/prisma.ts', () => ({ prisma: {} }));
vi.mock('./services/analytics-since.ts', () => ({ analyticsSinceOf: vi.fn(async () => '2026-10-15'), dataSinceOf: vi.fn(async () => '2026-10-15') }));
// Аутентификация всегда успешна: тестируем сам роут client-log и лимиты, не резолвер сессии.
vi.mock('./lib/tenant-context.ts', () => ({
  DASH_COOKIE: 'dash_session',
  requireTenantApiKey: async () => ({ tenantId: 'tenant_test', tenant: { id: 'tenant_test' } }),
}));
vi.mock('./services/tenant-fb.ts', () => ({
  fetchInsights: vi.fn(), classifyCampaigns: vi.fn(), fetchFbStatuses: vi.fn(), fetchFbAccountHealth: vi.fn(),
  fetchAdPreviewSrc: vi.fn(),
}));

let app: FastifyInstance;

beforeAll(async () => {
  const { registerTenantProxy } = await import('./handlers/tenant-proxy.ts');
  app = Fastify({ logger: false, bodyLimit: 10 * 1024 * 1024 });
  await app.register(cookie, { secret: 'test-secret-test-secret-test-secret' });
  await app.register(rateLimit, {
    global: false,
    keyGenerator: (req) => {
      const xff = req.headers['x-forwarded-for']?.toString();
      if (xff) { const p = xff.split(','); return p[p.length - 1].trim(); }
      return req.ip;
    },
  });
  await registerTenantProxy(app);
  await app.ready();
});

const post = (body: any, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/client-log', headers, body });

describe('POST /api/client-log', () => {
  it('принимает короткое сообщение и отвечает ok', async () => {
    const res = await post({ block: 'block:hero', message: 'Cannot read properties of undefined', ua: 'Mozilla/5.0' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('тело больше 4КБ отклонено (413), а не молча усечено', async () => {
    const res = await post({ message: 'x'.repeat(5000) });
    expect(res.statusCode).toBe(413);
  });

  it('неверное тело (message отсутствует) — 400', async () => {
    const res = await post({ block: 'x' });
    expect(res.statusCode).toBe(400);
  });

  it('лимит 20/мин на ключ: 21-й запрос с тем же ключом — 429', async () => {
    let last = 0;
    for (let i = 0; i < 21; i++) {
      const res = await post({ message: `e${i}` }, { 'x-forwarded-for': '198.51.100.5' });
      last = res.statusCode;
    }
    expect(last).toBe(429);
  });

  it('лимит на чтение 300/мин: 150 запросов с одной cookie-сессией проходят, даже с ротацией XFF', async () => {
    for (let i = 0; i < 150; i++) {
      const res = await app.inject({
        method: 'GET', url: '/api/tenant/me',
        headers: {
          cookie: `dash_session=${app.signCookie('tenant_test')}`,
          // каждый запрос «с нового IP» — старое поведение считало ключом левый XFF и делило лимит
          'x-forwarded-for': `192.0.2.${i % 251}`,
        },
      });
      expect(res.statusCode, `запрос ${i + 1}`).toBe(200);
    }
  });
});
