// CRM-заявки: построчное зеркало сделок amoCRM (таблица crm_leads), чтобы «Лиды» на
// дашборде считались по ФАКТУ попадания в CRM, а не по счётчикам Facebook.
//   syncCrmLeads(from,to)  — скан всех сделок Amo за период → upsert в crm_leads (крон/бэкфилл).
//   countCrmLeads(from,to) — агрегат для дашборда: { total, bySource, byAd }.
//   deriveSource(...)      — источник заявки: tiktok | site (UTM→объявление) | whatsapp (CTWA) | untagged.
//
// Атрибуция переиспользует существующую логику: UTM-разбор как в tenant-quiz, карта имён
// объявлений fetchAdNameMap, вердикт квала judgeLead. WhatsApp-CTWA берём по amoLeadId из
// уже связанных переписок (conversations.source_ad_id) — телефон из скана не нужен.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { getTenantAmoClient, getAccountCurrency } from './tenant-amo.ts';
import { fetchAdNameMap } from './tenant-fb.ts';
import { extractUtmMap, normName } from '../lib/utm.ts';
import { normalizePhone } from '../lib/phone.ts';
import { almatyDayRange, almatyWindowTs, almatyDayString } from '../lib/date-window.ts';
import { getFxRates } from '../jobs/fx-rate.ts';
import { loadPipeCfg, fetchEverQual, judgeLead, forEachAmoLead, type QualCtx } from './amo-qual.ts';
import { emptySummary, finishSummary, lostReasonsOf, pipelineCutOf, tilesOf, type CrmSummary, type CrmPipelineCut, type CrmLostReason, type CrmTiles } from './crm-parity.ts';

const log = logger.child({ component: 'crm-leads' });

type AdMaps = { triple: Record<string, string>; pair: Record<string, string>; single: Record<string, string> };
export type CrmSource = 'whatsapp' | 'facebook' | 'tiktok' | 'untagged';

// Формат «Сверки с CRM» / byPipeline / lostReasons / tiles общий для amo и Bitrix — см. crm-parity.ts.
// Источник в crmSummary — 'site' (заявка с UTM, у amo это бакет facebook): ТЗ клиента называет его «сайт».

const norm = normName;
// utm_source значения, которые считаем Facebook/Meta (Instagram = тоже Meta-реклама).
const FB_UTM = new Set(['facebook', 'fb', 'ig', 'instagram', 'meta', 'an', 'msg']);

/** UTM-поля сделки по field_code (UTM_SOURCE/CAMPAIGN/TERM/CONTENT). */
function utmOf(lead: any): Record<string, string> {
  return extractUtmMap(lead); // field_code UTM_* → field_name utm_* → URL-транзит
}

/**
 * Источник заявки — по полю utm_source сделки (совпадает с сегментацией amoCRM, чтобы
 * цифры по каналам защищались один-в-один). tiktok / facebook(=ig|fb|meta) / whatsapp(CTWA,
 * когда utm пуст, но есть переписка с рекламы) / untagged (нет метки и нет CTWA).
 * sourceAdId — best-effort привязка к объявлению (для разбивки byAd), не влияет на бакет.
 */
export function deriveSource(
  lead: any,
  cf: Record<string, string>,
  maps: AdMaps,
  ctwaByLeadId: Map<string, string>,
): { source: CrmSource; sourceAdId: string | null } {
  const src = norm(cf.UTM_SOURCE);
  const campaign = norm(cf.UTM_CAMPAIGN), term = norm(cf.UTM_TERM), content = norm(cf.UTM_CONTENT);
  const ctwaAd = ctwaByLeadId.get(String(lead.id)) || null;

  if (/tiktok/.test(src)) {
    // Подстрока (как tenant-tiktok-funnel), иначе utm_source вида 'tiktok_ads' уходил бы в untagged.
    // sourceAdId='tt_<id>' только если utm_content — числовой TikTok ad_id (иначе ключ бессмысленный).
    return { source: 'tiktok', sourceAdId: /^\d+$/.test(content) ? `tt_${content}` : null };
  }
  if (FB_UTM.has(src)) {
    const adId = maps.triple[`${campaign}||${term}||${content}`] || maps.pair[`${campaign}||${content}`] || maps.single[content] || null;
    return { source: 'facebook', sourceAdId: adId };
  }
  if (!src && ctwaAd) return { source: 'whatsapp', sourceAdId: ctwaAd };
  return { source: 'untagged', sourceAdId: null };
}

