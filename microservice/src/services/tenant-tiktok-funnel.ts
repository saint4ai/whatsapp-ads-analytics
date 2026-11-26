// TikTok CRM-атрибуция: сделки Amo с utm_source=tiktok → лиды/квал/продажи/выручка.
// Два уровня:
//   campaigns — по utm_campaign (имя TikTok-кампании), ПОЛНЫЕ итоги (как раньше) —
//               старые копии шаблона дашборда читают их без изменений и без дабл-каунта.
//   byAd      — разбивка по объявлению: utm_content теперь передаёт TikTok ad_id (цифры).
//               Новый дашборд вешает эти лиды на конкретное объявление, а на кампанию —
//               только ОСТАТОК (campaigns − сумма byAd этой кампании).
// Квал-логика общая с tenant-quiz.ts (amo-qual.ts): «был квал — значит квал» (история событий).

import { logger } from '../lib/logger.ts';
import { getTenantAmoClient } from './tenant-amo.ts';
import { loadPipeCfg, fetchEverQual, judgeLead, forEachAmoLead, type QualCtx } from './amo-qual.ts';
import { extractUtmMap, normName } from '../lib/utm.ts';
import { almatyWindowTs, almatyDayString } from '../lib/date-window.ts';

const log = logger.child({ component: 'tenant-tiktok-funnel' });

export interface TtAgg { leads: number; qualified: number; sales: number; revenue: number; }
export interface TtAdAgg extends TtAgg { campaign: string; }
export interface TtFunnelResult { campaigns: Record<string, TtAgg>; byAd: Record<string, TtAdAgg>; }

const norm = normName;
const blank = (): TtAgg => ({ leads: 0, qualified: 0, sales: 0, revenue: 0 });

function readUtm(l: any): Record<string, string> {
  return extractUtmMap(l); // field_code UTM_* → field_name utm_* → URL-транзит
}

/** utm_content у TikTok-ссылок = числовой ad_id; всё прочее (пусто/макрос/имя) → campaign-level. */
function ttAdId(content: string): string {
  return /^\d{6,}$/.test(content) ? content : '';
}

/** Агрегат TikTok-лидов из CRM за период: campaigns (полные итоги) + byAd (разбивка). */
export async function runTiktokFunnel(tenantId: string, from: string, to: string): Promise<TtFunnelResult> {
  const client = await getTenantAmoClient(tenantId);
  const cfg = await loadPipeCfg(tenantId, client);
  const { fromTs, toTs } = almatyWindowTs(from, to); // окно по календарному дню Almaty (как countCrmLeads)
  const ctx: QualCtx = { ...cfg, everQual: await fetchEverQual(tenantId, client, fromTs, cfg) };

  const campaigns: Record<string, TtAgg> = {};
  const byAd: Record<string, TtAdAgg> = {};
  let scanned = 0, matched = 0;

  await forEachAmoLead(client, fromTs, toTs, (l) => {
    scanned++;
    const cf = readUtm(l);
    if (!/tiktok/.test(norm(cf.UTM_SOURCE))) return;
    const campaign = norm(cf.UTM_CAMPAIGN);
    if (!campaign) return;
    matched++;
    const { isQual, isWon } = judgeLead(l, ctx);
    const price = Number(l.price) || 0;
    const c = (campaigns[campaign] ||= blank());
    c.leads++; if (isQual) c.qualified++; if (isWon) { c.sales++; c.revenue += price; }
    const adId = ttAdId(norm(cf.UTM_CONTENT));
    if (adId) {
      const a = (byAd[adId] ||= { ...blank(), campaign });
      a.leads++; if (isQual) a.qualified++; if (isWon) { a.sales++; a.revenue += price; }
    }
  });
  log.info({ tenantId, from, to, scanned, matched, campaigns: Object.keys(campaigns).length, ads: Object.keys(byAd).length }, 'tiktok funnel');
  return { campaigns, byAd };
}

/**
 * То же, но с разбивкой по дню создания сделки — для day-granular кеша.
 * Возвращает { 'YYYY-MM-DD': TtFunnelResult }. Сумма по дням == runTiktokFunnel за период.
 */
export async function runTiktokFunnelDaily(tenantId: string, from: string, to: string): Promise<Record<string, TtFunnelResult>> {
  const client = await getTenantAmoClient(tenantId);
  const cfg = await loadPipeCfg(tenantId, client);
  const { fromTs, toTs } = almatyWindowTs(from, to); // окно по календарному дню Almaty (как countCrmLeads)
  const ctx: QualCtx = { ...cfg, everQual: await fetchEverQual(tenantId, client, fromTs, cfg) };

  const byDay: Record<string, TtFunnelResult> = {};

  await forEachAmoLead(client, fromTs, toTs, (l) => {
    const cf = readUtm(l);
    if (!/tiktok/.test(norm(cf.UTM_SOURCE))) return;
    const campaign = norm(cf.UTM_CAMPAIGN);
    if (!campaign) return;
    const day = almatyDayString(Number(l.created_at) || 0); // календарный день Almaty (совпадает с CRM-счётом)
    const d = (byDay[day] ||= { campaigns: {}, byAd: {} });
    const { isQual, isWon } = judgeLead(l, ctx);
    const price = Number(l.price) || 0;
    const c = (d.campaigns[campaign] ||= blank());
    c.leads++; if (isQual) c.qualified++; if (isWon) { c.sales++; c.revenue += price; }
    const adId = ttAdId(norm(cf.UTM_CONTENT));
    if (adId) {
      const a = (d.byAd[adId] ||= { ...blank(), campaign });
      a.leads++; if (isQual) a.qualified++; if (isWon) { a.sales++; a.revenue += price; }
    }
  });
  return byDay;
}
