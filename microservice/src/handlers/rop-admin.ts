// Админка «ИИ-РОП» у проекта (только admin-сессия, requireAuth):
//
//   GET  /admin/tenants/:id/rop       — настройки (вкл, модели, лимиты, плейбук), расход: сегодня / 7 дней / месяц,
//                                       вызовы, средняя цена разбора, разбивка по моделям, прогноз на месяц,
//                                       «лимит исчерпан»; счётчики диалогов.
//   PUT  /admin/tenants/:id/rop       — {enabled?, model?, hotModel?, dailyUsd?, monthlyUsd?, playbook?}. Модель только
//                                       из списка (null = по умолчанию), лимит дня 0–50 $, месяц 0–1550 $ или пусто.
//                                       Джоб читает настройки на каждом такте: действует со следующей минуты.
//   POST /admin/tenants/:id/rop/run   — {limit?: 1..10} «Разобрать сейчас N чатов»: свежие диалоги без ожидания паузы,
//                                       в пределах лимита. Работает и при выключенном разделе (проверка до включения):
//                                       подсказки пишутся, клиент их не видит, пока раздел выключен.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { requireAuth } from './admin.ts';
import { safeError } from '../services/conversation-quality.ts';
import { DEFAULT_MODEL, ROP_PRICES, validateSettings } from '../services/ai-rop-core.ts';
import { ropKeyConfigured, ropSettings, runTenant, usageReport } from '../services/ai-rop.ts';
import { sttConfigured } from '../services/stt.ts';
import { almatyDay } from '../services/ai-rop-core.ts';
import { NotifyConfig, parseNotify, sendTestNotify } from '../services/rop-notify.ts';
import { NightConfig, parseNight } from '../services/night-core.ts';
import { evolution } from '../services/evolution-client.ts';
import { tenantStore } from '../lib/tenant-store.ts';

const log = logger.child({ component: 'rop-admin' });
const Params = z.object({ id: z.string().min(1).max(100) });
const PLAYBOOK_MAX = 20_000;

