// Админка → вкладка «Баланс кабинета»: настройка алерта о депозите рекламного кабинета Meta
// (jobs/ad-balance-alert.ts, поле tenants.balance_alert, миграция 039).
//
//   GET  /admin/tenants/:id/balance-alert          — настройка + кабинеты и WhatsApp-номера клиента
//   GET  /admin/tenants/:id/balance-alert/status   — живой расчёт: остаток, расход, когда пересечём порог
//   GET  /admin/tenants/:id/balance-alert/groups   — группы выбранного номера (выбор чата уведомлений)
//   PUT  /admin/tenants/:id/balance-alert          — сохранить настройку (автосохранение вкладки)
//   POST /admin/tenants/:id/balance-alert/intro    — сгенерировать приветствие (БЕЗ отправки)
//   POST /admin/tenants/:id/balance-alert/send     — отправить текст в сохранённую группу (после подтверждения)
//
// Границы: кабинет — только из fbAdAccounts клиента, номер — только инстанс ЭТОГО клиента, отправка —
// только в сохранённую группу. У номера клиента есть и внутренние группы (салон, сотрудники):
// чат выбирается явно, а не «первая подходящая».

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { requireAuth } from './admin.ts';
import { getFbAdAccounts } from '../services/tenant-fb.ts';
import { evolution } from '../services/evolution-client.ts';
import { readAdBalance } from '../services/ad-balance-fb.ts';
import { BalanceAlertConfig, forecastCross, almatyWhen, formatIntro } from '../services/ad-balance.ts';

const log = logger.child({ component: 'balance-alert-admin' });

/** Черновик из формы: поля могут быть пустыми, пока оператор выбирает. Полная проверка — при enabled. */
const Draft = z.object({
  enabled: z.boolean(),
  adAccount: z.string().max(40),
  instance: z.string().max(80),
  groupJid: z.string().max(80),
  thresholdUsd: z.number().min(-10_000).max(100_000),
});

async function tenantInstances(tenantId: string) {
  return prisma.instance.findMany({
    where: { tenantId, deletedAt: null, kind: 'evolution' },
    select: { instanceName: true, phoneNumber: true, status: true },
    orderBy: { createdAt: 'asc' },
  });
}

function savedConfig(raw: unknown): Record<string, any> {
  return raw && typeof raw === 'object' ? { ...(raw as Record<string, any>) } : {};
}

