// Day-granular кеш метрик дашборда (таблица DailyMetric).
//   warmTenant(from,to) — наполняет кеш из дорогих внешних API (FB/TikTok insights, amo-воронки).
//   read*(from,to)      — читают из кеша и возвращают ТУ ЖЕ форму JSON, что live-эндпоинты,
//                         чтобы tenant-proxy.ts просто подменил источник, а дашборд не менялся.
// Любой диапазон = выборка дней + агрегация; прошлые дни неизменны → кешируются один раз.

import { prisma, base } from '../lib/prisma.ts';
import { getTenantContext } from '../lib/tenant-store.ts';
import { logger } from '../lib/logger.ts';
import { fetchInsights, classifyCampaigns } from './tenant-fb.ts';
import { fetchTiktokInsightsDaily } from './tenant-tiktok.ts';
import { runQuizFunnelDaily, type QuizAgg } from './tenant-quiz.ts';
import { runTiktokFunnelDaily, type TtAgg } from './tenant-tiktok-funnel.ts';
import { getFxRates } from '../jobs/fx-rate.ts';

const log = logger.child({ component: 'metric-cache' });

// Классы кампаний — снапшот (не привязан к дню). Храним одной строкой с фиксированной датой-меткой.
const CLASSES_DATE = new Date('1970-01-01T00:00:00Z');

const FB_FIELDS = [
  'ad_id', 'ad_name', 'adset_id', 'adset_name', 'campaign_id', 'campaign_name',
  'account_currency', // F5: валюта кабинета (ISO) — spend в ней; едет в metricsJson, читается на конверсии
  'spend', 'impressions', 'clicks', 'actions',
  'video_play_actions', 'video_thruplay_watched_actions',
  'video_p25_watched_actions', 'video_p50_watched_actions', 'video_p75_watched_actions', 'video_p100_watched_actions',
  // Подписки в Instagram от объявления (колонка «Подписки Insta»). Необязательное поле: при отказе
  // Meta fetchInsights повторит запрос без него (FB_OPTIONAL_INSIGHT_FIELDS в tenant-fb.ts).
  'instagram_profile_follow',
];

function dayOf(s: string): Date { return new Date(`${String(s).slice(0, 10)}T00:00:00Z`); }
function isoDay(d: Date): string { return d.toISOString().slice(0, 10); }

interface CacheRow { date: Date; source: string; adId: string; adsetId: string; campaignId: string; metricsJson: any; }

async function upsertRows(tenantId: string, rows: CacheRow[]): Promise<void> {
  for (const r of rows) {
    await prisma.dailyMetric.upsert({
      where: { uq_daily_metric: { tenantId, date: r.date, source: r.source, adId: r.adId, adsetId: r.adsetId, campaignId: r.campaignId } },
      update: { metricsJson: r.metricsJson, cachedAt: new Date() },
      create: { tenantId, date: r.date, source: r.source, adId: r.adId, adsetId: r.adsetId, campaignId: r.campaignId, metricsJson: r.metricsJson },
    }).catch((e) => log.warn({ tenantId, source: r.source, err: (e as Error).message }, 'upsert row failed'));
  }
}

/**
 * Атомарно переписать диапазон одного источника: deleteMany + createMany в ОДНОЙ транзакции.
 * Зачем:
 *  - Атомарность убирает окно частичного чтения: раньше между deleteMany и построчным upsert
 *    дашборд (hasCacheForSource → count>0) мог прочитать полупустой диапазон → заниженный spend/квалы.
 *  - createMany = 1 запрос вместо тысяч последовательных upsert (диапазон уже удалён → все строки новые).
 *  - Ошибка createMany откатывает deleteMany → прошлый кеш цел (лучше stale, чем пусто).
 */
async function replaceRange(tenantId: string, source: string, from: string, to: string, rows: CacheRow[]): Promise<void> {
  // Интерактивная транзакция на НЕрасширённом клиенте (base): warmTenant вызывается и из крана (без
  // tenant-контекста), и с клиентской «Обновить» (tenant-proxy → setTenantContext). На РАСШИРЕННОМ
  // prisma под контекстом каждая операция пере-заворачивается в свою base.$transaction → массив-форма
  // $transaction([...]) получила бы обычные Promise → сломанная атомарность/ошибка. Через base
  // расширение не срабатывает; RLS-контекст выставляем вручную (изоляция сохранена и под контекстом).
  // timeout с запасом: 90-дневное ad-level окно = тысячи строк в createMany.
  await base.$transaction(async (tx) => {
    const tenant = getTenantContext();
    if (tenant) await tx.$executeRaw`SELECT set_config('app.current_tenant', ${tenant}, true)`;
    await tx.dailyMetric.deleteMany({ where: { tenantId, source, date: { gte: dayOf(from), lte: dayOf(to) } } });
    await tx.dailyMetric.createMany({
      data: rows.map((r) => ({ tenantId, date: r.date, source: r.source, adId: r.adId, adsetId: r.adsetId, campaignId: r.campaignId, metricsJson: r.metricsJson })),
    });
  }, { timeout: 30_000, maxWait: 10_000 });
}

