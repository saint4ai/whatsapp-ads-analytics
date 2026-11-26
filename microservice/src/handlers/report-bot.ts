// Handlers клиентского бота отчётов:
//   - POST /telegram/report-webhook — приём от Telegram (свой секрет, отдельно от ops-бота)
//   - POST /admin/tenants/:id/report-code — задать/ротировать/снять код-пароль клиента
//   - GET  /admin/tenants/:id/report/subscribers — список подписчиков тенанта

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { hmacKey, safeEqual } from '../lib/crypto.ts';
import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { requireAuth } from './admin.ts';
import { isReportBotConfigured, handleReportUpdate, type ReportTgUpdate } from '../services/report-bot.ts';
import { buildReport } from '../services/report-render.ts';

const log = logger.child({ component: 'report-bot-handler' });

/** Секрет для X-Telegram-Bot-Api-Secret-Token report-бота (отдельно от ops-бота). */
export function getReportWebhookSecret(): string {
  return createHash('sha256').update(config.SESSION_SECRET + ':report-bot').digest('hex');
}

export async function registerReportBot(app: FastifyInstance) {
  // ── Report-bot webhook receiver ──
  app.post('/telegram/report-webhook', {
    config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
  }, async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isReportBotConfigured()) return reply.code(404).send({ error: 'report bot not configured' });
    const secret = req.headers['x-telegram-bot-api-secret-token'];
    if (typeof secret !== 'string' || !safeEqual(secret, getReportWebhookSecret())) {
      log.warn({ ip: req.ip }, 'report-webhook: bad secret');
      return reply.code(401).send({ error: 'unauthorized' });
    }
    handleReportUpdate(req.body as ReportTgUpdate).catch((e) => {
      log.error({ err: e.message, stack: e.stack }, 'report handleUpdate crashed');
    });
    return reply.code(200).send({ ok: true });
  });

  // ── Admin: задать/ротировать/снять код-пароль клиента ──
  // body { code: string } — задать; { code: null|"" } — снять. Уникален по всем тенантам.
  app.post('/admin/tenants/:id/report-code', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { id: true } });
    if (!t) return reply.code(404).send({ error: 'tenant not found' });

    // Код уходит в ссылку t.me/<бот>?start=<код>: Telegram принимает только латиницу, цифры, _ и -, до 64.
    const Body = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9_-]{4,64}$/, 'латиница, цифры, _ и -, от 4 до 64 символов').or(z.literal('')).nullish() });
    const r = Body.safeParse(req.body ?? {});
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    const code = r.data.code && r.data.code.length ? r.data.code : null;

    try {
      // Пишем ТОЛЬКО hmac-хеш; плейнтекст-колонка удалена (миграция 026).
      await prisma.tenant.update({ where: { id }, data: { reportAccessCodeHash: code ? hmacKey(code) : null } });
    } catch (e) {
      if ((e as { code?: string })?.code === 'P2002') {
        return reply.code(409).send({ error: 'code_taken', message: 'Этот код уже занят другим клиентом' });
      }
      throw e;
    }
    log.info({ tenantId: id, cleared: code === null }, 'report access code updated');
    const bot = config.REPORT_BOT_USERNAME || null;
    return { ok: true, code, link: code && bot ? `https://t.me/${bot}?start=${code}` : null };
  });

  // ── Admin: превью отчёта (без ожидания расписания) — вернуть готовый HTML-текст ──
  app.get('/admin/tenants/:id/report/preview', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!t) return reply.code(404).send({ error: 'tenant not found' });
    const Q = z.object({ kind: z.enum(['daily', 'weekly', 'monthly']).default('daily') });
    const r = Q.safeParse(req.query ?? {});
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      const text = await buildReport(t.id, t.name, r.data.kind);
      return { ok: true, kind: r.data.kind, text };
    } catch (e) {
      log.error({ tenantId: id, err: (e as Error).message }, 'report preview failed');
      return reply.code(500).send({ error: 'build failed', message: (e as Error).message });
    }
  });

  // ── Admin: подписчики отчётов тенанта ──
  app.get('/admin/tenants/:id/report/subscribers', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const subs = await prisma.reportSubscriber.findMany({
      where: { tenantId: id },
      orderBy: { subscribedAt: 'desc' },
      select: { id: true, chatId: true, username: true, firstName: true, active: true, subscribedAt: true, lastSentAt: true },
    });
    return { subscribers: subs };
  });
}
