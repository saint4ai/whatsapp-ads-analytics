// Админка «Расход ИИ» (только admin-сессия): единый учёт ai_usage (services/ai-usage.ts).
//   GET /admin/ai-usage              — платформа: сегодня / 7 дней / месяц / прошлый месяц, прогноз, проекты × функции,
//                                      модели, 30 дней по дням, расшифровки (свой сервер, $0)
//   GET /admin/tenants/:id/ai-usage  — то же по одному проекту (вкладка ИИ-РОП в карточке проекта)

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { requireAuth } from './admin.ts';
import { AI_PRICES, BATCH_DISCOUNT, CACHE_READ_X, CACHE_WRITE_X, PLATFORM, loadUsageRows, summarizeUsage } from '../services/ai-usage.ts';

const Params = z.object({ id: z.string().min(1).max(100) });
const prices = () => Object.entries(AI_PRICES).map(([model, p]) => ({ model, inUsd: p.in, outUsd: p.out, cacheReadUsd: p.cacheRead ?? p.in * CACHE_READ_X, cacheWriteUsd: p.in * CACHE_WRITE_X }));

export async function registerAiUsageAdmin(app: FastifyInstance) {
  app.get('/admin/ai-usage', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const now = new Date();
    const report = summarizeUsage(await loadUsageRows(now), now);
    const ids = [...new Set(report.byTenantFeature.map((r) => r.tenantId))].filter((x) => x !== PLATFORM);
    const tenants = await prisma.tenant.findMany({ where: { id: { in: ids } }, select: { id: true, slug: true, name: true } });
    return { ...report, tenants: Object.fromEntries(tenants.map((t) => [t.id, { slug: t.slug, name: t.name }])), prices: prices(), batchDiscount: BATCH_DISCOUNT };
  });

  app.get('/admin/tenants/:id/ai-usage', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad request' });
    const now = new Date();
    return summarizeUsage(await loadUsageRows(now, p.data.id), now);
  });
}
