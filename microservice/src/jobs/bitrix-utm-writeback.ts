// Фоновая обратная запись UTM-меток FB в сделки Bitrix. Сделку, привязанную к рекламе по телефону
// (переписка → контакт → сделки контакта), помечаем названиями кампании/группы/объявления в
// СТАНДАРТНЫХ полях UTM_SOURCE/UTM_MEDIUM/UTM_CAMPAIGN/UTM_TERM/UTM_CONTENT. Клиент фильтрует в CRM
// и сверяет с дашбордом.
//
// ЗАЧЕМ фоном. Резолв сделок + запись — живые запросы в Bitrix (лимит 2 req/s). Материализуем один
// раз (бэкфилл) и достраиваем инкрементально: новые привязанные переписки крон подхватывает.
//
// БЕЗОПАСНОСТЬ (пишем в ЖИВОЙ CRM): 1) опт-ин на тенанта (bitrixUtmWriteback); 2) пишем ТОЛЬКО в
// пустой UTM_SOURCE — Google/ручные метки не перезатираем; 3) идемпотентно — обработанные переписки
// помечаем (bitrixUtmWrittenAt), повторно не трогаем; 4) dryRun — считает, но не пишет и не метит;
// 5) пишем только в сделки, созданные не раньше рекламной переписки — органическая сделка,
// заведённая до прихода с рекламы, метку facebook не получает («всё, что с трафика, — трафик;
// без меток — органика»).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import { createBitrixAdapter } from '../connectors/bitrix-adapter.ts';
import { fetchAdNameMap } from '../services/tenant-fb.ts';

const log = logger.child({ component: 'bitrix-utm-writeback' });

const CRON_INTERVAL_MS = 7 * 60 * 1000;  // каждые 7 минут (новая привязанная сделка пометится за минуты)
const FIRST_DELAY_MS = 120 * 1000;       // первый прогон через 2 мин после старта
const MAX_PER_TENANT = 1000;             // лимит переписок на прогон на тенанта
const DEAL_DATE_TOLERANCE_MS = 10 * 60 * 1000; // часы Bitrix и наши могут расходиться

let timer: NodeJS.Timeout | null = null;

export interface WritebackResult {
  tenants: number; scanned: number; written: number;
  skippedHasUtm: number; skippedUnknownAd: number; skippedBeforeAd: number; noDeal: number; dryRun: boolean;
}

/** Раскладка FB-иерархии по стандартным UTM-полям Bitrix (см. проверку scope/полей). */
export function utmFieldsForAd(h: { campaign: string; adset: string; ad: string }): Record<string, string> {
  return {
    UTM_SOURCE: 'facebook',
    UTM_MEDIUM: 'cpc',
    UTM_CAMPAIGN: h.campaign,
    UTM_TERM: h.adset,
    UTM_CONTENT: h.ad,
  };
}

/** Сделка подходит под рекламную метку: создана не раньше рекламной переписки (−10 мин на
 *  расхождение часов Bitrix и наши). Без даты создания не трогаем — не отличить органику от рекламы. */
export function dealEligibleForAd(dealCreatedAt: Date | null, firstMessageAt: Date): boolean {
  return !!dealCreatedAt && dealCreatedAt.getTime() >= firstMessageAt.getTime() - DEAL_DATE_TOLERANCE_MS;
}

/** dryRun — только считает, ничего не пишет и не метит (для превью перед реальной записью).
 *  ignoreFlag — прогнать тенанта без опт-ин-флага (для разового ручного бэкфилла).  */