/** Скан всех сделок Amo за период → upsert в crm_leads (идемпотентно по amoLeadId). */
export async function syncCrmLeads(tenantId: string, from: string, to: string): Promise<{ scanned: number; upserted: number }> {
  const client = await getTenantAmoClient(tenantId);
  // FB может быть не настроен у тенанта — тогда site-атрибуция просто не сматчится (лид уйдёт в untagged/whatsapp).
  const maps: AdMaps = await fetchAdNameMap(tenantId).catch(() => ({ triple: {}, pair: {}, single: {} }));
  const cfg = await loadPipeCfg(tenantId, client);
  // Скан-окно по календарному дню Almaty — совпадает с окном чтения countCrmLeads (almatyDayRange),
  // чтобы stale-delete и upsert не расходились с чтением на 5ч-полосе (00:00–05:00 Almaty).
  const { fromTs, toTs } = almatyWindowTs(from, to);
  const ctx: QualCtx = { ...cfg, everQual: await fetchEverQual(tenantId, client, fromTs, cfg) };

  // CTWA-карта: amoLeadId → source_ad_id (из уже связанных WhatsApp-переписок).
  const convs = await prisma.conversation.findMany({
    where: { tenantId, amoLeadId: { not: null }, sourceAdId: { not: null } },
    select: { amoLeadId: true, sourceAdId: true },
  });
  const ctwaByLeadId = new Map<string, string>();
  for (const c of convs) if (c.amoLeadId && c.sourceAdId) ctwaByLeadId.set(c.amoLeadId, c.sourceAdId);

  const priceCurrency = await getAccountCurrency(tenantId); // F6: валюта аккаунта amo (одна на все сделки)

  // Скан синхронный (onLead), поэтому копим записи, потом апсёртим.
  const records: any[] = [];
  await forEachAmoLead(client, fromTs, toTs, (l) => {
    const cf = utmOf(l);
    const { source, sourceAdId } = deriveSource(l, cf, maps, ctwaByLeadId);
    const { isQual, isWon } = judgeLead(l, ctx);
    const pc = ctx.pcfg[l.pipeline_id];
    const isLost = !!(pc && pc.loss && l.status_id === pc.loss);
    records.push({
      amoLeadId: String(l.id),
      pipelineId: Number(l.pipeline_id) || null,
      statusId: Number(l.status_id) || null,
      createdAtAmo: l.created_at ? new Date(Number(l.created_at) * 1000) : null,
      closedAtAmo: l.closed_at ? new Date(Number(l.closed_at) * 1000) : null,
      name: l.name ?? null,
      price: Number(l.price) || 0,
      priceCurrency,
      // contactPhone сюда НЕ кладём: скан его не знает (телефон — отдельный запрос /contacts/{id}), а
      // `contactPhone: null` в update затирал телефон, который положил вебхук (upsertCrmLead).
      // Нет ключа — Prisma колонку не трогает; у новой строки она остаётся null по умолчанию.
      utmSource: cf.UTM_SOURCE ?? null,
      utmCampaign: cf.UTM_CAMPAIGN ?? null,
      utmContent: cf.UTM_CONTENT ?? null,
      utmTerm: cf.UTM_TERM ?? null,
      source,
      sourceAdId,
      isQualified: isQual,
      isWon,
      isLost,
    });
  });

  let upserted = 0;
  for (const r of records) {
    await prisma.crmLead.upsert({
      where: { tenantId_amoLeadId: { tenantId, amoLeadId: r.amoLeadId } },
      create: { tenantId, ...r },
      update: r,
    }).then(() => { upserted++; }).catch((e) => log.warn({ tenantId, lead: r.amoLeadId, err: (e as Error).message }, 'crm lead upsert failed'));
  }
  // Удаляем «протухшие»: сделки, удалённые/смерженные в Amo (были в crm_leads, но в текущем
  // скане окна их нет) — иначе счёт crm_leads уезжает ВВЕРХ относительно amoCRM. Гард records.length:
  // forEachAmoLead бросает при сбое/усечении (сюда не дойдём), поэтому пустой набор = реально 0 сделок.
  let deleted = 0;
  if (records.length) {
    const seen = records.map((r) => r.amoLeadId);
    const del = await prisma.crmLead.deleteMany({
      where: { tenantId, createdAtAmo: { gte: new Date(fromTs * 1000), lte: new Date(toTs * 1000) }, amoLeadId: { notIn: seen } },
    }).catch((e) => { log.warn({ tenantId, err: (e as Error).message }, 'crm stale delete failed'); return { count: 0 }; });
    deleted = del.count;
  }
  log.info({ tenantId, from, to, scanned: records.length, upserted, deleted }, 'crm leads synced');
  return { scanned: records.length, upserted };
}

/** Телефон главного контакта сделки в E.164. amo /leads?with=contacts отдаёт только id
 *  контактов — сам телефон тянем отдельным запросом /contacts/{id}. Нужен для склейки
 *  сделка↔WhatsApp-переписка по телефону (когда сделку создали позже первого сообщения). */
