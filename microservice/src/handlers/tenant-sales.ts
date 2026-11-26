// Клиентский раздел «Продажи»: скорость ответа менеджеров, конверсия в квал/продажу по источникам и
// скорости, флаги качества, список переписок и сама переписка. Только чтение.
//
// Аутентификация — requireTenantApiKey (cookie-сессия дашборда или X-API-Key). Тенант берётся ТОЛЬКО
// из сессии: параметров tenantId/slug здесь нет, а лишние параметры запроса игнорируются.
//
//   GET /api/tenant/sales/summary?from&to[&clock]          — сводка (скорость, источники, корзины, флаги)
//   GET /api/tenant/sales/conversations?from&to&...        — список; каждый фильтр = цифра сводки
//   GET /api/tenant/sales/attention?from&to[&clock]        — «требуют внимания», до 50
//   GET /api/tenant/sales/conversation/:id[?cursor&limit]  — переписка; чужой id = 404
//                                                            quality в ответе: оценка нейросетью, если есть
//   GET /api/tenant/sales/quality?from&to                  : качество переписок по оценке нейросети (Claude)
//                                                            средние, причины потерь, худшие, сводка
//
// Телефоны и тексты сообщений отдаются как есть: клиент видит свои переписки целиком (решение владельца 23.10,
// «номера не скрывать, иначе не понять, какой это лид»). У каждой переписки есть crmUrl: ссылка «Открыть в CRM».

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireTenantApiKey } from '../lib/tenant-context.ts';
import {
  AnalyticsInputError, attentionList, getConversation, listConversations, salesSummary,
} from '../services/conversation-analytics.ts';
import { conversationQuality, qualityOverview } from '../services/quality-overview.ts';
import { logger } from '../lib/logger.ts';
import { tenantRateKey } from './tenant-proxy.ts';

const log = logger.child({ component: 'tenant-sales' });

// Тот же лимит и ключ, что у остальных клиентских эндпоинтов (tenant-proxy.ts): 300/мин на тенанта.
const rateOpts = {
  config: { rateLimit: { max: 300, timeWindow: '1 minute', keyGenerator: tenantRateKey } },
};

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'ожидается дата YYYY-MM-DD');
const clock = z.enum(['work', 'calendar']).optional();
const Period = z.object({ from: day, to: day, clock });
const QualityQuery = z.object({ from: day, to: day });
const ListQuery = Period.extend({
  source: z.string().max(20).optional(),
  speed: z.string().max(20).optional(),
  outcome: z.string().max(20).optional(),
  flag: z.string().max(20).optional(),
  qualified: z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true')),
  campaignId: z.string().min(1).max(100).optional(),
  cursor: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const ConversationQuery = z.object({
  cursor: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  clock,
});

/** Разбор query/params; при ошибке сам отвечает 400 и возвращает null. */
function parse<T extends z.ZodTypeAny>(schema: T, input: unknown, reply: FastifyReply): z.output<T> | null {
  const r = schema.safeParse(input ?? {});
  if (r.success) return r.data;
  reply.code(400).send({ error: 'bad params', message: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  return null;
}

/** Неверный фильтр или период → 400 с понятным текстом; остальное уходит в общий обработчик (500 без деталей). */
async function respond<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | undefined> {
  reply.header('Cache-Control', 'private, no-store'); // переписки клиентов: ни браузерный, ни общий кэш не нужны
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AnalyticsInputError) { reply.code(400).send({ error: 'bad params', message: e.message }); return undefined; }
    throw e;
  }
}

export async function registerTenantSales(app: FastifyInstance) {
  app.get('/api/tenant/sales/summary', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const q = parse(Period, req.query, reply);
    if (!q) return;
    return respond(reply, () => salesSummary(ctx.tenantId, q));
  });

  app.get('/api/tenant/sales/conversations', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const q = parse(ListQuery, req.query, reply);
    if (!q) return;
    return respond(reply, () => listConversations(ctx.tenantId, q));
  });

  app.get('/api/tenant/sales/attention', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const q = parse(Period, req.query, reply);
    if (!q) return;
    return respond(reply, () => attentionList(ctx.tenantId, q));
  });

  app.get('/api/tenant/sales/quality', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const q = parse(QualityQuery, req.query, reply);
    if (!q) return;
    return respond(reply, () => qualityOverview(ctx.tenantId, q));
  });

  app.get('/api/tenant/sales/conversation/:id', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const id = parse(z.object({ id: z.string().min(1).max(100) }), req.params, reply);
    const q = parse(ConversationQuery, req.query, reply);
    if (!id || !q) return;
    return respond(reply, async () => {
      const r = await getConversation(ctx.tenantId, id.id, q);
      if (!r) return reply.code(404).send({ error: 'not found' });
      // Оценка нейросетью - дополнение к карточке: сбой её чтения не должен ронять переписку.
      const quality = await conversationQuality(ctx.tenantId, id.id).catch((e) => {
        log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'conversation quality read failed');
        return null;
      });
      return { ...r, quality };
    });
  });
}
