// Общие для amo и Bitrix куски «паритета с Altegio»: сверка с CRM (crmSummary), разрез по воронкам
// (byPipeline), причины провала (lostReasons) и числа плиток. Чистые функции без БД и без CRM:
// обе ветки (countCrmLeads — amo, countBitrixLeads — Bitrix) кормят их своими агрегатами и отдают
// ответ в ОДНОМ формате. Вердикт по сделке здесь не считается: он приходит готовым (AGENTS §4).

export interface CrmSummarySrc { deals: number; qualified: number; won: number; revenue: number }
export type CrmSummarySource = 'whatsapp' | 'site' | 'tiktok' | 'untagged';
export interface CrmSummary {
  total: CrmSummarySrc;
  sources: Record<CrmSummarySource, CrmSummarySrc>;
}
export interface CrmPipelineCut { id: string; name: string; leads: number; qualified: number; won: number; revenue: number }
export interface CrmLostReason { name: string; count: number; share: number }
export interface CrmTiles {
  avgCheck: number | null; // выручка ÷ продажи (null — продаж нет)
  qualRate: number | null; // квалы ÷ заявки, доля 0..1 (null — заявок нет)
  inWork: number;          // открытые сделки без квала
  lost: number;            // закрыты отказом без квала
  adDeals: number;         // рекламные сделки периода (все, кроме «без метки»)
  allDeals: number;        // все сделки CRM периода (знаменатель доли рекламы)
  adShare: number | null;  // adDeals ÷ allDeals, доля 0..1 (null — сделок нет)
}

export const emptySrc = (): CrmSummarySrc => ({ deals: 0, qualified: 0, won: 0, revenue: 0 });

/** Пустая «Сверка с CRM»: накапливается по источникам, total достраивается в finishSummary. */
export function emptySummary(): CrmSummary {
  return { total: emptySrc(), sources: { whatsapp: emptySrc(), site: emptySrc(), tiktok: emptySrc(), untagged: emptySrc() } };
}

/** total = Σ источников. Считаем суммой, а не вторым счётчиком: «Σ источников = всего» тогда держится
 *  по построению и не может разойтись с разбивкой. */
export function finishSummary(s: CrmSummary): CrmSummary {
  const t = emptySrc();
  for (const src of Object.values(s.sources)) {
    t.deals += src.deals; t.qualified += src.qualified; t.won += src.won; t.revenue += src.revenue;
  }
  s.total = t;
  return s;
}

/** Доли (сумма ровно 1) методом наибольших остатков: независимое округление дало бы 0.9999/1.0001. */
export function sharesOf(counts: number[], scale = 10000): number[] {
  const sum = counts.reduce((s, c) => s + c, 0);
  if (!sum) return counts.map(() => 0);
  const raw = counts.map((c) => (c / sum) * scale);
  const out = raw.map(Math.floor);
  let rest = scale - out.reduce((s, v) => s + v, 0);
  raw.map((v, i) => ({ i, r: v - Math.floor(v) })).sort((a, b) => b.r - a.r || a.i - b.i)
    .forEach(({ i }) => { if (rest-- > 0) out[i]++; });
  return out.map((v) => v / scale);
}

/** Причины провала: по убыванию количества, у каждой доля. Σ share === 1. */
export function lostReasonsOf(counts: Record<string, number>): CrmLostReason[] {
  const rows = Object.entries(counts).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  const shares = sharesOf(rows.map((r) => r.count));
  return rows.map((r, i) => ({ ...r, share: shares[i] }));
}

/** Разрез по воронкам. «С данными» = есть заявки или продажи. Одна воронка повторяет глобальные
 *  цифры и информации не несёт, поэтому меньше двух → пустой список. */
export function pipelineCutOf(
  byPipe: Record<string, { leads: number; qualified: number; won: number; revenue: number }>,
  nameOf: (id: string) => string | undefined,
): CrmPipelineCut[] {
  const cut = Object.entries(byPipe)
    .filter(([, v]) => v.leads > 0 || v.won > 0)
    .map(([id, v]) => ({ id, name: nameOf(id) || id, ...v }))
    .sort((a, b) => b.leads - a.leads || b.revenue - a.revenue);
  return cut.length >= 2 ? cut : [];
}

/** Числа плиток CRM. Заявки/квалы/продажи/выручка — те же, что в KPI дашборда; доля рекламы —
 *  по «Сверке с CRM» (там все сделки периода, а не только рекламные). adDealsOverride — своё
 *  число рекламных сделок от вызывающего (bitrix-путь): корзина «site» сверки — не реклама,
 *  заявки с форм сайта без UTM в неё уезжают, но рекламой не считаются. */
export function tilesOf(
  k: { total: number; qualified: number; won: number; revenue: number; inWork: number; notReachedQual: number },
  summary: CrmSummary,
  adDealsOverride?: number,
): CrmTiles {
  const allDeals = summary.total.deals;
  const adDeals = adDealsOverride ?? allDeals - summary.sources.untagged.deals;
  return {
    avgCheck: k.won ? k.revenue / k.won : null,
    qualRate: k.total ? k.qualified / k.total : null,
    inWork: k.inWork,
    lost: k.notReachedQual,
    adDeals,
    allDeals,
    adShare: allDeals ? adDeals / allDeals : null,
  };
}

/** Курс «валюта → KZT» на день. null — курса нет (валюта вне ленты НБК): вызывающий решает, что делать. */
export function kztRate(fx: Map<string, Map<string, number>>, day: string, currency: string | undefined | null): number | null {
  const cur = String(currency || 'KZT').toUpperCase();
  if (cur === 'KZT') return 1;
  return fx.get(day)?.get(cur) ?? null;
}