async function fetchLeadContactPhone(client: { fetch: (p: string) => Promise<any> }, lead: any): Promise<string | null> {
  const contacts = lead?._embedded?.contacts;
  if (!Array.isArray(contacts) || !contacts.length) return null;
  const main = contacts.find((c: any) => c?.is_main) ?? contacts[0];
  if (!main?.id) return null;
  const c: any = await client.fetch(`/api/v4/contacts/${main.id}`).catch(() => null);
  const raw = c?.custom_fields_values?.find((f: any) => f.field_code === 'PHONE')?.values?.[0]?.value;
  return normalizePhone(raw);
}

const CTWA_LINK_MAX_AGE_MS = 14 * 24 * 3600 * 1000; // склейку по телефону пробуем только для свежих сделок

/** Апсёрт одной сделки (для реалтайм-вебхука). Атрибуцию тянем так же, как в скане.
 *  Квал — по ТЕКУЩЕМУ статусу (everQual пустой): дорогой history-скан не гоняем на каждый
 *  вебхук; полную историю «был квал» добьёт ежечасный syncCrmLeads. */
export async function upsertCrmLead(tenantId: string, lead: any): Promise<void> {
  const maps: AdMaps = await fetchAdNameMap(tenantId).catch(() => ({ triple: {}, pair: {}, single: {} }));
  const client = await getTenantAmoClient(tenantId);
  const cfg = await loadPipeCfg(tenantId, client);
  const ctx: QualCtx = { ...cfg, everQual: new Set<number>() };
  const cf = utmOf(lead);

  // Переписка этой сделки: сперва по уже проставленному amoLeadId.
  let conv = await prisma.conversation.findFirst({
    where: { tenantId, amoLeadId: String(lead.id), sourceAdId: { not: null } },
    select: { id: true, sourceAdId: true, contactPhone: true },
  });
  let phone: string | null = conv?.contactPhone ?? null;

  // СТРАХОВКА CTWA (realtime): сделка ещё не привязана к переписке И у неё нет utm_source
  // (значит это может быть WhatsApp-лид) И она свежая → пробуем склеить по телефону СРАЗУ,
  // не дожидаясь квала. Иначе рекламный WhatsApp-лид молча уходит в «без метки».
  const createdMs = lead.created_at ? Number(lead.created_at) * 1000 : 0;
  const fresh = createdMs > 0 && Date.now() - createdMs < CTWA_LINK_MAX_AGE_MS;
  if (!conv && fresh && !norm(cf.UTM_SOURCE)) {
    phone = await fetchLeadContactPhone(client, lead);
    if (phone) {
      const cand = await prisma.conversation.findFirst({
        where: { tenantId, contactPhone: phone, sourceAdId: { not: null }, amoLeadId: null },
        orderBy: { firstMessageAt: 'desc' },
        select: { id: true, sourceAdId: true, contactPhone: true },
      });
      if (cand) {
        // Идемпотентно привязываем переписку к сделке. amoLeadId UNIQUE(tenant, lead) →
        // если сделка уже приклеена к другой переписке, ловим конфликт и не падаем.
        const linked = await prisma.conversation
          .update({ where: { id: cand.id }, data: { amoLeadId: String(lead.id) } })
          .then(() => true)
          .catch((e) => {
            if (!String(e?.message ?? '').includes('Unique constraint')) log.warn({ tenantId, lead: lead.id, err: (e as Error).message }, 'ctwa realtime link failed');
            return false;
          });
        if (linked) { conv = cand; log.info({ tenantId, lead: lead.id, adId: cand.sourceAdId }, 'ctwa: сделка склеена с WhatsApp-перепиской по телефону (realtime)'); }
      }
    }
  }

  const ctwaByLeadId = new Map<string, string>();
  if (conv?.sourceAdId) ctwaByLeadId.set(String(lead.id), conv.sourceAdId);

  const { source, sourceAdId } = deriveSource(lead, cf, maps, ctwaByLeadId);
  const { isQual, isWon } = judgeLead(lead, ctx);
  const pc = ctx.pcfg[lead.pipeline_id];
  const isLost = !!(pc && pc.loss && lead.status_id === pc.loss);
  // phone для поля contactPhone: то, что уже нашли (из переписки или lead-контакта), иначе — из lead-пейлоада.
  if (!phone) phone = lead._embedded?.contacts?.[0]?.custom_fields_values?.find((f: any) => f.field_code === 'PHONE')?.values?.[0]?.value ?? null;

  const data = {
    pipelineId: Number(lead.pipeline_id) || null,
    statusId: Number(lead.status_id) || null,
    createdAtAmo: lead.created_at ? new Date(Number(lead.created_at) * 1000) : null,
    closedAtAmo: lead.closed_at ? new Date(Number(lead.closed_at) * 1000) : null,
    name: lead.name ?? null,
    price: Number(lead.price) || 0,
    priceCurrency: await getAccountCurrency(tenantId), // F6: валюта аккаунта amo (кешируется)
    contactPhone: phone,
    utmSource: cf.UTM_SOURCE ?? null,
    utmCampaign: cf.UTM_CAMPAIGN ?? null,
    utmContent: cf.UTM_CONTENT ?? null,
    utmTerm: cf.UTM_TERM ?? null,
    source,
    sourceAdId,
    isWon,
    isLost,
    rawJson: lead as any,
  };
  // «Был квал = квал навсегда» (amo-qual.ts:2-4): realtime-вебхук считает квал по ТЕКУЩЕМУ статусу
  // (everQual пуст), поэтому при регрессе статуса (квал → отказ / назад по воронке) judgeLead даёт
  // isQual=false. НЕЛЬЗЯ понижать этим уже проставленный isQualified — иначе дашборд занижал квалы
  // до следующего часового syncCrmLeads (окно до ~1ч). Поднимаем на true, но никогда не опускаем.
  await prisma.crmLead.upsert({
    where: { tenantId_amoLeadId: { tenantId, amoLeadId: String(lead.id) } },
    create: { tenantId, amoLeadId: String(lead.id), ...data, isQualified: isQual },
    update: { ...data, ...(isQual ? { isQualified: true } : {}) },
  });
}

