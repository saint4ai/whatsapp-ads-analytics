// Квиз-attribution: читаем UTM из полей сделок Amo → матчим на креатив по именам
// (utm_campaign=campaign.name, utm_term=adset.name, utm_content=ad.name) → агрегируем
// лиды/квал/продажи/выручку по ad_id для кластера «Сайт» дашборда.
//
// Универсально: UTM читаем по field_code (UTM_CAMPAIGN/UTM_TERM/UTM_CONTENT), не по id.
// Квал = текущий этап сделки на уровне «выбранного квал-этапа и дальше» (по sort), кроме отказа.

import { logger } from '../lib/logger.ts';
import { getTenantAmoClient } from './tenant-amo.ts';
import { fetchAdNameMap } from './tenant-fb.ts';
import { loadPipeCfg, fetchEverQual, judgeLead, forEachAmoLead, type QualCtx } from './amo-qual.ts';
import { extractUtmMap, normName } from '../lib/utm.ts';
import { almatyWindowTs, almatyDayString } from '../lib/date-window.ts';

const log = logger.child({ component: 'tenant-quiz' });

export interface QuizAgg { leads: number; qualified: number; sales: number; revenue: number; }

export async function runQuizFunnel(tenantId: string, from: string, to: string): Promise<Record<string, QuizAgg>> {
  const maps = await fetchAdNameMap(tenantId);
  const client = await getTenantAmoClient(tenantId);

  // Конфиг этапов + «был квал» по истории событий (правило заказчика — см. amo-qual.ts).
  const cfg = await loadPipeCfg(tenantId, client);
  const { fromTs, toTs } = almatyWindowTs(from, to); // окно по календарному дню Almaty (как countCrmLeads)
  const ctx: QualCtx = { ...cfg, everQual: await fetchEverQual(tenantId, client, fromTs, cfg) };
  const norm = normName;
  const acc: Record<string, QuizAgg> = {};
  const bump = (adId: string) => (acc[adId] ||= { leads: 0, qualified: 0, sales: 0, revenue: 0 });

  let matched = 0, scanned = 0;
  await forEachAmoLead(client, fromTs, toTs, (l) => {
    scanned++;
    const cf = extractUtmMap(l);
    const campaign = norm(cf.UTM_CAMPAIGN), term = norm(cf.UTM_TERM), content = norm(cf.UTM_CONTENT);
    if (!content && !campaign) return;
    const adId = maps.triple[`${campaign}||${term}||${content}`] || maps.pair[`${campaign}||${content}`] || maps.single[content];
    if (!adId) return;
    matched++;
    const a = bump(adId);
    a.leads++;
    const { isQual, isWon } = judgeLead(l, ctx);
    if (isQual) a.qualified++;
    if (isWon) { a.sales++; a.revenue += Number(l.price) || 0; }
  });
  log.info({ tenantId, from, to, scanned, matched, ads: Object.keys(acc).length }, 'quiz funnel');
  return acc;
}

/**
 * То же, что runQuizFunnel, но с разбивкой по дню создания сделки (created_at) —
 * для day-granular кеша. Возвращает { 'YYYY-MM-DD': { ad_id: QuizAgg } }.
 * Квал/продажи считаются по ТЕКУЩЕМУ статусу сделки, привязываются ко дню создания
 * (как в live-версии: сумма по дням периода == runQuizFunnel за тот же период).
 */
export async function runQuizFunnelDaily(tenantId: string, from: string, to: string): Promise<Record<string, Record<string, QuizAgg>>> {
  const maps = await fetchAdNameMap(tenantId);
  const client = await getTenantAmoClient(tenantId);

  const cfg = await loadPipeCfg(tenantId, client);
  const { fromTs, toTs } = almatyWindowTs(from, to); // окно по календарному дню Almaty (как countCrmLeads)
  const ctx: QualCtx = { ...cfg, everQual: await fetchEverQual(tenantId, client, fromTs, cfg) };
  const norm = normName;
  const byDay: Record<string, Record<string, QuizAgg>> = {};
  const bump = (day: string, adId: string) => {
    (byDay[day] ||= {});
    return (byDay[day][adId] ||= { leads: 0, qualified: 0, sales: 0, revenue: 0 });
  };

  await forEachAmoLead(client, fromTs, toTs, (l) => {
    const cf = extractUtmMap(l);
    const campaign = norm(cf.UTM_CAMPAIGN), term = norm(cf.UTM_TERM), content = norm(cf.UTM_CONTENT);
    if (!content && !campaign) return;
    const adId = maps.triple[`${campaign}||${term}||${content}`] || maps.pair[`${campaign}||${content}`] || maps.single[content];
    if (!adId) return;
    const day = almatyDayString(Number(l.created_at) || 0); // календарный день Almaty (совпадает с CRM-счётом)
    const a = bump(day, adId);
    a.leads++;
    const { isQual, isWon } = judgeLead(l, ctx);
    if (isQual) a.qualified++;
    if (isWon) { a.sales++; a.revenue += Number(l.price) || 0; }
  });
  return byDay;
}
