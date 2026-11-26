// Altegio-тенанты: конфиг конструктора этапов, выборка записей филиалов и «Заявки CRM» дашборда.
// Атрибуция ТОЛЬКО по телефону клиента записи ↔ WhatsApp-переписка с рекламы (UTM в Altegio нет).
// Квал/продажа — classifyAltegioRecord (конструктор этапов + доп. критерии) — единая точка истины
// для синка, вебхуков, пересчёта и CAPI.

import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { ALTEGIO_DEFAULT_STAGE_CONFIG, appointmentPrice, classifyAltegioRecord, type AltegioExtra } from '../connectors/altegio-adapter.ts';
import { listAppointments, getCompany, type AltegioAppointment } from './altegio-client.ts';
import { phoneKey, recordFirstAt } from './altegio-client-history.ts';
import { almatyDayRange, almatyDayString } from '../lib/date-window.ts';
import type { SavedStageConfig } from '../connectors/types.ts';

const log = logger.child({ component: 'altegio-funnel' });

/** Полная конфигурация конструктора этапов: статусы (amoPipelineConfig) + доп. критерии. */
export async function loadAltegioConfig(tenantId: string): Promise<{ stage: SavedStageConfig; extra: AltegioExtra }> {
  const [cfgRow, tenant] = await Promise.all([
    prisma.amoPipelineConfig.findUnique({ where: { tenantId_pipelineId: { tenantId, pipelineId: 0 } } }).catch(() => null),
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { altegioExtra: true } }),
  ]);
  const stage: SavedStageConfig = cfgRow
    ? {
        pipelineId: 'visits',
        qualifiedStatusIds: ((cfgRow.qualifiedStatusIds as any[]) || []).map(String),
        wonStatusId: cfgRow.wonStatusId != null ? String(cfgRow.wonStatusId) : null,
        lossStatusId: cfgRow.lossStatusId != null ? String(cfgRow.lossStatusId) : null,
        saleStatusId: cfgRow.saleStatusId ?? null,
        trackedStageIds: ((cfgRow.trackedStageIds as any[]) || []).map(String),
      }
    : { ...ALTEGIO_DEFAULT_STAGE_CONFIG };
  const extra: AltegioExtra = (tenant?.altegioExtra as AltegioExtra) || {};
  return { stage, extra };
}

/** Записи всех филиалов тенанта за период (по дате создания). Битый филиал не валит остальные. */
export async function fetchAltegioRecords(tenantId: string, from: string, to: string): Promise<AltegioAppointment[]> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { altegioLocationIds: true } });
  const locs = Array.isArray(t?.altegioLocationIds) ? (t!.altegioLocationIds as unknown[]).map(Number).filter(Number.isFinite) : [];
  const out: AltegioAppointment[] = [];
  for (const loc of locs) {
    try {
      out.push(...await listAppointments(loc, { c_start_date: from, c_end_date: to, with_deleted: 1 }));
    } catch (e) {
      log.warn({ tenantId, loc, err: (e as Error).message }, 'altegio records: филиал скипнут (подписка/доступ)');
    }
  }
  return out;
}

/** Чем кончилась заявка салона — по её записям после первого сообщения (altegio_records).
 *  Приоритет: пришёл > ждёт визита > не пришёл > отменил; null — не записывался. Чистая функция.
 *  «Ждёт визита» — есть живая запись без отметки «пришёл» (или визит не засчитан доп. критериями). */
export type SalonStatus = 'came' | 'awaiting' | 'no_show' | 'cancelled' | null;
export function salonStatus(recs: { attendance: number; deleted: boolean; won: boolean }[]): SalonStatus {
  if (!recs.length) return null;
  if (recs.some((r) => r.won)) return 'came';
  const active = recs.filter((r) => !r.deleted);
  if (active.some((r) => r.attendance !== -1)) return 'awaiting';
  return active.length ? 'no_show' : 'cancelled';
}

export interface AltegioBranch { id: string; title: string; address: string }

// Название и адрес филиала меняются раз в годы: кеш на сутки. Сбой Altegio кешируем ненадолго, чтобы не
// долбить API на каждой загрузке дашборда и не держать подпись «id вместо названия» до завтра.
const BRANCH_TTL_MS = 24 * 3600_000;
const BRANCH_FAIL_TTL_MS = 5 * 60_000;
const branchCache = new Map<string, { at: number; ttl: number; list: AltegioBranch[] }>();