// notQual/inWork — тем же правилом, что byAd ниже: оценённый и не дошедший до квала vs ещё не
// оценённый. Без них дашборд достраивал разрез глобальной пропорцией и показывал под одной
// подписью «Не квал» несколько разных чисел на одном экране.
export interface CrmSourceAgg { leads: number; qualified: number; notQual: number; inWork: number; won: number; revenue: number }

// F7: карта sourceAdId → account_id для разреза CRM по рекламному кабинету. Ключи как на дашборде:
// FB → 'act_xxx', TikTok → 'tt_<advertiser>'. Источник — daily_metrics (spend-строки несут account_id
// в metricsJson). Лид, чей ad не имел spend-строки в периоде ИЛИ без sourceAdId → account '' (кластер
// «без кабинета»): у CRM нет нативного ad-account-измерения, деривируем через spend-строки.
async function buildAdAccountMap(tenantId: string, fromD: Date, toD: Date): Promise<Map<string, string>> {
  const rows = await prisma.dailyMetric.findMany({
    where: { tenantId, source: { in: ['fb', 'tiktok'] }, date: { gte: fromD, lte: toD } },
    select: { source: true, adId: true, metricsJson: true },
  });
  const m = new Map<string, string>();
  for (const r of rows) {
    const acc = (r.metricsJson as any)?.account_id;
    if (!acc || !r.adId) continue;
    if (r.source === 'fb') m.set('fb:' + r.adId, String(acc));
    else m.set('tt:' + r.adId, 'tt_' + String(acc)); // префикс как в мердже дашборда (Код.js)
  }
  return m;
}

// Имена воронок и этапов amo меняются раз в месяцы: кеш на час, чтобы дашборд не ходил за ними в
// клиентский amo на каждой загрузке. Сбой кешируем ненадолго (как altegioBranches), без повторов в цикле.
const NAMES_TTL_MS = 3600_000;
const NAMES_FAIL_TTL_MS = 5 * 60_000;
type AmoNames = { pipes: Map<string, string>; stages: Map<string, string> }; // stages: 'pipelineId:statusId' → имя
const namesCache = new Map<string, { at: number; ttl: number; v: AmoNames }>();

async function amoPipelineNames(tenantId: string): Promise<AmoNames> {
  const hit = namesCache.get(tenantId);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.v;
  const v: AmoNames = { pipes: new Map(), stages: new Map() };
  let ok = true;
  try {
    const client = await getTenantAmoClient(tenantId);
    for (const p of await client.fetchPipelines()) {
      v.pipes.set(String(p.id), p.name);
      for (const st of p.statuses) v.stages.set(`${p.id}:${st.id}`, st.name);
    }
  } catch (e) {
    ok = false;
    log.warn({ tenantId, err: (e as Error).message }, 'amo имена воронок/этапов недоступны — подписи из id');
  }
  namesCache.set(tenantId, { at: Date.now(), ttl: ok ? NAMES_TTL_MS : NAMES_FAIL_TTL_MS, v });
  return v;
}

/** Агрегат для дашборда: заявки/квалы/продажи/выручка за период (= amoCRM 1:1) —
 *  всего + разбивка по источникам (facebook/tiktok/whatsapp/untagged) + byAd (заявки на объявление). */
