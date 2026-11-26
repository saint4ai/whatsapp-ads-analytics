// Клиентский раздел «ИИ-РОП»: очередь «Кого дожать сейчас», действия продавца по подсказке, итоги.
// Аутентификация — requireTenantApiKey (cookie-сессия дашборда или X-API-Key); тенант только из сессии.
// Раздел выключен у проекта (rop_enabled=false) → 404: дашборд прячет пункт меню.
//
//   GET  /api/tenant/rop/queue                 — открытые подсказки: «В работе» (клиент ждёт) и «Дожать сейчас»
//   GET  /api/tenant/rop/stats?from&to         — подсказки, действия, ответили/записались после действия, расход
//   POST /api/tenant/rop/:id/action            — {action: copied|opened|done|dismissed|snooze, hours?}
//                                                 пишет только в наши таблицы; клиенту ничего не уходит
//
// Телефон и имя клиента отдаются как в разделе «Продажи» (решение владельца 23.10): без них не открыть WhatsApp.

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireTenantApiKey } from '../lib/tenant-context.ts';
import { ROP_ACTIONS, ropAction, ropQueue, ropStats } from '../services/ai-rop.ts';
import { tenantRateKey } from './tenant-proxy.ts';

const rateOpts = { config: { rateLimit: { max: 300, timeWindow: '1 minute', keyGenerator: tenantRateKey } } };
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'ожидается дата YYYY-MM-DD');
const StatsQuery = z.object({ from: day, to: day }).refine((q) => q.from <= q.to, 'from позже to');
const ActionBody = z.object({ action: z.enum(ROP_ACTIONS), hours: z.number().int().min(1).max(72).optional() });
const Params = z.object({ id: z.string().min(1).max(100) });

function bad(reply: FastifyReply, e: z.ZodError) {
  return reply.code(400).send({ error: 'bad params', message: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
}
const off = (reply: FastifyReply) => reply.code(404).send({ error: 'ai-rop is not enabled' });

export async function registerTenantRop(app: FastifyInstance) {
  app.get('/api/tenant/rop/queue', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    reply.header('Cache-Control', 'private, no-store');
    const r = await ropQueue(ctx.tenantId);
    return r ?? off(reply);
  });

  app.get('/api/tenant/rop/stats', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const q = StatsQuery.safeParse(req.query ?? {});
    if (!q.success) return bad(reply, q.error);
    reply.header('Cache-Control', 'private, no-store');
    const r = await ropStats(ctx.tenantId, q.data.from, q.data.to);
    return r ?? off(reply);
  });

  app.post('/api/tenant/rop/:id/action', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const p = Params.safeParse(req.params);
    const b = ActionBody.safeParse(req.body ?? {});
    if (!p.success) return bad(reply, p.error);
    if (!b.success) return bad(reply, b.error);
    const r = await ropAction(ctx.tenantId, p.data.id, b.data.action, b.data.hours);
    if (r === null) return off(reply);
    if (r === false) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });
}
