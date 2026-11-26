// GET /api/tenant/fb/ad-preview — коды ответа для окна креатива: 200 с src, 404 «превью нет»,
// 502 «FB отказал», 400 на мусорный ad_id, без ключа — не пускаем.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', () => ({ prisma: {} }));
vi.mock('../lib/tenant-context.ts', () => ({
  requireTenantApiKey: vi.fn(async (_req: any, reply: any) => ({ tenantId: 't1', tenant: {} })),
}));
vi.mock('../services/tenant-fb.ts', () => ({
  fetchInsights: vi.fn(), classifyCampaigns: vi.fn(), fetchFbStatuses: vi.fn(), fetchFbAccountHealth: vi.fn(),
  fetchAdPreviewSrc: vi.fn(),
}));

import { requireTenantApiKey } from '../lib/tenant-context.ts';
import { fetchAdPreviewSrc } from '../services/tenant-fb.ts';

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantProxy } = await import('./tenant-proxy.ts');
  app = Fastify();
  await registerTenantProxy(app);
  await app.ready();
});
beforeEach(() => { vi.mocked(fetchAdPreviewSrc).mockReset(); });

const get = (q: string) => app.inject({ method: 'GET', url: '/api/tenant/fb/ad-preview' + q });

describe('GET /api/tenant/fb/ad-preview', () => {
  it('есть превью → 200 { src }, тенант берётся из ключа', async () => {
    vi.mocked(fetchAdPreviewSrc).mockResolvedValueOnce('https://business.facebook.com/ads/api/preview_iframe.php?d=1');
    const res = await get('?ad_id=120210000000000001');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ src: 'https://business.facebook.com/ads/api/preview_iframe.php?d=1' });
    expect(fetchAdPreviewSrc).toHaveBeenCalledWith('t1', '120210000000000001');
  });

  it('превью нет (или объявление чужого кабинета) → 404', async () => {
    vi.mocked(fetchAdPreviewSrc).mockResolvedValueOnce(null);
    expect((await get('?ad_id=1')).statusCode).toBe(404);
  });

  it('ошибка FB → 502, текст ошибки наружу не уходит', async () => {
    vi.mocked(fetchAdPreviewSrc).mockRejectedValueOnce(new Error('FB HTTP 400 token=SECRET'));
    const res = await get('?ad_id=1');
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain('SECRET');
  });

  it.each(['', '?ad_id=', '?ad_id=abc', '?ad_id=1/../me', '?ad_id=1%26access_token%3Dx', `?ad_id=${'1'.repeat(31)}`])(
    'мусорный ad_id (%s) → 400, в FB не ходим', async (q) => {
      expect((await get(q)).statusCode).toBe(400);
      expect(fetchAdPreviewSrc).not.toHaveBeenCalled();
    });

  it('без ключа тенанта requireTenantApiKey останавливает запрос', async () => {
    vi.mocked(requireTenantApiKey).mockImplementationOnce(async (_req: any, reply: any) => { reply.code(401).send({ error: 'unauthorized' }); return null as any; });
    const res = await get('?ad_id=1');
    expect(res.statusCode).toBe(401);
    expect(fetchAdPreviewSrc).not.toHaveBeenCalled();
  });
});
