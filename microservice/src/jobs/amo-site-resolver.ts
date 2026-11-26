// Фоновый резолв метки «Сайт» для проектов на amoCRM: WhatsApp-переписка БЕЗ рекламы → была ли у
// номера заявка (crm_leads) с сайта в окне переписки. Пишет conversations.site_source / site_campaign
// / site_checked_at. Правило одно — services/site-attribution.ts (siteMatch).
//
// БЕЗ запросов к amo: crm_leads — построчное зеркало сделок (вебхук + часовой скан), его достаточно.
// Идемпотентно, как bitrix-site-resolver: siteCheckedAt ставим всегда; непроверенные младше 3 дней
// перепроверяем раз в час (лид мог доехать позже первого сообщения).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { normalizePhone } from '../lib/phone.ts';
import { siteMatch } from '../services/site-attribution.ts';

const log = logger.child({ component: 'amo-site-resolver' });

const CRON_INTERVAL_MS = 10 * 60 * 1000;   // каждые 10 минут
const FIRST_DELAY_MS = 2 * 60 * 1000;      // первый прогон через 2 мин после старта
const WINDOW_DAYS = 35;
const FRESH_DAYS = 3;
const RETRY_AFTER_MS = 60 * 60 * 1000;
const MAX_PER_TENANT = 300;

let timer: NodeJS.Timeout | null = null;

export interface AmoSiteResolveResult { tenants: number; scanned: number; matched: number }

export async function runAmoSiteResolve(opts: { tenantSlug?: string } = {}): Promise<AmoSiteResolveResult> {
  const tenants = await prisma.tenant.findMany({
    where: { crmType: 'amocrm', deletedAt: null, ...(opts.tenantSlug ? { slug: opts.tenantSlug } : {}) },
    select: { id: true, slug: true },
  });
  let scanned = 0, matched = 0, tenantsHit = 0;
  const windowCut = new Date(Date.now() - WINDOW_DAYS * 86400_000);
  const freshCut = new Date(Date.now() - FRESH_DAYS * 86400_000);
  const retryCut = new Date(Date.now() - RETRY_AFTER_MS);

  for (const t of tenants) {
    const convs = await prisma.conversation.findMany({
      where: {
        tenantId: t.id, sourceAdId: null, ctwaClid: null, contactPhone: { not: null },
        firstMessageAt: { gte: windowCut },
        OR: [
          { siteCheckedAt: null },
          { AND: [{ siteSource: null }, { siteCheckedAt: { lt: retryCut } }, { firstMessageAt: { gte: freshCut } }] },
        ],
      },
      select: { id: true, contactPhone: true, firstMessageAt: true, sourceAdId: true, ctwaClid: true },
      orderBy: { firstMessageAt: 'desc' },
      take: MAX_PER_TENANT,
    });
    if (!convs.length) continue;
    tenantsHit++;
    scanned += convs.length;

    // Лиды по всем номерам прогона одним запросом; ключ — нормализованный телефон,
    // тот же вид, что у Conversation.contactPhone.
    const leadsByPhone = new Map<string, { createdAt: Date | null; utmSource: string | null; utmCampaign: string | null; sourceId: string }[]>();
    const phones = [...new Set(convs.map((c) => normalizePhone(c.contactPhone)).filter((p): p is string => !!p))];
    if (phones.length) {
      const leads = await prisma.crmLead.findMany({
        where: { tenantId: t.id, contactPhone: { in: phones } },
        select: { contactPhone: true, createdAtAmo: true, utmSource: true, utmCampaign: true, source: true },
      });
      for (const l of leads) {
        const k = normalizePhone(l.contactPhone);
        if (!k) continue;
        const arr = leadsByPhone.get(k);
        const lead = { createdAt: l.createdAtAmo, utmSource: l.utmSource, utmCampaign: l.utmCampaign, sourceId: l.source };
        if (arr) arr.push(lead); else leadsByPhone.set(k, [lead]);
      }
    }

    const now = new Date();
    for (const c of convs) {
      const k = normalizePhone(c.contactPhone);
      const leads = k ? leadsByPhone.get(k) ?? [] : [];
      const m = siteMatch({ firstMessageAt: c.firstMessageAt, sourceAdId: c.sourceAdId, ctwaClid: c.ctwaClid }, leads);
      await prisma.conversation.update({
        where: { id: c.id },
        data: { siteSource: m?.siteSource ?? null, siteCampaign: m?.siteCampaign ?? null, siteCheckedAt: now },
      });
      if (m) matched++;
    }
  }
  return { tenants: tenantsHit, scanned, matched };
}

export function startAmoSiteResolverCron(): void {
  if (timer) return;
  log.info({ intervalMin: CRON_INTERVAL_MS / 60000, windowDays: WINDOW_DAYS }, 'amo-site-resolver cron started');
  setTimeout(() => {
    runAmoSiteResolve().then((r) => { beat('amo-site-resolver', CRON_INTERVAL_MS); log.info(r, 'amo-site-resolver first run'); })
      .catch((e) => { beatFail('amo-site-resolver', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'amo-site-resolver first run failed'); });
  }, FIRST_DELAY_MS);
  timer = setInterval(() => {
    runAmoSiteResolve().then((r) => { beat('amo-site-resolver', CRON_INTERVAL_MS); if (r.matched > 0) log.info(r, 'amo-site-resolver tick'); })
      .catch((e) => { beatFail('amo-site-resolver', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'amo-site-resolver tick failed'); });
  }, CRON_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopAmoSiteResolverCron(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('amo-site-resolver cron stopped');
}