/** Филиалы тенанта (altegioLocationIds) с названием и адресом из GET /company/{id}.
 *  Ошибка по одному филиалу не валит остальные: title = id, адрес пустой. */
export async function altegioBranches(tenantId: string): Promise<AltegioBranch[]> {
  const hit = branchCache.get(tenantId);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.list;
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { altegioLocationIds: true } });
  const ids = Array.isArray(t?.altegioLocationIds) ? (t!.altegioLocationIds as unknown[]).map(Number).filter(Number.isFinite).map(String) : [];
  const list: AltegioBranch[] = [];
  let ok = true;
  for (const id of ids) { // по одному: у клиента Altegio лимит 5 req/s, филиалов единицы
    try {
      const c = await getCompany(id);
      list.push({ id, title: c.title || id, address: c.address || '' });
    } catch (e) {
      ok = false;
      log.warn({ tenantId, id, err: (e as Error).message }, 'altegio branches: название не получено, показываем id');
      list.push({ id, title: id, address: '' });
    }
  }
  branchCache.set(tenantId, { at: Date.now(), ttl: ok ? BRANCH_TTL_MS : BRANCH_FAIL_TTL_MS, list });
  return list;
}

/** «Заявки CRM» для Altegio-тенанта — контракт countBitrixLeads (дашборд читает поля поштучно) плюс
 *  воронка салона и vocab:'salon', по которому дашборд говорит «записались / пришли», а не «квал».
 *
 *  Заявка = рекламная WhatsApp-переписка (решение владельца 16.10.2026). Когорта по дате заявки: из
 *  заявок периода — сколько записались, пришли, не пришли, отменили, ждут визита, сколько визитов и
 *  выручки они принесли (визит может быть и после периода — это окупаемость рекламы периода, как у
 *  Bitrix). При датах «по событию» воронка не сходилась: за сентябрь «записались 8, пришли 9». */
