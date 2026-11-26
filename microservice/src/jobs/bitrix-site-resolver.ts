// Фоновый резолв метки «Сайт»: WhatsApp-переписка БЕЗ рекламы → была ли у этого номера заявка с
// сайта клиента (Bitrix24). Пишет conversations.site_source / site_campaign / site_checked_at.
// Правило одно — services/site-attribution.ts (siteMatch), сюда идёт только добыча фактов.
//
// ТОЛЬКО ЧТЕНИЕ из Bitrix: findContactIdsByPhone (crm.duplicate.findbycomm) и findDealsByContact
// (crm.deal.list). Никаких update/add в CRM клиента. Дорогой резолв телефон→контакт переиспользуем
// из готового bitrixContactId (ставит jobs/bitrix-contact-resolver); чего нет — досчитываем сами
// той же записью bitrixContactId/bitrixMatchedAt, чтобы повтор не дёргал Bitrix зря.
//
// Идемпотентно: siteCheckedAt ставим ВСЕГДА (и при «не сайт») → повтор не пересчитывает проверенное.
// Переписки младше 3 дней без метки перепроверяем (сделку могли завести позже первого сообщения).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { createBitrixAdapter } from '../connectors/bitrix-adapter.ts';
import { phoneDigits } from '../services/bitrix-phone-attr.ts';
import { siteMatch } from '../services/site-attribution.ts';

const log = logger.child({ component: 'bitrix-site-resolver' });

const CRON_INTERVAL_MS = 10 * 60 * 1000;   // каждые 10 минут
const FIRST_DELAY_MS = 2 * 60 * 1000;      // первый прогон через 2 мин после старта
const WINDOW_DAYS = 35;                    // окно свежести переписок (правило смотрит назад 14 дней)
const FRESH_DAYS = 3;                      // переписки младше этого перепроверяем (лид мог доехать позже)
const RETRY_AFTER_MS = 60 * 60 * 1000;     // перепроверка не чаще раза в час
const MAX_PER_TENANT = 300;                // лимит на прогон на тенанта — не грузим портал

let timer: NodeJS.Timeout | null = null;

export interface SiteResolveResult { tenants: number; scanned: number; matched: number }