export async function countCrmLeads(tenantId: string, from: string, to: string): Promise<{
  total: number;
  qualified: number;
  won: number;
  revenue: number;
  bySource: Record<CrmSource, CrmSourceAgg>;
  byAccount: Record<string, CrmSourceAgg>; // F7: разрез по рекламному кабинету ('' = без кабинета)
  byAd: Record<string, { leads: number; qualified: number; notQual?: number; inWork?: number; won: number; revenue: number; source?: CrmSource }>;
  // Разрез заявок/квалов ПО ДНЮ прихода лида (день когорты, календарный день Almaty) — данные для
  // графика «по дням». Только leads/qualified; продажи/выручка по дням не добавляем.
  // Инвариант: Σ по дням byAdDay[ad] === byAd[ad], bySourceDay[src] === bySource[src] (тест есть).
  byAdDay: Record<string, Record<string, { leads: number; qualified: number }>>;
  bySourceDay: Record<string, Record<string, { leads: number; qualified: number }>>;
  inWork: number;         // не-квал и ещё открыты (не слив, не продажа) — очередь на дожим
  notReachedQual: number; // не-квал и закрыты как «не реализовано» (lost) — до квала не дошли
  // Этапы-колонки дашборда («дошло до этапа»). Пусто, если клиент не отметил ни одного этапа.
  stages: { id: string; name: string; pipeline: string; total: number; revenue: number }[];
  // «Сверка с CRM»: все сделки периода по источникам (аналог recordsSummary Altegio). Σ источников = total.
  crmSummary: CrmSummary;
  // Разрез по воронкам (аналог филиалов). Пусто, если воронка с данными одна — разрез не несёт информации.
  byPipeline: CrmPipelineCut[];
  // Причины провала (единый формат с Bitrix). Пусто, если провалов нет.
  lostReasons: CrmLostReason[];
  // Числа плиток «Средний чек / Конверсия в квал / В работе / Провалены / Доля рекламы».
  tiles: CrmTiles;
}> {
  const { fromD, toD } = almatyDayRange(from, to); // окно по календарному дню Almaty (UTC+5), не UTC
  // Заявки/квалы — по дате ПРИХОДА лида (сделка создана в amo в периоде).
  const createdRows = await prisma.crmLead.findMany({
    where: { tenantId, createdAtAmo: { gte: fromD, lte: toD } },
    // statusId/amoLeadId нужны только колонкам этапов (amoStageCols ниже), createdAtAmo — дню когорты
    // (byAdDay/bySourceDay). Тянем всегда: три поля из уже читаемой строки дешевле второго запроса,
    // а ветвление select по конфигу — лишний риск. pipelineId — разрезам byPipeline/lostReasons.
    select: { source: true, sourceAdId: true, isQualified: true, isLost: true, statusId: true, pipelineId: true, amoLeadId: true, createdAtAmo: true },
  });
  // Продажи/выручка — по дате ЗАКРЫТИЯ сделки в периоде (won + closed_at в окне). Иначе продажи
  // текущего месяца всегда занижены: сделка приходит в одном месяце, а закрывается в другом.
  // РЕШЕНИЕ (ревью 2026-08): здесь amo СОЗНАТЕЛЬНО по дате закрытия, а Bitrix (bitrix-funnel.ts) —
  // по дате СОЗДАНИЯ (когорта, точный ROAS по объявлению). Пути расходятся, но сейчас без эффекта:
  // все активные клиенты на Bitrix. НЕ унифицируем вслепую — менять интрикатную сверку без живого
  // amo-клиента для валидации = риск тихой ошибки в деньгах. При заводе 2-го CRM-клиента свести обе
  // CRM к дате СОЗДАНИЯ (правильная атрибуция к объявлению) на его данных, с ре-верификацией сверки.
  const closedRows = await prisma.crmLead.findMany({
    where: { tenantId, isWon: true, closedAtAmo: { gte: fromD, lte: toD } },
    select: { source: true, sourceAdId: true, price: true, priceCurrency: true, closedAtAmo: true, pipelineId: true },
  });
  // F6: выручку конвертируем в KZT по валюте сделки и курсу дня ЗАКРЫТИЯ. KZT→1.0 (инжектится
  // getFxRates), поэтому KZT-аккаунты (Orbita/Orb Academy) считаются как раньше, без изменений.
  const fx = await getFxRates(from, to);
  const mk = (): CrmSourceAgg => ({ leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 });
  const bySource: Record<CrmSource, CrmSourceAgg> = { facebook: mk(), tiktok: mk(), whatsapp: mk(), untagged: mk() };
  // source по объявлению: sourceAdId не коллизирует между каналами (whatsapp-CTWA и facebook-site
  // не делят один ad_id), поэтому у объявления ровно один источник — прокидываем его, чтобы дашборд
  // надёжно относил WhatsApp-объявления в WhatsApp-срез, не полагаясь на FB-классификацию кампании.
  const byAd: Record<string, { leads: number; qualified: number; notQual?: number; inWork?: number; won: number; revenue: number; source?: CrmSource }> = {};
  const ad = (id: string) => byAd[id] || (byAd[id] = { leads: 0, qualified: 0, won: 0, revenue: 0 });
  // F7: разрез по кабинету. account '' = без кабинета (ad без spend-строки / без sourceAdId).
  const adAccount = await buildAdAccountMap(tenantId, fromD, toD);
  const accountOf = (sourceAdId: string | null | undefined): string => {
    if (!sourceAdId) return '';
    return sourceAdId.startsWith('tt_') ? (adAccount.get('tt:' + sourceAdId.slice(3)) || '') : (adAccount.get('fb:' + sourceAdId) || '');
  };
  const byAccount: Record<string, CrmSourceAgg> = {};
  const acct = (k: string) => byAccount[k] || (byAccount[k] = mk());
  const byAdDay: Record<string, Record<string, { leads: number; qualified: number }>> = {};
  const bySourceDay: Record<string, Record<string, { leads: number; qualified: number }>> = {};
  // Разрез по воронкам (byPipeline) и причины провала (lostReasons) — из ТЕХ ЖЕ строк и ТЕМ ЖЕ
  // предикатом квала, что и все разрезы выше (одна функция вердикта, AGENTS §4).
  const byPipe: Record<string, { leads: number; qualified: number; won: number; revenue: number }> = {};
  const pipe = (id: number | null) => byPipe[String(id)] || (byPipe[String(id)] = { leads: 0, qualified: 0, won: 0, revenue: 0 });
  const lostByStage: Record<string, number> = {}; // ключ 'pipelineId:statusId' этапа провала
  let total = 0, qualified = 0, won = 0, revenue = 0, inWork = 0, notReachedQual = 0;
  for (const r of createdRows) {
    total++;
    if (r.isQualified) qualified++;
    else if (r.isLost) notReachedQual++; // не-квал + закрыт как «не реализовано»
    else inWork++;                       // не-квал + ещё открыт (в работе)
    const pa = pipe(r.pipelineId); pa.leads++;
    if (r.isQualified) pa.qualified++;
    else if (r.isLost) { const k = `${r.pipelineId}:${r.statusId}`; lostByStage[k] = (lostByStage[k] || 0) + 1; }
    const b = bySource[(r.source as CrmSource)] || (bySource[(r.source as CrmSource)] = mk());
    b.leads++;
    if (r.isQualified) b.qualified++;
    else if (r.isLost) b.notQual++;
    else b.inWork++;
    // byAccount делит тот же тип, поэтому классифицируем и здесь — иначе поля стоят вечными нулями
    // и читаются как «отказов нет», хотя они просто не посчитаны.
    const ac = acct(accountOf(r.sourceAdId)); ac.leads++;
    if (r.isQualified) ac.qualified++; else if (r.isLost) ac.notQual++; else ac.inWork++;
    if (r.sourceAdId) {
      // notQual — лид ОЦЕНЁН и не дошёл до квала; inWork — ещё не оценён (в обработке).
      // Требование заказчика: необработанный лид не должен считаться провалом и ронять % квала.
      const a = ad(r.sourceAdId) as any; a.leads++; a.source = r.source as CrmSource;
      if (r.isQualified) a.qualified++;
      else if (r.isLost) a.notQual = (a.notQual || 0) + 1;
      else a.inWork = (a.inWork || 0) + 1;
    }
    // День когорты — тот же createdAtAmo, по которому лид попал в окно; только leads/qualified,
    // тот же предикат квала, что и во всех разрезах выше (одна функция вердикта, AGENTS §4).
    const day = r.createdAtAmo ? almatyDayString(Math.floor(r.createdAtAmo.getTime() / 1000)) : null;
    if (day) {
      const sd = bySourceDay[r.source]?.[day] || ((bySourceDay[r.source] ||= {})[day] = { leads: 0, qualified: 0 });
      sd.leads++;
      if (r.isQualified) sd.qualified++;
      if (r.sourceAdId) {
        const dd = byAdDay[r.sourceAdId]?.[day] || ((byAdDay[r.sourceAdId] ||= {})[day] = { leads: 0, qualified: 0 });
        dd.leads++;
        if (r.isQualified) dd.qualified++;
      }
    }
  }
  for (const r of closedRows) {
    const cur = String(r.priceCurrency || 'KZT').toUpperCase();
    const day = r.closedAtAmo ? almatyDayString(Math.floor(r.closedAtAmo.getTime() / 1000)) : to;
    const rate = fx.get(day)?.get(cur) ?? 1; // KZT→1; нет истории валюты → 1 (как прежнее поведение)
    const price = (Number(r.price) || 0) * rate;
    won++; revenue += price;
    const pa = pipe(r.pipelineId); pa.won++; pa.revenue += price;
    const b = bySource[(r.source as CrmSource)] || (bySource[(r.source as CrmSource)] = mk());
    b.won++; b.revenue += price;
    const ac = acct(accountOf(r.sourceAdId)); ac.won++; ac.revenue += price;
    if (r.sourceAdId) { const a = ad(r.sourceAdId); a.won++; a.revenue += price; a.source = r.source as CrmSource; }
  }
  // Имена воронок/этапов amo для подписей byPipeline и lostReasons: ходим в amo только когда есть что
  // подписывать (≥2 воронки с данными или есть провалы), и не чаще раза в час (amoPipelineNames).
  // Сбой → подписи из id (честно, хоть и некрасиво), цифры не меняются.
  const withData = Object.values(byPipe).filter((v) => v.leads > 0 || v.won > 0).length;
  const names = Object.keys(lostByStage).length || withData >= 2 ? await amoPipelineNames(tenantId) : null;
  // byPipeline — аналог филиалов Altegio (правило «≥2 воронок с данными» внутри pipelineCutOf).
  const byPipeline = pipelineCutOf(byPipe, (id) => names?.pipes.get(id));
  // lostReasons — единый формат с Bitrix: причина, количество, доля. Поля причины в зеркале crm_leads
  // нет (миграции запрещены), поэтому причина = ИМЯ этапа провала, на котором стоит сделка, — та же
  // семантика, что у Bitrix-порталов без поля причины. Одноимённые этапы разных воронок складываются.
  // Σ count === notReachedQual (копили в той же ветке, что и он).
  const lostByName: Record<string, number> = {};
  for (const [key, count] of Object.entries(lostByStage)) {
    const name = names?.stages.get(key) || key.slice(key.indexOf(':') + 1);
    lostByName[name] = (lostByName[name] || 0) + count;
  }
  const lostReasons = lostReasonsOf(lostByName);
  // «Сверка с CRM» — из bySource (те же числа, второй агрегации нет): Σ источников = total.
  const crmSummary = emptySummary();
  for (const [from, to] of [['whatsapp', 'whatsapp'], ['facebook', 'site'], ['tiktok', 'tiktok'], ['untagged', 'untagged']] as const) {
    const b = bySource[from];
    crmSummary.sources[to] = { deals: b.leads, qualified: b.qualified, won: b.won, revenue: b.revenue };
  }
  finishSummary(crmSummary);
  const tiles = tilesOf({ total, qualified, won, revenue, inWork, notReachedQual }, crmSummary);
  // Этапы-колонки (amo). Считаем ТОЛЬКО если клиент отметил этапы в админке: у тенанта без отметок
  // (Orb Academy на сегодня) блок не выполняется вообще — ни одного лишнего запроса в amo, ни одного
  // изменения в цифрах. Метрика та же, что у Bitrix: «дошло до этапа», а не «стоит на нём сейчас».
  const stages = await amoStageCols(tenantId, from, to, createdRows).catch((e) => {
    log.warn({ tenantId, err: (e as Error).message }, 'amo stage-cols failed — колонки этапов пропущены');
    return [];
  });
  return { total, qualified, won, revenue, bySource, byAccount, byAd, byAdDay, bySourceDay, inWork, notReachedQual, stages, crmSummary, byPipeline, lostReasons, tiles };
}