export async function countAltegioLeads(tenantId: string, from: string, to: string) {
  const { fromD, toD } = almatyDayRange(from, to);
  const convs = await prisma.conversation.findMany({
    where: { tenantId, sourceAdId: { not: null }, firstMessageAt: { gte: fromD, lte: toD } },
    // firstMessageAt — день когорты для byAdDay/bySourceDay (разбивка по дням для графика «по дням»).
    select: { sourceAdId: true, firstMessageAt: true, altegioRecords: { select: { attendance: true, deleted: true, won: true, price: true, locationId: true } } },
  });

  const mk = () => ({ leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0, visits: 0, awaiting: 0, noShow: 0, cancelled: 0, bookedSum: 0 });
  type Agg = ReturnType<typeof mk>;
  // Разрез по филиалам: статус заявки считается отдельно по записям каждого филиала. Σ qualified по
  // филиалам МОЖЕТ быть больше общего qualified: записался в оба филиала, значит «записался» в каждом.
  // Инвариант на филиал: qualified = won + awaiting + noShow + cancelled.
  const mkB = () => ({ qualified: 0, won: 0, awaiting: 0, noShow: 0, cancelled: 0, visits: 0, revenue: 0, bookedSum: 0 });
  type BMap = Record<string, ReturnType<typeof mkB>>;
  const byAd: Record<string, Agg & { source: string; byBranch: BMap }> = {};
  // Разрез заявок/записей ПО ДНЮ КОГОРТЫ (первое сообщение = день заявки, календарный день Almaty) —
  // данные для графика «по дням». Только leads/qualified; продажи/выручка по дням не нужны.
  // Инвариант: Σ по дням byAdDay[ad] === byAd[ad], bySourceDay[src] === bySource[src] (тест есть).
  type DayAgg = { leads: number; qualified: number };
  const byAdDay: Record<string, Record<string, DayAgg>> = {};
  const bySourceDay: Record<string, Record<string, DayAgg>> = {};
  const bumpDay = (m: Record<string, Record<string, DayAgg>>, k: string, day: string | null, st: SalonStatus) => {
    if (!day) return;
    const d = m[k]?.[day] || ((m[k] ||= {})[day] = { leads: 0, qualified: 0 });
    d.leads++;
    if (st) d.qualified++;
  };
  const wa = mk();
  const byBranch: BMap = {};
  // Группа записей заявки — те же поля, что выбираются у рекламных переписок ниже; воронка Taplink
  // (переписки и люди онлайн-записи) агрегируется теми же add/addBranches.
  type RecRow = { attendance: number; deleted: boolean; won: boolean; price: Prisma.Decimal | number | null; locationId: string };
  type RecGroup = { altegioRecords: RecRow[] };
  const add = (a: Agg, c: RecGroup, st: SalonStatus) => {
    a.leads++;
    if (st) a.qualified++; else a.inWork++; // не записался = ещё думает: «не квал» у салона нет
    if (st === 'came') a.won++;
    if (st === 'awaiting') a.awaiting++;
    if (st === 'no_show') a.noShow++;
    if (st === 'cancelled') a.cancelled++;
    for (const r of c.altegioRecords) if (r.won) { a.visits++; a.revenue += Number(r.price ?? 0); }
    // Сумма записей (решение владельца 28.10: результат рекламы — запись): все живые записи заявки по цене
    // Altegio — пришедшие, ждущие и не пришедшие; удалённые/отменённые не считаем.
    for (const r of c.altegioRecords) if (!r.deleted) a.bookedSum += Number(r.price ?? 0);
  };
  // Статистика филиала по его записям: вынесена из addBranches, чтобы воронка Taplink считала
  // свои byBranch тем же кодом (один вердикт salonStatus, один способ визитов/выручки/суммы).
  const addBranchStats = (b: ReturnType<typeof mkB>, recs: RecRow[]) => {
    const st = salonStatus(recs); // не null: в филиале есть хотя бы одна запись
    b.qualified++;
    if (st === 'came') b.won++;
    if (st === 'awaiting') b.awaiting++;
    if (st === 'no_show') b.noShow++;
    if (st === 'cancelled') b.cancelled++;
    for (const r of recs) if (r.won) { b.visits++; b.revenue += Number(r.price ?? 0); }
    for (const r of recs) if (!r.deleted) b.bookedSum += Number(r.price ?? 0);
  };
  const addBranches = (m: BMap, c: RecGroup) => {
    const recsOf: Record<string, RecRow[]> = {};
    for (const r of c.altegioRecords) (recsOf[r.locationId] ||= []).push(r);
    for (const loc of Object.keys(recsOf)) addBranchStats((m[loc] ||= mkB()), recsOf[loc]);
  };
  for (const c of convs) {
    const st = salonStatus(c.altegioRecords); // один вердикт на заявку — и в итоги, и в разрез дней
    const ad = (byAd[c.sourceAdId!] ||= { ...mk(), source: 'whatsapp', byBranch: {} });
    add(ad, c, st);
    add(wa, c, st);
    addBranches(ad.byBranch, c);
    addBranches(byBranch, c);
    const day = c.firstMessageAt ? almatyDayString(Math.floor(c.firstMessageAt.getTime() / 1000)) : null;
    bumpDay(byAdDay, c.sourceAdId!, day, st);
    bumpDay(bySourceDay, 'whatsapp', day, st);
  }
  const branches = await altegioBranches(tenantId);

  // Сверка с Altegio: сколько записей СОЗДАНО за период и куда они легли относительно рекламы.
  // Снимает конфликт «в Altegio 10 записей, а на дашборде записались 0»: когорта дашборда —
  // рекламные чаты ПЕРИОДА, а записи создают и постоянники, и повторные рекламные клиенты
  // (чей чат старше периода). Без WhatsApp-чата — прямые визиты/звонки, атрибуции нет в принципе.
  const periodRecords = await fetchAltegioRecords(tenantId, from, to);
  // Весь салон за период ПО ДАТЕ ВИЗИТА (клиент сверяет с отчётом Altegio, который считает весь
  // салон, а не только клиентов с рекламы): визиты и выручка всех источников записей. Визит = won
  // classifyAltegioRecord у живой записи (единая точка истины, AGENTS §4), выручка = сумма записи.
  const { stage, extra } = await loadAltegioConfig(tenantId);
  const tVis = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { altegioLocationIds: true } });
  const visLocs = Array.isArray(tVis?.altegioLocationIds) ? (tVis!.altegioLocationIds as unknown[]).map(Number).filter(Number.isFinite) : [];
  const visitRecords: AltegioAppointment[] = [];
  for (const loc of visLocs) {
    try {
      visitRecords.push(...await listAppointments(loc, { start_date: from, end_date: to, with_deleted: 1 }));
    } catch (e) {
      log.warn({ tenantId, loc, err: (e as Error).message }, 'altegio salon visits: филиал скипнут (подписка/доступ)');
    }
  }
  const recIds = [...new Set([...periodRecords, ...visitRecords].map((r) => String(r.id)))];
  const recLinks = recIds.length
    ? await prisma.altegioRecord.findMany({
        where: { tenantId, recordId: { in: recIds } },
        select: { recordId: true, conversationId: true },
      })
    : [];
  const recConvById = new Map(
    recLinks.length
      ? (await prisma.conversation.findMany({
          where: { id: { in: [...new Set(recLinks.map((l) => l.conversationId))] } },
          select: { id: true, sourceAdId: true, firstMessageAt: true },
        })).map((c) => [c.id, c])
      : [],
  );
  const recConvOf = new Map(recLinks.map((l) => [l.recordId, l.conversationId]));
  // Taplink в шапке профиля (решение владельца 28.10): на кнопках WhatsApp страницы Taplink стоят
  // готовые тексты — первое входящее сообщение переписки начинается с такого → человек пришёл из
  // Taplink. Креатив по нему неизвестен, поэтому это ПОДМНОЖЕСТВО organic (organic и total не меняются).
  // Префиксов нет (taplinkPrefixes в altegioExtra отсутствует или пуст) — полей taplink в ответе нет.
  const extraAny = extra as AltegioExtra & { taplinkPrefixes?: unknown };
  const taplinkPrefixes = (Array.isArray(extraAny.taplinkPrefixes) ? extraAny.taplinkPrefixes : [])
    .map((p) => String(p).trim().toLowerCase()).filter(Boolean);
  const taplinkConvIds = new Set<string>();
  if (taplinkPrefixes.length && recConvById.size) {
    // Первое входящее сообщение каждой переписки одним запросом (DISTINCT ON — Postgres).
    // $queryRaw отдаёт имена колонок как есть: без AS "conversationId" поле приходит undefined,
    // и «Сверка» молча показывает Taplink 0 (поймано на живых данных Luma 28.10).
    const firsts = await prisma.$queryRaw<{ conversationId: string; text: string | null }[]>`
      SELECT DISTINCT ON (conversation_id) conversation_id AS "conversationId", text
      FROM messages
      WHERE tenant_id = ${tenantId} AND conversation_id IN (${Prisma.join([...recConvById.keys()])}) AND from_me = false
      ORDER BY conversation_id, timestamp ASC, id ASC`;
    for (const f of firsts) {
      if (recConvById.get(f.conversationId)?.sourceAdId) continue;   // корзина не organic — не Taplink
      const text = (f.text || '').trim().toLowerCase();
      if (text && taplinkPrefixes.some((p) => text.startsWith(p))) taplinkConvIds.add(f.conversationId);
    }
  }
  const isTaplink = (r: AltegioAppointment) => {
    const convId = recConvOf.get(String(r.id));
    return convId != null && taplinkConvIds.has(convId);
  };
  // Второй путь с Taplink — кнопка онлайн-записи Altegio: Altegio помечает такую запись online и
  // отдаёт from_url со страницей, откуда пришли («luma.taplink.ws/» и т.п.). Тоже только
  // при настроенных префиксах. В «Сверке» такая запись лежит в своей корзине: без переписки — taplinkOnline,
  // у человека с органической перепиской (писал без шаблона) — taplink внутри organic; реклама остаётся рекламой.
  const isTaplinkOnline = (r: AltegioAppointment) =>
    taplinkPrefixes.length > 0 && Boolean(r.online) && /taplink\./i.test(r.from_url || '');
  // organic из Taplink: переписка началась с шаблона кнопки ИЛИ запись сделана онлайн-записью со страницы Taplink.
  const isTaplinkOrganic = (r: AltegioAppointment) => isTaplink(r) || isTaplinkOnline(r);
  // Источник записи — та же связь с перепиской, что у сверки: нет связи = без переписки,
  // нет sourceAdId = органика (WhatsApp без рекламы), первое сообщение в периоде = реклама новые,
  // иначе реклама повторные.
  const bucketOf = (r: AltegioAppointment) => {
    const convId = recConvOf.get(String(r.id));
    const conv = convId ? recConvById.get(convId) : null;
    return !conv ? 'unmatched' as const
      : !conv.sourceAdId ? 'organic' as const
      : conv.firstMessageAt && conv.firstMessageAt >= fromD && conv.firstMessageAt <= toD ? 'adNew' as const : 'adRepeat' as const;
  };
  // Счётчики источников: taplink/taplinkOnline появляются только у тенантов с taplinkPrefixes
  // (иначе полей нет). taplink — подмножество organic, taplinkOnline — подмножество unmatched.
  type SrcCounts = { total: number; adNew: number; adRepeat: number; organic: number; unmatched: number; taplink?: number; taplinkOnline?: number };
  const mkSrc = (): SrcCounts => taplinkPrefixes.length
    ? { total: 0, adNew: 0, adRepeat: 0, organic: 0, unmatched: 0, taplink: 0, taplinkOnline: 0 }
    : { total: 0, adNew: 0, adRepeat: 0, organic: 0, unmatched: 0 };
  const recordsSummary: SrcCounts = { ...mkSrc(), total: periodRecords.length };
  // Та же классификация по филиалу записи (company_id): «Сверка с Altegio» и «Доля рекламы»
  // при выбранном филиале показывают цифры филиала. Инвариант: Σ по филиалам = recordsSummary.
  const recordsSummaryByBranch: Record<string, SrcCounts> = {};
  for (const r of periodRecords) {
    const bucket = bucketOf(r);
    recordsSummary[bucket]++;
    const sB = (recordsSummaryByBranch[String(r.company_id)] ||= mkSrc());
    sB.total++; sB[bucket]++;
    if (bucket === 'organic' && isTaplinkOrganic(r)) { recordsSummary.taplink!++; sB.taplink!++; }
    if (bucket === 'unmatched' && isTaplinkOnline(r)) { recordsSummary.taplinkOnline!++; sB.taplinkOnline!++; }
  }
  // Весь салон: визиты и выручка по тем же четырём источникам. total = сумма четырёх;
  // Σ по филиалам = общий (визит принадлежит ровно одному филиалу записи).
  const mkSalon = (): { visits: SrcCounts; revenue: SrcCounts } => ({ visits: mkSrc(), revenue: mkSrc() });
  const salonSummary = mkSalon();
  const salonSummaryByBranch: Record<string, ReturnType<typeof mkSalon>> = {};
  for (const r of visitRecords) {
    if (r.deleted === true || r.deleted === 1) continue;
    if (!classifyAltegioRecord(r, stage, extra).won) continue;
    const price = appointmentPrice(r);
    const bucket = bucketOf(r);
    const tl = bucket === 'organic' && isTaplinkOrganic(r);
    const tlo = bucket === 'unmatched' && isTaplinkOnline(r);
    const sum = (s: typeof salonSummary) => {
      s.visits.total++; s.visits[bucket]++;
      s.revenue.total += price; s.revenue[bucket] += price;
      if (tl) { s.visits.taplink!++; s.revenue.taplink! += price; }
      if (tlo) { s.visits.taplinkOnline!++; s.revenue.taplinkOnline! += price; }
    };
    sum(salonSummary);
    const sB = (salonSummaryByBranch[String(r.company_id)] ||= mkSalon());
    sum(sB);
  }

  // Новые клиенты салона за период: записавшиеся в периоде (без удалённых), у которых ПЕРВОЕ
  // появление в Altegio по ЛЮБОЙ записи пришлось на этот период. Снимает конфликт «в Altegio 87
  // записей новых, на дашборде 10»: раньше видели только клиентов, дошедших до переписки.
  // people — уникальные люди (ключ телефона); клиент новый, если first_at >= начала периода,
  // а без строки в first_seen — по дате самой записи (синк/вебхуки/бэкфилл уже отметили её).
  // Источник человека — бакет его ПЕРВОЙ записи периода (по create_date), тем же bucketOf.
  type NewBuckets = { adNew: number; adRepeat: number; organic: number; unmatched: number; taplink?: number; taplinkOnline?: number };
  const mkNew = (): { people: number; records: number; byBucket: NewBuckets } => ({
    people: 0, records: 0,
    byBucket: taplinkPrefixes.length
      ? { adNew: 0, adRepeat: 0, organic: 0, unmatched: 0, taplink: 0, taplinkOnline: 0 }
      : { adNew: 0, adRepeat: 0, organic: 0, unmatched: 0 },
  });
  const newClientsSummary = mkNew();
  const newClientsSummaryByBranch: Record<string, ReturnType<typeof mkNew>> = {};
  {
    const liveRecords = periodRecords.filter((r) => !(r.deleted === true || r.deleted === 1));
    const keyOf = new Map<AltegioAppointment, string>();
    for (const r of liveRecords) {
      const key = phoneKey(r.client?.phone);
      if (key && recordFirstAt(r)) keyOf.set(r, key);
    }
    const firstRows = keyOf.size
      ? await prisma.altegioClientFirstSeen.findMany({
          where: { tenantId, phoneKey: { in: [...new Set(keyOf.values())] } },
          select: { phoneKey: true, firstAt: true },
        })
      : [];
    const firstAtOf = new Map(firstRows.map((s) => [s.phoneKey, s.firstAt]));
    // Первая запись периода человека (по create_date) — её источник и филиал идут за человеком.
    const createdOf = (r: AltegioAppointment) => new Date(r.create_date ?? 'invalid').getTime() || 0;
    const firstRecOf = new Map<string, AltegioAppointment>();
    for (const r of liveRecords) {
      const key = keyOf.get(r);
      if (!key) continue;
      const prev = firstRecOf.get(key);
      if (!prev || createdOf(r) < createdOf(prev)) firstRecOf.set(key, r);
    }
    const seenPeople = new Set<string>();
    for (const r of liveRecords) {
      const key = keyOf.get(r);
      if (!key) continue;
      const firstAt = firstAtOf.get(key) ?? recordFirstAt(r)!;
      if (firstAt.getTime() < fromD.getTime()) continue; // был до периода — постоянный
      newClientsSummary.records++;
      (newClientsSummaryByBranch[String(r.company_id)] ||= mkNew()).records++;
      if (seenPeople.has(key)) continue; // человек один раз: люди, а не записи
      seenPeople.add(key);
      const first = firstRecOf.get(key)!;
      const bucket = bucketOf(first);
      newClientsSummary.people++; newClientsSummary.byBucket[bucket]++;
      const sB = (newClientsSummaryByBranch[String(first.company_id)] ||= mkNew());
      sB.people++; sB.byBucket[bucket]++;
      if (bucket === 'organic' && isTaplinkOrganic(first)) { newClientsSummary.byBucket.taplink!++; sB.byBucket.taplink!++; }
      if (bucket === 'unmatched' && isTaplinkOnline(first)) { newClientsSummary.byBucket.taplinkOnline!++; sB.byBucket.taplinkOnline!++; }
    }
  }

  // Когортная воронка Taplink (только при префиксах): два пути с одной страницы. wa — кнопка
  // WhatsApp с готовым текстом (organic-переписки периода, чьё первое входящее сообщение начинается
  // с префикса); online — кнопка онлайн-записи Altegio (записи периода с online и from_url на taplink.,
  // кроме рекламных и записей переписок wa). Люди группируются по телефону: заявка = человек, как в герое.
  // С рекламой эти цифры не пересекаются: переписка с sourceAdId и запись с линком в рекламную
  // переписку сюда не попадают.
  let taplinkFunnel: { wa: Agg; online: Agg; byBranch: Record<string, { wa: ReturnType<typeof mkB>; online: ReturnType<typeof mkB> }> } | undefined;
  if (taplinkPrefixes.length) {
    const tf = { wa: mk(), online: mk(), byBranch: {} as Record<string, { wa: ReturnType<typeof mkB>; online: ReturnType<typeof mkB> }> };
    const addTfBranches = (ch: 'wa' | 'online', recs: RecRow[]) => {
      const recsOf: Record<string, RecRow[]> = {};
      for (const r of recs) (recsOf[r.locationId] ||= []).push(r);
      for (const loc of Object.keys(recsOf)) {
        if (!tf.byBranch[loc]) tf.byBranch[loc] = { wa: mkB(), online: mkB() };
        addBranchStats(tf.byBranch[loc][ch], recsOf[loc]);
      }
    };
    // Первое входящее сообщение каждой ОРГАНИЧЕСКОЙ переписки периода одним SQL: JOIN вместо
    // IN-списка, DISTINCT ON берёт самое раннее (timestamp, затем id). Префикс сверяем в JS:
    // в SQL это был бы LIKE с экранированием %/_ из текста кнопки.
    const waRows = await prisma.$queryRaw<{ conversationId: string; text: string | null }[]>`
      SELECT DISTINCT ON (m.conversation_id) m.conversation_id AS "conversationId", m.text
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE m.tenant_id = ${tenantId} AND m.from_me = false
        AND c.source_ad_id IS NULL AND c.first_message_at >= ${fromD} AND c.first_message_at <= ${toD}
      ORDER BY m.conversation_id, m.timestamp ASC, m.id ASC`;
    const waConvIds = waRows
      .map((row) => { const text = (row.text || '').trim().toLowerCase(); return text && taplinkPrefixes.some((p) => text.startsWith(p)) ? row.conversationId : null; })
      .filter((id): id is string => id != null);
    const waConvs: RecGroup[] = waConvIds.length
      ? await prisma.conversation.findMany({
          where: { tenantId, id: { in: waConvIds } },
          select: { sourceAdId: true, firstMessageAt: true, altegioRecords: { select: { attendance: true, deleted: true, won: true, price: true, locationId: true } } },
        })
      : [];
    for (const c of waConvs) {
      add(tf.wa, c, salonStatus(c.altegioRecords));
      addTfBranches('wa', c.altegioRecords);
    }
    // Онлайн-записи со страницы Taplink: без переписки и у людей с органической перепиской без шаблона
    // (до 28.10 вторые терялись: за 15–27.10 у Luma 6 из 9). Не берём рекламные (своя воронка) и записи
    // переписок wa (уже посчитаны там — один человек не идёт дважды). Группируем по человеку (телефон,
    // без него — запись). Вердикт визита — только classifyAltegioRecord (единая точка истины, AGENTS §4).
    const waSet = new Set(waConvIds);
    const onlineByPerson = new Map<string, RecRow[]>();
    for (const r of periodRecords) {
      if (!isTaplinkOnline(r)) continue;
      const bucket = bucketOf(r);
      if (bucket === 'adNew' || bucket === 'adRepeat') continue;
      const convId = recConvOf.get(String(r.id));
      if (convId && waSet.has(convId)) continue;
      const deleted = r.deleted === true || r.deleted === 1;
      const row: RecRow = {
        attendance: Number(r.attendance ?? 0),
        deleted,
        won: !deleted && classifyAltegioRecord(r, stage, extra).won,
        price: appointmentPrice(r),
        locationId: String(r.company_id),
      };
      const key = phoneKey(r.client?.phone) || ('rec:' + r.id);
      const list = onlineByPerson.get(key);
      if (list) list.push(row); else onlineByPerson.set(key, [row]);
    }
    for (const recs of onlineByPerson.values()) {
      add(tf.online, { altegioRecords: recs }, salonStatus(recs));
      addTfBranches('online', recs);
    }
    taplinkFunnel = tf;
  }

  log.info({ tenantId, from, to, leads: wa.leads, booked: wa.qualified, came: wa.won, records: recordsSummary }, 'altegio crm-leads done');
  return {
    vocab: 'salon' as const,
    total: wa.leads, qualified: wa.qualified, won: wa.won, revenue: wa.revenue, bookedSum: wa.bookedSum, visits: wa.visits,
    awaiting: wa.awaiting, noShow: wa.noShow, cancelled: wa.cancelled,
    notReachedQual: 0, inWork: wa.inWork,
    bySource: { facebook: mk(), tiktok: mk(), whatsapp: wa, untagged: mk() },
    byAd, byAdDay, bySourceDay, stages: [], lostReasons: [],
    branches, byBranch,
    recordsSummary, recordsSummaryByBranch,
    salonSummary, salonSummaryByBranch,
    newClientsSummary, newClientsSummaryByBranch,
    ...(taplinkFunnel ? { taplinkFunnel } : {}),
  };
}