/**
 * Наполнить кеш за период. Каждый источник — в своём try, ошибка одного не роняет остальные.
 * `only` ограничивает набор источников (для крона: FB/TikTok — инкрементально, квалы amo/ttfunnel —
 * полным окном каждый цикл, т.к. статусы сделок мутируют и дни надо пересчитывать целиком).
 */
export async function warmTenant(tenantId: string, from: string, to: string, only?: string[]): Promise<{ counts: Record<string, number>; failed: string[] }> {
  const counts: Record<string, number> = { fb: 0, tiktok: 0, amo: 0, ttfunnel: 0, classes: 0 };
  // Какие источники упали. Каждый источник ловится отдельно (чтобы падение TikTok не уносило FB),
  // но раньше ошибка умирала в log.warn — наружу шёл «успех», и cache-refresh рапортовал failed:0
  // при полностью отсутствующих tiktok-тратах. Именно этот тихий отказ дал ошибке 40002 (окно >30
  // дней) жить незамеченной. Теперь список упавших источников поднимается к вызывающему.
  const failed: string[] = [];
  const want = (s: string) => !only || only.includes(s);

  // FB insights — уже per-day (time_increment=1, поле date_start в каждой строке).
  if (want('fb')) try {
    const fb = await fetchInsights(tenantId, { level: 'ad', dateFrom: from, dateTo: to, fields: FB_FIELDS });
    const rows: CacheRow[] = [];
    for (const r of fb) {
      const date = String(r.date_start || '').slice(0, 10);
      if (!date) continue;
      const { ad_id, adset_id, campaign_id, date_start, date_stop, ...metrics } = r;
      rows.push({ date: dayOf(date), source: 'fb', adId: String(ad_id || ''), adsetId: String(adset_id || ''), campaignId: String(campaign_id || ''), metricsJson: metrics });
    }
    // Диапазон переписываем целиком (delete → insert), как amo/ttfunnel: ключ строки включает
    // adsetId/campaignId, поэтому при переносе объявления между группами/кампаниями FB отдаёт
    // те же дни под новым родителем, а старая строка осталась бы навсегда → дабл-каунт spend/CPL.
    // ГАРД rows.length: fetchInsights возвращает [] БЕЗ исключения при пустом fbAdAccounts —
    // без гарда delete снёс бы всё окно, а insert ничего не вернул → молчаливый НОЛЬ FB.
    // Нет свежих данных → сохраняем старый кеш (лучше stale, чем ноль).
    if (rows.length) await replaceRange(tenantId, 'fb', from, to, rows);
    counts.fb = rows.length;
  } catch (e) { failed.push('fb'); log.warn({ tenantId, err: (e as Error).message }, 'fb warm failed'); }

  // TikTok insights — per-day (dimension stat_time_day).
  if (want('tiktok')) try {
    const tt = await fetchTiktokInsightsDaily(tenantId, from, to);
    const rows: CacheRow[] = tt.map((r: any) => {
      const { date, ad_id, adset_id, campaign_id, ...metrics } = r;
      return { date: dayOf(date), source: 'tiktok', adId: String(ad_id || ''), adsetId: String(adset_id || ''), campaignId: String(campaign_id || ''), metricsJson: metrics };
    });
    // delete → insert диапазона с гардом rows.length (как FB/amo): ключ строки включает
    // adset/campaign, при переносе объявления TikTok отдаёт те же дни под новым родителем →
    // upsert-only оставил бы старую строку → дабл-каунт spend. Пустой ответ → сохраняем старый кеш.
    if (rows.length) await replaceRange(tenantId, 'tiktok', from, to, rows);
    counts.tiktok = rows.length;
  } catch (e) { failed.push('tiktok'); log.warn({ tenantId, err: (e as Error).message }, 'tiktok warm failed'); }

  // Quiz→site (amo-лиды по ad_id), per-day. Диапазон переписываем целиком (delete → insert):
  // при перепривязке лида (UTM правили / объявление переименовали) старый ключ (день, adId)
  // иначе остался бы навсегда и лид считался бы дважды (дабл-каунт квалов кластера «Сайт»).
  if (want('amo')) try {
    const q = await runQuizFunnelDaily(tenantId, from, to);
    const rows: CacheRow[] = [];
    for (const [date, byAd] of Object.entries(q)) for (const [adId, agg] of Object.entries(byAd)) {
      rows.push({ date: dayOf(date), source: 'amo', adId, adsetId: '', campaignId: '', metricsJson: agg });
    }
    // ГАРД rows.length — как у fb/tiktok. runQuizFunnelDaily может вернуть [] БЕЗ исключения:
    // например, карта имён FB не поднялась (crm-leads.ts ловит ошибку и отдаёт пустые maps) —
    // тогда ни один лид не сматчится. Без гарда replaceRange (delete+insert) стёр бы всё окно и
    // дашборд показал бы нули квалов, хотя данные были. Лучше устаревшие, чем потерянные.
    if (rows.length) await replaceRange(tenantId, 'amo', from, to, rows);
    else log.warn({ tenantId, from, to }, 'amo warm вернул 0 строк — кеш НЕ трогаем (возможен сбой источника)');
    counts.amo = rows.length;
  } catch (e) { failed.push('amo'); log.warn({ tenantId, err: (e as Error).message }, 'quiz warm failed'); }

  // TikTok CRM (amo-лиды с utm_source=tiktok), per-day: кампании (полные итоги, adId='')
  // + ad-level разбивка (utm_content=TikTok ad_id). Диапазон переписываем целиком (delete →
  // insert), иначе исчезнувшие ключи (лид перебит на другое объявление/день) остались бы stale.
  if (want('ttfunnel')) try {
    const tf = await runTiktokFunnelDaily(tenantId, from, to);
    const rows: CacheRow[] = [];
    for (const [date, res] of Object.entries(tf)) {
      for (const [camp, agg] of Object.entries(res.campaigns)) {
        rows.push({ date: dayOf(date), source: 'ttfunnel', adId: '', adsetId: '', campaignId: camp, metricsJson: agg });
      }
      for (const [adId, agg] of Object.entries(res.byAd)) {
        rows.push({ date: dayOf(date), source: 'ttfunnel', adId, adsetId: '', campaignId: agg.campaign, metricsJson: agg });
      }
    }
    if (rows.length) await replaceRange(tenantId, 'ttfunnel', from, to, rows);
    else log.warn({ tenantId, from, to }, 'ttfunnel warm вернул 0 строк — кеш НЕ трогаем (возможен сбой источника)');
    counts.ttfunnel = rows.length;
  } catch (e) { failed.push('ttfunnel'); log.warn({ tenantId, err: (e as Error).message }, 'ttfunnel warm failed'); }

  // Классы кампаний — снапшот одной строкой.
  if (want('classes')) try {
    const classes = await classifyCampaigns(tenantId);
    await upsertRows(tenantId, [{ date: CLASSES_DATE, source: 'classes', adId: '', adsetId: '', campaignId: '', metricsJson: classes }]);
    counts.classes = Object.keys(classes).length;
  } catch (e) { failed.push('classes'); log.warn({ tenantId, err: (e as Error).message }, 'classes warm failed'); }

  log.info({ tenantId, from, to, ...counts, ...(failed.length ? { failed } : {}) }, 'cache warmed');
  return { counts, failed };
}