export async function registerBalanceAlertAdmin(app: FastifyInstance): Promise<void> {
  app.get('/admin/tenants/:id/balance-alert', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { id: true, balanceAlert: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const [adAccounts, instances] = await Promise.all([getFbAdAccounts(id).catch(() => [] as string[]), tenantInstances(id)]);
    const c = savedConfig(t.balanceAlert);
    return {
      config: {
        enabled: c.enabled === true,
        adAccount: typeof c.adAccount === 'string' ? c.adAccount : (adAccounts[0] ?? ''),
        instance: typeof c.instance === 'string' ? c.instance : (instances.find(i => i.status === 'connected')?.instanceName ?? ''),
        groupJid: typeof c.groupJid === 'string' ? c.groupJid : '',
        thresholdUsd: typeof c.thresholdUsd === 'number' ? c.thresholdUsd : 200,
        state: c.state ?? {},
      },
      adAccounts,
      instances,
    };
  });

  app.get('/admin/tenants/:id/balance-alert/status', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const q = z.object({ adAccount: z.string().regex(/^act_\d+$/), thresholdUsd: z.coerce.number().default(200) }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'выберите рекламный кабинет' });
    const accts = await getFbAdAccounts(id).catch(() => [] as string[]);
    if (!accts.includes(q.data.adAccount)) return reply.code(400).send({ error: 'кабинет не подключён к этому клиенту' });
    try {
      const s = await readAdBalance(id, q.data.adAccount);
      const now = new Date();
      const at = forecastCross(s.remaining.remainingCents, Math.round(q.data.thresholdUsd * 100), s.perDayCents, now);
      return {
        status: s.status, currency: s.currency, balanceCents: s.balanceCents, perDayCents: s.perDayCents,
        remainingCents: s.remaining.remainingCents, anchorAt: s.remaining.anchorAt,
        crossAt: at ? at.toISOString() : null, crossWhen: at && at > now ? almatyWhen(at) : null, crossed: !!at && at <= now,
      };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  app.get('/admin/tenants/:id/balance-alert/groups', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const instance = String((req.query as any)?.instance ?? '');
    const own = await tenantInstances(id);
    if (!own.some(i => i.instanceName === instance)) return reply.code(400).send({ error: 'номер не подключён к этому клиенту' });
    try {
      const groups = await evolution.fetchGroups(instance);
      groups.sort((a, b) => a.subject.localeCompare(b.subject, 'ru'));
      return { groups };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  app.put('/admin/tenants/:id/balance-alert', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const d = Draft.safeParse(req.body);
    if (!d.success) return reply.code(400).send({ error: 'bad request', issues: d.error.issues });
    const t = await prisma.tenant.findUnique({ where: { id }, select: { balanceAlert: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const [accts, own] = await Promise.all([getFbAdAccounts(id).catch(() => [] as string[]), tenantInstances(id)]);
    if (d.data.adAccount && !accts.includes(d.data.adAccount)) return reply.code(400).send({ error: 'кабинет не подключён к этому клиенту' });
    if (d.data.instance && !own.some(i => i.instanceName === d.data.instance)) return reply.code(400).send({ error: 'номер не подключён к этому клиенту' });

    const prev = savedConfig(t.balanceAlert);
    // Сменили кабинет или чат — прошлые отметки «уже предупредили» к новой цели не относятся.
    const sameTarget = prev.adAccount === d.data.adAccount && prev.groupJid === d.data.groupJid;
    const next = { ...d.data, state: sameTarget ? (prev.state ?? {}) : {} };
    if (next.enabled) {
      const full = BalanceAlertConfig.safeParse(next);
      if (!full.success) return reply.code(400).send({ error: 'чтобы включить, выберите кабинет, номер WhatsApp и групповой чат' });
    }
    await prisma.tenant.update({ where: { id }, data: { balanceAlert: next } });
    log.info({ tenantId: id, enabled: next.enabled, adAccount: next.adAccount, instance: next.instance, groupJid: next.groupJid, thresholdUsd: next.thresholdUsd }, 'balance alert config saved');
    return { ok: true, config: next };
  });

  app.post('/admin/tenants/:id/balance-alert/intro', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { name: true, slug: true, balanceAlert: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const c = savedConfig(t.balanceAlert);
    if (typeof c.adAccount !== 'string' || !c.adAccount) return reply.code(400).send({ error: 'сначала выберите рекламный кабинет' });
    const threshold = typeof c.thresholdUsd === 'number' ? c.thresholdUsd : 200;
    try {
      const s = await readAdBalance(id, c.adAccount);
      const text = formatIntro({ name: t.name || t.slug, remainingCents: s.remaining.remainingCents, perDayCents: s.perDayCents,
        currency: s.currency, thresholdCents: Math.round(threshold * 100), now: new Date() });
      return { text };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  app.post('/admin/tenants/:id/balance-alert/send', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const b = z.object({ text: z.string().trim().min(1).max(2000) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'пустой или слишком длинный текст' });
    const t = await prisma.tenant.findUnique({ where: { id }, select: { balanceAlert: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const c = savedConfig(t.balanceAlert);
    const own = await tenantInstances(id);
    if (typeof c.instance !== 'string' || !own.some(i => i.instanceName === c.instance)) return reply.code(400).send({ error: 'сначала выберите номер WhatsApp клиента' });
    if (typeof c.groupJid !== 'string' || !c.groupJid.endsWith('@g.us')) return reply.code(400).send({ error: 'сначала выберите групповой чат' });
    try {
      const r: any = await evolution.sendText(c.instance, c.groupJid, b.data.text);
      log.warn({ tenantId: id, instance: c.instance, groupJid: c.groupJid, msgId: r?.key?.id }, 'balance alert: manual message sent from admin');
      return { ok: true, id: r?.key?.id ?? null };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });
}
