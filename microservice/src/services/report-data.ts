// Сбор данных для ЕЖЕДНЕВНОГО отчёта РОПу. Все цифры лидов/квалов — из crm_leads (= amoCRM 1:1,
// тот же источник, что дашборд; у Altegio — countAltegioLeads, тоже как дашборд): пришло / квал / в работе / не дошли до квала + разбивка по каналам
// + топ-объявлений по квалам (adName + ссылка на креатив). Тренд — к тому же периоду неделю назад.
// Расход — из FB/TikTok insights (кеш). Окна периода — календарные дни Almaty (UTC+5, без DST).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { readFbInsights, readTiktokInsights, readCampaignClasses, warmTenant } from './metric-cache.ts';
import { fetchAdCreatives } from './tenant-fb.ts';
import { amoBanned } from '../lib/amo-throttle.ts';
import { countCrmLeads, type CrmSource } from './crm-leads.ts';
import { countAltegioLeads } from './altegio-funnel.ts';
import { analyticsSinceOf } from './analytics-since.ts';

const log = logger.child({ component: 'report-data' });
const DAY = 86_400_000;
const ALMATY_OFFSET_MS = 5 * 3600 * 1000; // UTC+5

export type ReportKind = 'daily' | 'weekly' | 'monthly';

export interface ReportWindow {
  kind: ReportKind;
  fromStr: string; // YYYY-MM-DD (календарный день Almaty)
  toStr: string;
  start: Date;     // Almaty-полночь начала (включительно)
  end: Date;       // Almaty-полночь конца (исключительно)
}

export interface TopAd { name: string; quals: number; url: string | null }
export interface ChannelRow { key: CrmSource; label: string; leads: number; quals: number; pct: number }
export interface ReportData {
  total: number;             // пришло заявок
  qualified: number;         // квал
  qualPct: number;           // % квала
  sales: number;             // продажи (закрыто за период)
  inWork: number;            // в работе (не-квал, ещё открыты)
  notReachedQual: number;    // не дошли до квала (не-квал, закрыты как «не реализовано»)
  channels: ChannelRow[];    // по каналам (whatsapp / facebook / untagged / tiktok)
  topAds: TopAd[];           // топ-объявлений по квалам (adName + ссылка)
  trend: { leadsDeltaPct: number; qualPctPrev: number; qualPctCur: number } | null; // к прошлому периоду
  spendKzt: number;          // расход
  cplLead: number;           // цена заявки
  cplQual: number;           // цена квала
  crmStale: boolean;         // amoCRM недоступна (403-бан/warm упал) → квалы не обновлялись
  /** Воронка салона (Altegio): qualified = записались, sales = пришли — как на дашборде. */
  salon?: { awaiting: number; noShow: number; cancelled: number; visits: number; revenue: number };
  /** «Начало аналитики» (YYYY-MM-DD): период раньше неё отчёт помечает неполным, как дашборд. */
  analyticsSince?: string | null;
}

// --- Окна ---
function almatyTodayMidnight(): Date {
  const a = new Date(Date.now() + ALMATY_OFFSET_MS);
  return new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate(), -5, 0, 0));
}
function dstr(midnight: Date): string {
  return new Date(midnight.getTime() + ALMATY_OFFSET_MS).toISOString().slice(0, 10);
}
function shiftDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function resolveWindow(kind: ReportKind): ReportWindow {
  const todayMid = almatyTodayMidnight();
  if (kind === 'daily') {
    const start = new Date(todayMid.getTime() - DAY);
    return { kind, start, end: todayMid, fromStr: dstr(start), toStr: dstr(start) };
  }
  if (kind === 'weekly') {
    const start = new Date(todayMid.getTime() - 7 * DAY);
    return { kind, start, end: todayMid, fromStr: dstr(start), toStr: dstr(new Date(todayMid.getTime() - DAY)) };
  }
  // monthly — прошлый календарный месяц
  const a = new Date(Date.now() + ALMATY_OFFSET_MS);
  const firstThis = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), 1, -5, 0, 0));
  const firstPrev = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() - 1, 1, -5, 0, 0));
  return { kind, start: firstPrev, end: firstThis, fromStr: dstr(firstPrev), toStr: dstr(new Date(firstThis.getTime() - DAY)) };
}

/** Окно того же типа периодом назад — для тренда. daily/weekly → −7 дней; monthly → прошлый месяц. */
function prevWindow(win: ReportWindow): { fromStr: string; toStr: string } {
  if (win.kind === 'monthly') {
    const [y, m] = win.fromStr.split('-').map(Number);
    const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
    return { fromStr: `${py}-${String(pm).padStart(2, '0')}-01`, toStr: shiftDays(win.fromStr, -1) };
  }
  return { fromStr: shiftDays(win.fromStr, -7), toStr: shiftDays(win.toStr, -7) };
}

// --- Сбор ---
async function collectSpend(tenantId: string, win: ReportWindow): Promise<{ fbSite: number; whatsapp: number; tiktok: number; other: number }> {
  const [fb, tt, classes] = await Promise.all([
    readFbInsights(tenantId, win.fromStr, win.toStr),
    readTiktokInsights(tenantId, win.fromStr, win.toStr),
    readCampaignClasses(tenantId),
  ]);
  let fbSite = 0, whatsapp = 0, other = 0;
  for (const r of fb) {
    const kzt = Number((r as any).spend_kzt ?? 0);
    const cls = classes[String((r as any).campaign_id)] ?? 'other';
    if (cls === 'whatsapp') whatsapp += kzt;
    else if (cls === 'site') fbSite += kzt;
    else other += kzt;
  }
  const tiktok = tt.reduce((s, r) => s + Number((r as any).spend_kzt ?? 0), 0);
  return { fbSite, whatsapp, tiktok, other };
}