/** Этапы-колонки для amo: имена берём из воронок, «дошло до» — из событий lead_status_changed
 *  (тот же источник, что и «был квал»), плюс текущий этап сделки. */
async function amoStageCols(
  tenantId: string,
  from: string,
  to: string,
  rows: { statusId: number | null; sourceAdId: string | null; amoLeadId?: string }[],
): Promise<{ id: string; name: string; pipeline: string; total: number; revenue: number }[]> {
  const cfgs = await prisma.amoPipelineConfig.findMany({ where: { tenantId } });
  const tracked = new Set(cfgs.flatMap((c) => ((c.trackedStageIds as any[]) || []).map(String)));
  if (!tracked.size) return [];

  const { getTenantAmoClient } = await import('./tenant-amo.ts');
  const client = await getTenantAmoClient(tenantId);
  const pipes: any[] = await client.fetchPipelines();
  const meta = new Map<string, { name: string; pipeline: string }>();
  for (const p of pipes) {
    for (const st of (p.statuses ?? p._embedded?.statuses ?? [])) {
      const sid = String(st.id);
      if (tracked.has(sid)) meta.set(sid, { name: st.name, pipeline: p.name });
    }
  }
  const { fetchStageReached } = await import('./amo-qual.ts');
  const { fromD } = almatyDayRange(from, to);
  const reached = await fetchStageReached(tenantId, client, Math.floor(fromD.getTime() / 1000), tracked);

  const out: { id: string; name: string; pipeline: string; total: number; revenue: number }[] = [];
  for (const [sid, m] of meta) {
    const hist = reached.get(sid);
    // Текущий этап тоже засчитываем: переход мог случиться ДО начала окна и в события не попасть.
    let n = 0;
    for (const r of rows) if (String(r.statusId ?? '') === sid || (r.amoLeadId && hist?.has(r.amoLeadId))) n++;
    out.push({ id: sid, name: m.name, pipeline: m.pipeline, total: n, revenue: 0 });
  }
  return out;
}

