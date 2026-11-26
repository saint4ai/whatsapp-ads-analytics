// Tenant-эндпоинт Параплана для дашборда. Авторизация как у остальных /api/tenant/*:
// X-API-Key или cookie-сессия серверного дашборда (requireTenantApiKey).
//
//   GET /api/tenant/paraplan/summary?from&to  - сводка по филиалам Параплана за период (YYYY-MM-DD, Almaty)
//
// Ответ { branches: [...] } по филиалу тенанта (аккаунту). Нет подключённого Параплана: пустой список.
// Логинов и паролей в ответе нет никогда.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { logger } from '../lib/logger.ts';
import { requireTenantApiKey } from '../lib/tenant-context.ts';
import { paraplanSummary } from '../services/paraplan-summary.ts';

const log = logger.child({ component: 'tenant-paraplan' });

const MAX_PERIOD_DAYS = 400;

const rateOpts = {
  config: {
    rateLimit: {
      max: 100,
      timeWindow: '1 minute',
      keyGenerator: (req: any) => {
        const k = req.headers['x-api-key'];
        return typeof k === 'string' && k ? `key:${k}` : `ip:${req.ip}`;
      },
    },
  },
};

export async function registerTenantParaplan(app: FastifyInstance) {
  app.get('/api/tenant/paraplan/summary', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    // Перевёрнутый или слишком длинный период: сводка строит список дней, огромный период это нагрузка на БД.
    const spanDays = (Date.parse(`${r.data.to}T00:00:00Z`) - Date.parse(`${r.data.from}T00:00:00Z`)) / 86_400_000;
    if (!(spanDays >= 0) || spanDays + 1 > MAX_PERIOD_DAYS) {
      return reply.code(400).send({ error: `bad period: from <= to, не больше ${MAX_PERIOD_DAYS} дней` });
    }
    try {
      return { branches: await paraplanSummary(ctx.tenantId, r.data.from, r.data.to) };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'paraplan summary failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });
}
