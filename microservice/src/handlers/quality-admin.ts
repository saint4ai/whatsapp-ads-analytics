// Админка оценки качества переписок нейросетью (Anthropic). Только за admin-сессией (requireAuth).
//
//   POST /admin/tenants/:id/quality/backfill  { days: 1..90, dryRun?: boolean }
//        Догрузка оценок по прошлым перепискам проекта. dryRun: только messages.countTokens (бесплатно) по
//        выборке, ответ - число переписок, токены и оценка в долларах; пакет НЕ отправляется. Без dryRun: тот же
//        пакет, что и ночной (потолок 500 переписок за прогон; остальное - повторным запуском).
//   GET  /admin/tenants/:id/quality/status
//        Включена ли оценка, настроен ли ключ, последние пакеты с расходом, последняя сводка Sonnet.
//
// Оба шага отправляют (или считают) обезличенные тексты переписок в Anthropic, поэтому работают только у
// проекта с quality_analysis_enabled=true: флаг и есть согласие проекта. Ключа нет → 503.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { requireAuth } from './admin.ts';
import {
  PROMPT_VERSION, REPORT_MODEL, costUsd, estimateBackfill, qualityKeyConfigured, safeError, submitTenantBatch,
} from '../services/conversation-quality.ts';

const log = logger.child({ component: 'quality-admin' });

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
const Params = z.object({ id: z.string().min(1).max(100) });
const Backfill = z.object({ days: z.number().int().min(1).max(90), dryRun: z.boolean().optional() });

export async function registerQualityAdmin(app: FastifyInstance) {
  app.post('/admin/tenants/:id/quality/backfill', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    const b = Backfill.safeParse(req.body);
    if (!p.success || !b.success) {
      return reply.code(400).send({ error: 'bad request', message: 'нужен { days: 1..90, dryRun?: boolean }' });
    }
    if (!qualityKeyConfigured()) return reply.code(503).send({ error: 'ANTHROPIC_API_KEY не задан: оценка выключена' });
    const tenant = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, slug: true, qualityAnalysisEnabled: true } });
    if (!tenant) return reply.code(404).send({ error: 'not found' });
    if (!tenant.qualityAnalysisEnabled) {
      return reply.code(409).send({ error: 'оценка выключена у проекта (quality_analysis_enabled=false): тексты в Anthropic не отправляем' });
    }

    try {
      if (b.data.dryRun) {
        const estimate = await estimateBackfill(tenant.id, b.data.days);
        log.info({ slug: tenant.slug, days: b.data.days, conversations: estimate.conversations, usd: estimate.usd }, 'quality backfill dry run');
        return { dryRun: true, days: b.data.days, ...estimate };
      }
      const r = await submitTenantBatch(tenant.id, { kind: 'backfill', lookbackDays: b.data.days });
      if (r.skipped === 'pending_batch') {
        return reply.code(409).send({ error: 'у проекта уже есть пакет в работе: дождитесь результата (статус: GET .../quality/status)' });
      }
      log.info({ slug: tenant.slug, days: b.data.days, found: r.found, queued: r.queued, capped: r.capped, batchId: r.batchId }, 'quality backfill submitted');
      return { dryRun: false, days: b.data.days, found: r.found, queued: r.queued, capped: r.capped, batchId: r.batchId };
    } catch (e) {
      log.warn({ slug: tenant.slug, err: safeError(e) }, 'quality backfill failed');
      return reply.code(502).send({ error: 'Anthropic недоступен или отклонил запрос', message: safeError(e) });
    }
  });

  app.get('/admin/tenants/:id/quality/status', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad request' });
    const tenant = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, qualityAnalysisEnabled: true } });
    if (!tenant) return reply.code(404).send({ error: 'not found' });

    const [batches, scored, report, batchSum, reportSum] = await Promise.all([
      prisma.qualityBatch.findMany({ where: { tenantId: tenant.id }, orderBy: { submittedAt: 'desc' }, take: 5 }),
      prisma.qualityScore.count({ where: { tenantId: tenant.id, promptVersion: PROMPT_VERSION } }),
      prisma.tenantQualityReport.findFirst({ where: { tenantId: tenant.id }, orderBy: { day: 'desc' } }),
      prisma.qualityBatch.aggregate({ where: { tenantId: tenant.id }, _sum: { costUsd: true } }),
      prisma.tenantQualityReport.aggregate({ where: { tenantId: tenant.id }, _sum: { tokensIn: true, tokensOut: true } }),
    ]);
    const batchesUsd = Number(batchSum._sum.costUsd?.toString() ?? 0);
    const reportsUsd = costUsd(REPORT_MODEL, reportSum._sum.tokensIn ?? 0, reportSum._sum.tokensOut ?? 0, false);
    return {
      enabled: tenant.qualityAnalysisEnabled,
      keyConfigured: qualityKeyConfigured(),
      promptVersion: PROMPT_VERSION,
      scoredConversations: scored,
      /** Расход за всё время: пакеты Haiku (со скидкой Batch) и сводки Sonnet. */
      spentUsd: { batches: round4(batchesUsd), reports: round4(reportsUsd), total: round4(batchesUsd + reportsUsd) },
      pendingBatch: batches.some((x) => x.status === 'processing'),
      batches: batches.map((x) => ({
        batchId: x.batchId, kind: x.kind, status: x.status, requested: x.requested, scored: x.scored, failed: x.failed,
        tokensIn: x.tokensIn, tokensOut: x.tokensOut, usd: Number(x.costUsd.toString()),
        submittedAt: x.submittedAt.toISOString(), finishedAt: x.finishedAt?.toISOString() ?? null, error: x.error,
      })),
      lastReport: report
        ? {
            day: report.day.toISOString().slice(0, 10), model: report.model, tokensIn: report.tokensIn, tokensOut: report.tokensOut,
            usd: round4(costUsd(REPORT_MODEL, report.tokensIn, report.tokensOut, false)),
            createdAt: report.createdAt.toISOString(),
          }
        : null,
    };
  });
}