// --- ЧТЕНИЕ (форма как у live-эндпоинтов) ---

// Конверсия трат по курсу ДНЯ И ВАЛЮТЕ КАБИНЕТА (F5): spend_kzt = spend × fx_rate[валюта][date].
// Дашборд суммирует spend_kzt (курс дня), а не умножает период на один текущий курс. Валюта берётся
// из metricsJson (account_currency у FB, currency у TikTok); дефолт 'USD' — совместимость со старыми
// строками кеша (до re-warm), где валюты нет: воспроизводит прежнюю USD→KZT математику 1:1.
export async function readFbInsights(tenantId: string, from: string, to: string): Promise<any[]> {
  const rows = await prisma.dailyMetric.findMany({ where: { tenantId, source: 'fb', date: { gte: dayOf(from), lte: dayOf(to) } } });
  const fx = await getFxRates(from, to);
  return rows.map((r) => {
    const m = r.metricsJson as Record<string, unknown>;
    const cur = String(m.account_currency || 'USD').toUpperCase();
    const rate = fx.get(isoDay(r.date))?.get(cur);
    const spend_kzt = rate != null ? (Number(m.spend) || 0) * rate : undefined;
    return { ad_id: r.adId, adset_id: r.adsetId, campaign_id: r.campaignId, date_start: isoDay(r.date), ...m, ...(spend_kzt != null ? { spend_kzt } : {}) };
  });
}

