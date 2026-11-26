// Клиентский раздел «ИИ-РОП» → «Ночной ассистент 🌙» (решение владельца 06.11: админки у клиента нет, салон сам
// оценивает ответы бота и решает, отправлять ли их). Аутентификация — requireTenantApiKey; тенант только из сессии.
// Ночной ассистент у проекта не настроен (или ИИ-РОП выключен) → 404: дашборд прячет вкладку.
//
//   GET  /api/tenant/rop/night            — режим, сводка за 7 дней, диалоги последних 3 ночей
//   POST /api/tenant/rop/night/feedback   — {conversationId, night, index, verdict: good|bad, comment?}
//   POST /api/tenant/rop/night/send       — {conversationId, night, index, text?} — отправить клиенту (с правкой);
//                                           только если салон ещё не ответил после этой реплики; 409 иначе
//   POST /api/tenant/rop/night/settings   — {mode: off|dry|live} — только вкл/пробный; часы и лимит — в админке

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireTenantApiKey } from '../lib/tenant-context.ts';
import { nightOverview, sendNightReply, setNightFeedback, setNightMode } from '../services/night-client.ts';
import { tenantRateKey } from './tenant-proxy.ts';

const rateOpts = { config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: tenantRateKey } } };
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Ref = { conversationId: z.string().min(1).max(100), night: day, index: z.number().int().min(0).max(20) };
const FeedbackBody = z.object({ ...Ref, verdict: z.enum(['good', 'bad']), comment: z.string().max(1000).nullish() });
const SendBody = z.object({ ...Ref, text: z.string().max(2000).nullish() });
const ModeBody = z.object({ mode: z.enum(['off', 'dry', 'live']) });

function bad(reply: FastifyReply, e: z.ZodError) {
  return reply.code(400).send({ error: 'bad params', message: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
}
const off = (reply: FastifyReply) => reply.code(404).send({ error: 'night assistant is not configured' });

export async function registerTenantRopNight(app: FastifyInstance) {
  app.get('/api/tenant/rop/night', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    reply.header('Cache-Control', 'private, no-store');
    return (await nightOverview(ctx.tenantId)) ?? off(reply);
  });

  app.post('/api/tenant/rop/night/feedback', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const b = FeedbackBody.safeParse(req.body ?? {});
    if (!b.success) return bad(reply, b.error);
    const ok = await setNightFeedback(ctx.tenantId, b.data.conversationId, b.data.night, b.data.index, b.data.verdict, b.data.comment ?? null);
    return ok ? { ok: true } : reply.code(404).send({ error: 'not found' });
  });

  app.post('/api/tenant/rop/night/send', { config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: tenantRateKey } } }, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const b = SendBody.safeParse(req.body ?? {});
    if (!b.success) return bad(reply, b.error);
    const r = await sendNightReply(ctx.tenantId, b.data.conversationId, b.data.night, b.data.index, b.data.text ?? null);
    if (r.ok) return { ok: true };
    const code = r.reason === 'not_found' ? 404 : r.reason === 'empty' ? 400 : r.reason === 'send_failed' ? 502 : 409;
    return reply.code(code).send({ error: r.reason, at: r.at ?? null });
  });

  app.post('/api/tenant/rop/night/settings', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const b = ModeBody.safeParse(req.body ?? {});
    if (!b.success) return bad(reply, b.error);
        const who = `дашборд клиента (${req.ip})`;   // у сессии дашборда нет имени пользователя — пишем источник и IP
    const cfg = await setNightMode(ctx.tenantId, b.data.mode, who);
    return cfg ? { ok: true, mode: b.data.mode } : off(reply);
  });
}