/** СКВОЗНАЯ СВЕРКА (анти-галлюцинация): crm_leads (наша зеркалка = то, что показывает дашборд)
 *  vs ЖИВОЙ скан amo за тот же период. Сравнивает по фактическим ID сделок, а не только по
 *  счётчикам — ловит и «лишние» (есть у нас, нет в amo → протухшие, надо удалить), и «пропущенные»
 *  (есть в amo, нет у нас → надо досинкать). Это доказательство совпадения, которое надо гонять
 *  ПЕРЕД тем как заявлять клиенту «дашборд сходится с amo». Возвращает разбивку по воронкам. */
export async function reconcileCrmLeads(tenantId: string, from: string, to: string): Promise<{
  db: { total: number; byPipeline: Record<string, number>; bySource: Record<string, number> };
  amo: { total: number; byPipeline: Record<string, number> };
  match: boolean;
  extraInDb: string[];
  missingInDb: string[];
}> {
  const { fromD, toD } = almatyDayRange(from, to); // окно Almaty (см. countCrmLeads)
  const dbRows = await prisma.crmLead.findMany({
    where: { tenantId, createdAtAmo: { gte: fromD, lte: toD } },
    select: { amoLeadId: true, pipelineId: true, source: true },
  });
  const dbIds = new Set(dbRows.map((r) => r.amoLeadId));
  const dbByPipeline: Record<string, number> = {};
  const dbBySource: Record<string, number> = {};
  for (const r of dbRows) {
    const p = String(r.pipelineId ?? 'null');
    dbByPipeline[p] = (dbByPipeline[p] || 0) + 1;
    dbBySource[r.source] = (dbBySource[r.source] || 0) + 1;
  }
  const client = await getTenantAmoClient(tenantId);
  const fromTs = Math.floor(fromD.getTime() / 1000);
  const toTs = Math.floor(toD.getTime() / 1000);
  const amoIds = new Set<string>();
  const amoByPipeline: Record<string, number> = {};
  await forEachAmoLead(client, fromTs, toTs, (l) => {
    amoIds.add(String(l.id));
    const p = String(l.pipeline_id ?? 'null');
    amoByPipeline[p] = (amoByPipeline[p] || 0) + 1;
  });
  const extraInDb = [...dbIds].filter((id) => !amoIds.has(id));
  const missingInDb = [...amoIds].filter((id) => !dbIds.has(id));
  return {
    db: { total: dbIds.size, byPipeline: dbByPipeline, bySource: dbBySource },
    amo: { total: amoIds.size, byPipeline: amoByPipeline },
    match: extraInDb.length === 0 && missingInDb.length === 0,
    extraInDb,
    missingInDb,
  };
}

/** Список сделок «без метки» (source=untagged) за период — чтобы команда дозаполнила UTM в CRM. */
export async function listUntaggedCrmLeads(tenantId: string, from: string, to: string, limit = 500): Promise<Array<{ amoLeadId: string; name: string | null; day: string | null; qualified: boolean; won: boolean }>> {
  const { fromD, toD } = almatyDayRange(from, to); // окно Almaty (см. countCrmLeads)
  const rows = await prisma.crmLead.findMany({
    where: { tenantId, source: 'untagged', createdAtAmo: { gte: fromD, lte: toD } },
    select: { amoLeadId: true, name: true, createdAtAmo: true, isQualified: true, isWon: true },
    orderBy: { createdAtAmo: 'desc' },
    take: limit,
  });
  return rows.map((r) => ({ amoLeadId: r.amoLeadId, name: r.name, day: r.createdAtAmo ? r.createdAtAmo.toISOString().slice(0, 10) : null, qualified: r.isQualified, won: r.isWon }));
}