export async function readTiktokInsights(tenantId: string, from: string, to: string): Promise<any[]> {
  const rows = await prisma.dailyMetric.findMany({ where: { tenantId, source: 'tiktok', date: { gte: dayOf(from), lte: dayOf(to) } } });
  const fx = await getFxRates(from, to);
  return rows.map((r) => {
    const m = r.metricsJson as Record<string, unknown>;
    const cur = String(m.currency || 'USD').toUpperCase();
    const rate = fx.get(isoDay(r.date))?.get(cur);
    const spend_kzt = rate != null ? (Number(m.spend) || 0) * rate : undefined;
    return { ad_id: r.adId, adset_id: r.adsetId, campaign_id: r.campaignId, ...m, ...(spend_kzt != null ? { spend_kzt } : {}) };
  });
}

export async function readQuizFunnel(tenantId: string, from: string, to: string): Promise<Record<string, QuizAgg>> {
  const rows = await prisma.dailyMetric.findMany({ where: { tenantId, source: 'amo', date: { gte: dayOf(from), lte: dayOf(to) } } });
  const acc: Record<string, QuizAgg> = {};
  for (const r of rows) {
    const m = r.metricsJson as unknown as QuizAgg;
    const a = (acc[r.adId] ||= { leads: 0, qualified: 0, sales: 0, revenue: 0 });
    a.leads += m.leads || 0; a.qualified += m.qualified || 0; a.sales += m.sales || 0; a.revenue += m.revenue || 0;
  }
  return acc;
}

// Кампании (adId='') — полные итоги; byAd (adId!='') — разбивка по объявлениям.
// НЕ суммировать вместе: ad-строки уже входят в кампанию (дабл-каунт).
export async function readTiktokFunnel(tenantId: string, from: string, to: string): Promise<{ campaigns: Record<string, TtAgg>; byAd: Record<string, TtAgg & { campaign: string }> }> {
  const rows = await prisma.dailyMetric.findMany({ where: { tenantId, source: 'ttfunnel', date: { gte: dayOf(from), lte: dayOf(to) } } });
  const campaigns: Record<string, TtAgg> = {};
  const byAd: Record<string, TtAgg & { campaign: string }> = {};
  for (const r of rows) {
    const m = r.metricsJson as unknown as TtAgg;
    const a = r.adId
      ? (byAd[r.adId] ||= { leads: 0, qualified: 0, sales: 0, revenue: 0, campaign: r.campaignId })
      : (campaigns[r.campaignId] ||= { leads: 0, qualified: 0, sales: 0, revenue: 0 });
    a.leads += m.leads || 0; a.qualified += m.qualified || 0; a.sales += m.sales || 0; a.revenue += m.revenue || 0;
  }
  return { campaigns, byAd };
}

export async function readCampaignClasses(tenantId: string): Promise<Record<string, string>> {
  const row = await prisma.dailyMetric.findFirst({ where: { tenantId, source: 'classes' }, orderBy: { cachedAt: 'desc' } });
  return (row?.metricsJson as Record<string, string>) || {};
}

// Окно, которое cron держит прогретым целиком (см. FULL_DAYS в jobs/cache-refresh.ts).
const WARM_WINDOW_DAYS = 90;

/** Есть ли в кеше строки КОНКРЕТНОГО источника за период. Гейт cache-first — по своему источнику,
 *  иначе при частичном варме (упал amo, но прогрелся fb) эндпоинт отдал бы квал=0 вместо live.
 *  Плюс: если период выходит за прогретое окно [сегодня-90 … сегодня] — уходим в live, чтобы не
 *  отдать неполный кеш (ранние дни вне окна не закешированы → молчаливый недосчёт). */
export async function hasCacheForSource(tenantId: string, source: string, from: string, to: string): Promise<boolean> {
  const windowStart = new Date();
  windowStart.setUTCDate(windowStart.getUTCDate() - WARM_WINDOW_DAYS);
  windowStart.setUTCHours(0, 0, 0, 0);
  if (dayOf(from) < windowStart) return false; // период старше прогретого окна → live (полные данные)
  const n = await prisma.dailyMetric.count({ where: { tenantId, source, date: { gte: dayOf(from), lte: dayOf(to) } } });
  return n > 0;
}