export async function runBitrixSiteResolve(opts: { tenantSlug?: string } = {}): Promise<SiteResolveResult> {
  const tenants = await prisma.tenant.findMany({
    where: { crmType: 'bitrix24', deletedAt: null, ...(opts.tenantSlug ? { slug: opts.tenantSlug } : {}) },
    select: { id: true, slug: true },
  });
  let scanned = 0, matched = 0, tenantsHit = 0;
  const windowCut = new Date(Date.now() - WINDOW_DAYS * 86400_000);
  const freshCut = new Date(Date.now() - FRESH_DAYS * 86400_000);
  const retryCut = new Date(Date.now() - RETRY_AFTER_MS);

  for (const t of tenants) {
    // Только без рекламы (sourceAdId, ctwaClid) — рекламные размечены своим правилом.
    // siteCheckedAt: null — не проверяли; непроверенные младше FRESH_DAYS перепроверяем раз в час.
    const convs = await prisma.conversation.findMany({
      where: {
        tenantId: t.id, sourceAdId: null, ctwaClid: null, contactPhone: { not: null },
        firstMessageAt: { gte: windowCut },
        OR: [
          { siteCheckedAt: null },
          { AND: [{ siteSource: null }, { siteCheckedAt: { lt: retryCut } }, { firstMessageAt: { gte: freshCut } }] },
        ],
      },
      select: { id: true, contactPhone: true, bitrixContactId: true, firstMessageAt: true, sourceAdId: true, ctwaClid: true },
      orderBy: { firstMessageAt: 'desc' },
      take: MAX_PER_TENANT,
    });
    if (!convs.length) continue;

    let adapter;
    try { adapter = await createBitrixAdapter(t.id); }
    catch (e) {
      log.warn({ tenantId: t.id, err: (e as Error).message }, 'site-resolver: адаптер Bitrix недоступен');
      continue;
    }
    tenantsHit++;
    scanned += convs.length;
    if (!adapter.findContactIdsByPhone || !adapter.findDealsByContact) continue;

    // 1. Контакт для каждой переписки: готовый bitrixContactId или резолв по телефону (как contact-resolver).
    const contactOf = new Map<string, string>();
    for (const c of convs) if (c.bitrixContactId) contactOf.set(c.id, c.bitrixContactId);
    const byPhone = new Map<string, string[]>();
    for (const c of convs) {
      if (c.bitrixContactId) continue;
      const k = phoneDigits(c.contactPhone);
      if (!k) continue;
      const arr = byPhone.get(k);
      if (arr) arr.push(c.id); else byPhone.set(k, [c.id]);
    }
    if (byPhone.size) {
      let contactIdsByPhone: Map<string, string[]>;
      try { contactIdsByPhone = await adapter.findContactIdsByPhone([...byPhone.keys()]); }
      catch (e) {
        log.warn({ tenantId: t.id, err: (e as Error).message }, 'site-resolver: findbycomm упал');
        continue; // siteCheckedAt не ставим — недопроверенное попробуем в следующий прогон
      }
      const now = new Date();
      for (const [phone, convIds] of byPhone) {
        const contactId = (contactIdsByPhone.get(phone) ?? [])[0] ?? null;
        await prisma.conversation.updateMany({ where: { id: { in: convIds } }, data: { bitrixContactId: contactId, bitrixMatchedAt: now } });
        if (contactId) for (const id of convIds) contactOf.set(id, contactId);
      }
    }

    // 1б. Названия источников (одно чтение на тенант): «Форма на сайте (…)» решает по названию, а не по коду.
    let sourceNames = new Map<string, string>();
    if (adapter.fetchSourceNames) {
      try { sourceNames = await adapter.fetchSourceNames(); }
      catch (e) { log.warn({ tenantId: t.id, err: (e as Error).message }, 'site-resolver: crm.status.list упал, источники по кодам'); }
    }

    // 2. Сделки контактов (одним чтением) → siteMatch по правилу.
    const dealsByContact = new Map<string, { createdAt: Date | null; utmSource: string | null; utmCampaign: string | null; sourceId: string }[]>();
    const contactIds = [...new Set([...contactOf.values()])];
    if (contactIds.length) {
      try {
        for (const d of await adapter.findDealsByContact(contactIds)) {
          const arr = dealsByContact.get(d.contactId);
          if (arr) arr.push(d); else dealsByContact.set(d.contactId, [d]);
        }
      } catch (e) {
        log.warn({ tenantId: t.id, err: (e as Error).message }, 'site-resolver: crm.deal.list упал');
        continue;
      }
    }

    const now = new Date();
    for (const c of convs) {
      const leads = (contactOf.get(c.id) ? dealsByContact.get(contactOf.get(c.id)!) ?? [] : [])
        .map((d) => ({ createdAt: d.createdAt, utmSource: d.utmSource, utmCampaign: d.utmCampaign, sourceId: d.sourceId, sourceName: sourceNames.get(d.sourceId) ?? null }));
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

export function startBitrixSiteResolverCron(): void {
  if (timer) return;
  log.info({ intervalMin: CRON_INTERVAL_MS / 60000, windowDays: WINDOW_DAYS }, 'bitrix-site-resolver cron started');
  setTimeout(() => {
    runBitrixSiteResolve().then((r) => { beat('bitrix-site-resolver', CRON_INTERVAL_MS); log.info(r, 'bitrix-site-resolver first run'); })
      .catch((e) => { beatFail('bitrix-site-resolver', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'bitrix-site-resolver first run failed'); });
  }, FIRST_DELAY_MS);
  timer = setInterval(() => {
    // Пульс для сторожа — как у contact-resolver.
    runBitrixSiteResolve().then((r) => { beat('bitrix-site-resolver', CRON_INTERVAL_MS); if (r.matched > 0) log.info(r, 'bitrix-site-resolver tick'); })
      .catch((e) => { beatFail('bitrix-site-resolver', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'bitrix-site-resolver tick failed'); });
  }, CRON_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopBitrixSiteResolverCron(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('bitrix-site-resolver cron stopped');
}