export async function registerRopAdmin(app: FastifyInstance) {
  app.get('/admin/tenants/:id/rop', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad request' });
    const s = await ropSettings(p.data.id);
    if (!s) return reply.code(404).send({ error: 'not found' });
    const sttFrom = new Date(`${almatyDay(new Date())}T00:00:00+05:00`);
    const [usage, open, closed, sttToday, sttT] = await Promise.all([
      usageReport(s.tenantId, s),
      prisma.ropChatState.count({ where: { tenantId: s.tenantId, closed: false } }),
      prisma.ropChatState.count({ where: { tenantId: s.tenantId, closed: true } }),
      prisma.message.count({ where: { tenantId: s.tenantId, transcriptAt: { gte: sttFrom } } }),
      prisma.tenant.findUnique({ where: { id: s.tenantId }, select: { ropSttDaily: true } }),
    ]);
    return {
      enabled: s.enabled, keyConfigured: ropKeyConfigured(),
      model: s.model, hotModel: s.hotModel, defaultModel: DEFAULT_MODEL,
      models: Object.entries(ROP_PRICES).map(([id, pr]) => ({ id, inUsd: pr.in, outUsd: pr.out })),
      dailyUsd: s.dailyUsd, monthlyUsd: s.monthlyUsd,
      playbook: s.playbook ?? '', playbookFromFile: s.playbookFromFile,
      usage, chats: { open, closed },
      // Расшифровка голосовых (orbita-stt): лимит в день, сколько сегодня, настроен ли сервис
      stt: { configured: sttConfigured(), daily: sttT?.ropSttDaily ?? 50, today: sttToday },
    };
  });

  app.put('/admin/tenants/:id/rop', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad request' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const errs = validateSettings(b);
    if (b.enabled !== undefined && typeof b.enabled !== 'boolean') errs.push('enabled: true/false');
    if (b.playbook !== undefined && b.playbook !== null && (typeof b.playbook !== 'string' || b.playbook.length > PLAYBOOK_MAX)) errs.push(`playbook: текст до ${PLAYBOOK_MAX} знаков`);
    if (errs.length) return reply.code(400).send({ error: 'bad request', message: errs.join('; ') });
    const t = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, slug: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });

    const data: Prisma.TenantUpdateInput = {};
    const blank = (v: unknown) => v === null || v === '';
    if (b.enabled !== undefined) data.ropEnabled = b.enabled as boolean;
    if (b.model !== undefined) data.ropModel = blank(b.model) ? null : (b.model as string);
    if (b.hotModel !== undefined) data.ropHotModel = blank(b.hotModel) ? null : (b.hotModel as string);
    if (b.dailyUsd !== undefined) data.ropDailyUsd = new Prisma.Decimal((b.dailyUsd as number).toFixed(2));
    if (b.monthlyUsd !== undefined) data.ropMonthlyUsd = blank(b.monthlyUsd) ? null : new Prisma.Decimal((b.monthlyUsd as number).toFixed(2));
    if (b.sttDaily !== undefined) data.ropSttDaily = b.sttDaily as number;
    if (b.playbook !== undefined) data.ropPlaybook = blank(b.playbook) || !String(b.playbook).trim() ? null : String(b.playbook);
    await prisma.tenant.update({ where: { id: t.id }, data });
    log.info({ slug: t.slug, fields: Object.keys(data) }, 'ai-rop settings updated');
    return { ok: true };
  });

  app.post('/admin/tenants/:id/rop/run', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    const b = z.object({ limit: z.number().int().min(1).max(10).optional() }).safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: 'bad request', message: 'нужен { limit?: 1..10 }' });
    const t = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, slug: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    try {
      const r = await runTenant(t.id, new Date(), { limit: b.data.limit ?? 5, force: true });
      log.info({ slug: t.slug, analyzed: r.analyzed, modelCalls: r.modelCalls, usd: r.costUsd }, 'ai-rop manual run');
      return { ...r, keyConfigured: ropKeyConfigured() };
    } catch (e) {
      log.warn({ slug: t.slug, err: safeError(e) }, 'ai-rop manual run failed');
      return reply.code(502).send({ error: 'разбор не удался', message: safeError(e) });
    }
  });
  // ── Уведомления в рабочую группу WhatsApp продавцов (services/rop-notify.ts) ──
  //   GET  /admin/tenants/:id/rop/notify               — настройка + номера клиента
  //   GET  /admin/tenants/:id/rop/notify/groups?instance= — группы номера (выбор чата)
  //   PUT  /admin/tenants/:id/rop/notify               — {enabled, instance, groupJid, quietFrom, quietTo}
  //   POST /admin/tenants/:id/rop/notify/test          — пример последней подсказки в сохранённую группу
  // Номер — только инстанс ЭТОГО клиента, отправка — только в сохранённую группу.
  const instancesOf = (tenantId: string) => prisma.instance.findMany({
    where: { tenantId, deletedAt: null, kind: 'evolution' }, select: { instanceName: true, phoneNumber: true, status: true }, orderBy: { createdAt: 'asc' },
  });

  app.get('/admin/tenants/:id/rop/notify', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad request' });
    const t = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, ropNotify: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const raw = (t.ropNotify ?? {}) as Record<string, unknown>;
    return {
      config: { enabled: raw.enabled === true, instance: raw.instance ?? '', groupJid: raw.groupJid ?? '', quietFrom: raw.quietFrom ?? 21, quietTo: raw.quietTo ?? 9, seededAt: raw.seededAt ?? null },
      instances: await instancesOf(t.id),
    };
  });

  app.get('/admin/tenants/:id/rop/notify/groups', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad request' });
    const instance = String((req.query as Record<string, unknown>)?.instance ?? '');
    if (!(await instancesOf(p.data.id)).some((i) => i.instanceName === instance)) return reply.code(400).send({ error: 'номер не подключён к этому клиенту' });
    try {
      const groups = await evolution.fetchGroups(instance);
      groups.sort((a, b) => a.subject.localeCompare(b.subject, 'ru'));
      return { groups };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  app.put('/admin/tenants/:id/rop/notify', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    const b = NotifyConfig.omit({ seededAt: true }).safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: 'bad request', message: b.success ? '' : b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const t = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, slug: true, ropNotify: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    if (!(await instancesOf(t.id)).some((i) => i.instanceName === b.data.instance)) return reply.code(400).send({ error: 'номер не подключён к этому клиенту' });
    const prev = parseNotify(t.ropNotify);
    // Включили заново или сменили группу — бэклог снова помечается без отправки (не заваливаем группу).
    const reseed = !prev?.enabled || prev.groupJid !== b.data.groupJid;
    const cfg = { ...b.data, seededAt: reseed ? null : prev?.seededAt ?? null };
    await prisma.tenant.update({ where: { id: t.id }, data: { ropNotify: cfg as Prisma.InputJsonValue } });
    log.info({ slug: t.slug, enabled: cfg.enabled, groupJid: cfg.groupJid, reseed }, 'ai-rop notify settings updated');
    return { ok: true, config: cfg };
  });

  app.post('/admin/tenants/:id/rop/notify/test', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad request' });
    const t = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, slug: true, ropNotify: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const cfg = parseNotify({ enabled: true, ...((t.ropNotify ?? {}) as object) });
    if (!cfg) return reply.code(409).send({ error: 'сначала сохраните номер и группу' });
    try {
      return await tenantStore.run({ tenant: t.id }, () => sendTestNotify(t.id, cfg, t.slug));
    } catch (e) {
      return reply.code(502).send({ error: 'отправка не удалась', message: (e as Error).message.slice(0, 200) });
    }
  });
  // ── Ночной ассистент (services/night-assistant.ts) ──
  //   GET /admin/tenants/:id/rop/night — настройка + диалоги последних 2 ночей (ответы, пробные или отправленные)
  //   PUT /admin/tenants/:id/rop/night — {enabled, from, to, dailyUsd, dryRun, slots}; по умолчанию выкл и пробный режим
  app.get('/admin/tenants/:id/rop/night', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad request' });
    const t = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, ropNight: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const since = new Date(Date.now() - 2 * 24 * 3600_000);
    const dialogs = await prisma.ropNightDialog.findMany({
      where: { tenantId: t.id, night: { gte: new Date(since.toISOString().slice(0, 10) + 'T00:00:00Z') } },
      orderBy: [{ night: 'desc' }, { updatedAt: 'desc' }], take: 60,
      include: { conversation: { select: { contactName: true, contactPushName: true, contactPhone: true } } },
    });
    return {
      config: parseNight(t.ropNight),
      dialogs: dialogs.map((d) => ({
        night: d.night.toISOString().slice(0, 10), status: d.status, lang: d.lang, wants: d.wants, adminTodo: d.adminTodo,
        costUsd: Number(d.costUsd.toString()), replies: d.replies, choice: d.choice ?? null,
        client: d.conversation.contactName || d.conversation.contactPushName || d.conversation.contactPhone,
      })),
    };
  });

  app.put('/admin/tenants/:id/rop/night', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const p = Params.safeParse(req.params);
    const b = NightConfig.safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: 'bad request', message: b.success ? '' : b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (b.data.from === b.data.to) return reply.code(400).send({ error: 'bad request', message: 'from и to не должны совпадать' });
    const t = await prisma.tenant.findUnique({ where: { id: p.data.id }, select: { id: true, slug: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    await prisma.tenant.update({ where: { id: t.id }, data: { ropNight: b.data as Prisma.InputJsonValue } });
    log.info({ slug: t.slug, ...b.data }, 'night assistant settings updated');
    return { ok: true, config: b.data };
  });
}