export async function runBitrixUtmWriteback(
  opts: { dryRun?: boolean; tenantSlug?: string; ignoreFlag?: boolean } = {},
): Promise<WritebackResult> {
  const dryRun = !!opts.dryRun;
  const tenants = await prisma.tenant.findMany({
    where: {
      crmType: 'bitrix24', deletedAt: null,
      ...(opts.ignoreFlag ? {} : { bitrixUtmWriteback: true }),
      ...(opts.tenantSlug ? { slug: opts.tenantSlug } : {}),
    },
    select: { id: true, slug: true },
  });
  let scanned = 0, written = 0, skippedHasUtm = 0, skippedUnknownAd = 0, skippedBeforeAd = 0, noDeal = 0, tenantsHit = 0;

  for (const t of tenants) {
    // Привязанные к контакту переписки с рекламной меткой, по которым UTM ещё не писали.
    const convs = await prisma.conversation.findMany({
      where: { tenantId: t.id, sourceAdId: { not: null }, bitrixContactId: { not: null }, firstMessageAt: { not: null }, bitrixUtmWrittenAt: null },
      select: { id: true, bitrixContactId: true, sourceAdId: true, createdAt: true, firstMessageAt: true },
      orderBy: { createdAt: 'desc' }, take: MAX_PER_TENANT,
    });
    if (!convs.length) continue;

    let adapter;
    try { adapter = await createBitrixAdapter(t.id); }
    catch (e) {
      log.warn({ tenantId: t.id, err: (e as Error).message }, 'writeback: адаптер Bitrix недоступен');
      if (!dryRun) void reportIntegration(t.id, 'bitrix24', { ok: false, error: (e as Error).message });
      continue;
    }
    if (!adapter.findDealsByContact || !adapter.updateDeal) continue;

    let byId: Record<string, { campaign: string; adset: string; ad: string }>;
    try { byId = (await fetchAdNameMap(t.id)).byId; }
    catch (e) {
      log.warn({ tenantId: t.id, err: (e as Error).message }, 'writeback: карта объявлений FB недоступна');
      if (!dryRun) void reportIntegration(t.id, 'bitrix24', { ok: false, error: (e as Error).message });
      continue;
    }

    tenantsHit++;
    scanned += convs.length;

    // contactId → объявление + firstMessageAt его переписки (свежая выигрывает: convs уже desc по
    // createdAt); contactId → id переписок (чтобы пометить обработанными).
    const contactAd = new Map<string, { adId: string; firstMessageAt: Date }>();
    const contactConvs = new Map<string, string[]>();
    for (const c of convs) {
      const cid = c.bitrixContactId!;
      if (!contactAd.has(cid)) contactAd.set(cid, { adId: c.sourceAdId!, firstMessageAt: c.firstMessageAt! });
      let arr = contactConvs.get(cid);
      if (!arr) { arr = []; contactConvs.set(cid, arr); }
      arr.push(c.id);
    }

    let deals: { id: string; contactId: string; utmSource: string; createdAt: Date | null }[];
    try { deals = await adapter.findDealsByContact([...contactAd.keys()]); }
    catch (e) {
      log.warn({ tenantId: t.id, err: (e as Error).message }, 'writeback: crm.deal.list упал');
      if (!dryRun) void reportIntegration(t.id, 'bitrix24', { ok: false, error: (e as Error).message });
      continue;
    }

    const dealsByContact = new Map<string, typeof deals>();
    for (const d of deals) {
      let arr = dealsByContact.get(d.contactId);
      if (!arr) { arr = []; dealsByContact.set(d.contactId, arr); }
      arr.push(d);
    }

    const now = new Date();
    let dealUpdateFailed = false;
    for (const [contactId, convInfo] of contactAd) {
      const cDeals = dealsByContact.get(contactId) ?? [];
      let eligible = false;                             // была хоть одна подходящая по дате сделка
      if (!cDeals.length) {
        noDeal++;                                       // сделки ещё нет — свежую переписку ретраим позже
      } else {
        const h = byId[convInfo.adId];
        if (!h) { skippedUnknownAd++; continue; }         // объявление не в кабинете — ретрай, НЕ метим
        const fields = utmFieldsForAd(h);
        for (const d of cDeals) {
          if (!dealEligibleForAd(d.createdAt, convInfo.firstMessageAt)) { skippedBeforeAd++; continue; } // сделка раньше переписки — органика, не метим
          eligible = true;
          if (d.utmSource && d.utmSource.trim()) { skippedHasUtm++; continue; } // не перезатираем
          if (!dryRun) {
            try { await adapter.updateDeal!(d.id, fields); }
            catch (e) { dealUpdateFailed = true; log.warn({ tenantId: t.id, dealId: d.id, err: (e as Error).message }, 'writeback: crm.deal.update упал'); continue; }
          }
          written++;
        }
      }
      // Контакт обработан → метим его переписки, чтобы крон их больше не брал: была подходящая
      // по дате сделка (записали или пропустили по уже стоящей метке). Подходящих нет — крон
      // повторит (сделка может появиться позже и тоже получит метку). В dryRun не метим.
      if (!dryRun && eligible) {
        await prisma.conversation.updateMany({ where: { id: { in: contactConvs.get(contactId)! } }, data: { bitrixUtmWrittenAt: now } });
      }
    }
    // Статус интеграции (ТЗ §3): живые запросы к Bitrix прошли — ok; падала запись сделки — error.
    if (!dryRun) {
      void reportIntegration(t.id, 'bitrix24',
        dealUpdateFailed ? { ok: false, error: 'запись UTM в сделку не прошла' } : { ok: true });
    }
  }
  const res: WritebackResult = { tenants: tenantsHit, scanned, written, skippedHasUtm, skippedUnknownAd, skippedBeforeAd, noDeal, dryRun };
  return res;
}

export function startBitrixUtmWritebackCron(): void {
  if (timer) return;
  log.info({ intervalMin: CRON_INTERVAL_MS / 60000 }, 'bitrix-utm-writeback cron started');
  setTimeout(() => {
    runBitrixUtmWriteback().then((r) => { beat('bitrix-utm-writeback', CRON_INTERVAL_MS); if (r.written > 0) log.info(r, 'bitrix-utm-writeback first run'); })
      .catch((e) => { beatFail('bitrix-utm-writeback', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'bitrix-utm-writeback first run failed'); });
  }, FIRST_DELAY_MS);
  timer = setInterval(() => {
    // Пульс для сторожа (ревью DevOps В3): 3 ошибки подряд или молчание дольше 2 интервалов → TG-алерт.
    runBitrixUtmWriteback().then((r) => { beat('bitrix-utm-writeback', CRON_INTERVAL_MS); if (r.written > 0) log.info(r, 'bitrix-utm-writeback tick'); })
      .catch((e) => { beatFail('bitrix-utm-writeback', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'bitrix-utm-writeback tick failed'); });
  }, CRON_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopBitrixUtmWritebackCron(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('bitrix-utm-writeback cron stopped');
}