// Стабильная ссылка на FB-объявление: permalink видео → пост Страницы из storyId (PAGEID_POSTID).
function fbAdLink(cr: any): string | null {
  if (!cr) return null;
  if (cr.videoPermalink) return cr.videoPermalink;
  if (cr.storyId) return 'https://www.facebook.com/' + String(cr.storyId).replace('_', '/posts/');
  return null;
}

const pct = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/** Топ-объявлений по квалам за период: adName (с CTWA-рекламы, иначе имя из FB-insights) + ссылка на креатив. */
async function topAdsByQuals(
  tenantId: string,
  byAd: Record<string, { qualified: number }>,
  fbNameById: Map<string, string>,
  n = 3,
): Promise<TopAd[]> {
  const entries = Object.entries(byAd)
    .filter(([, v]) => (v.qualified || 0) > 0)
    .sort((a, b) => (b[1].qualified || 0) - (a[1].qualified || 0))
    .slice(0, n);
  if (!entries.length) return [];
  const adIds = entries.map(([id]) => id);
  // adName: то, что приходит с CTWA-рекламы (conversations.source_ad_name).
  const convs = await prisma.conversation.findMany({
    where: { tenantId, sourceAdId: { in: adIds } },
    select: { sourceAdId: true, sourceAdName: true },
  });
  const nameByAd = new Map<string, string>();
  for (const c of convs) if (c.sourceAdId && c.sourceAdName && !nameByAd.has(c.sourceAdId)) nameByAd.set(c.sourceAdId, c.sourceAdName);
  const creatives = await fetchAdCreatives(tenantId, adIds).catch(() => ({} as Record<string, any>));
  return entries.map(([id, v]) => ({
    name: nameByAd.get(id) || fbNameById.get(id) || id, // CTWA-имя → FB-имя → ad_id
    quals: v.qualified || 0,
    url: fbAdLink(creatives[id]),
  }));
}

const CHANNELS: { key: CrmSource; label: string }[] = [
  { key: 'whatsapp', label: 'WhatsApp-реклама' },
  { key: 'facebook', label: 'Facebook-сайт' },
  { key: 'untagged', label: 'Прочие (без метки)' },
  { key: 'tiktok', label: 'TikTok' },
];

export async function collectReport(tenantId: string, win: ReportWindow): Promise<ReportData> {
  // Best-effort прогрев кеша перед чтением (свежесть + совпадение с дашбордом). Ловим провал:
  // если amo под баном, квалы не обновятся — отметим, чтобы отчёт показал это, а не мнимый «0».
  let warmFailed = false;
  // Altegio: заявки считает та же функция, что дашборд (заявка = рекламная WhatsApp-переписка). Без
  // этой ветки отчёт читал amo-таблицу и слал Luma «пришло 0 · квал 0» при расходе 47 997 ₸.
  // amo/TikTok-воронок у салона нет — прогреваем только расход.
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, crmType: true, analyticsSince: true } });
  const isSalon = tenant?.crmType === 'altegio';
  await warmTenant(tenantId, win.fromStr, win.toStr, isSalon ? ['fb', 'classes'] : undefined).catch((e) => { warmFailed = true; log.warn({ tenantId, err: (e as Error).message }, 'warm before report failed'); });
  const leadsOf = (from: string, to: string) => (isSalon ? countAltegioLeads(tenantId, from, to) : countCrmLeads(tenantId, from, to));

  const prev = prevWindow(win);
  const [spend, crm, crmPrev, fbInsights] = await Promise.all([
    collectSpend(tenantId, win),
    leadsOf(win.fromStr, win.toStr),
    leadsOf(prev.fromStr, prev.toStr),
    readFbInsights(tenantId, win.fromStr, win.toStr),
  ]);

  // ad_id → имя из FB-insights (фолбэк для FB-сайт объявлений, у которых нет CTWA-переписки).
  const fbNameById = new Map<string, string>();
  for (const r of fbInsights) {
    const id = String((r as any).ad_id || ''); const nm = (r as any).ad_name;
    if (id && nm && !fbNameById.has(id)) fbNameById.set(id, nm);
  }
  const topAds = await topAdsByQuals(tenantId, crm.byAd, fbNameById, 3);

  const channels: ChannelRow[] = CHANNELS.map(({ key, label }) => {
    const s = crm.bySource[key] || { leads: 0, qualified: 0, won: 0, revenue: 0 };
    return { key, label, leads: s.leads, quals: s.qualified, pct: pct(s.qualified, s.leads) };
  });

  const spendKzt = spend.fbSite + spend.whatsapp + spend.tiktok + spend.other;
  const trend = crmPrev.total > 0
    ? {
        leadsDeltaPct: Math.round(((crm.total - crmPrev.total) / crmPrev.total) * 100),
        qualPctPrev: pct(crmPrev.qualified, crmPrev.total),
        qualPctCur: pct(crm.qualified, crm.total),
      }
    : null;

  const crmStale = !isSalon && (warmFailed || amoBanned().banned);
  return {
    total: crm.total,
    qualified: crm.qualified,
    qualPct: pct(crm.qualified, crm.total),
    sales: crm.won,
    inWork: crm.inWork,
    notReachedQual: crm.notReachedQual,
    channels,
    topAds,
    trend,
    spendKzt,
    cplLead: crm.total ? Math.round(spendKzt / crm.total) : 0,
    cplQual: crm.qualified ? Math.round(spendKzt / crm.qualified) : 0,
    crmStale,
    analyticsSince: tenant ? await analyticsSinceOf(tenant) : null,
    salon: 'vocab' in crm
      ? { awaiting: crm.awaiting, noShow: crm.noShow, cancelled: crm.cancelled, visits: crm.visits, revenue: crm.revenue }
      : undefined,
  };
}
