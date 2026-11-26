// Фоновая авто-отправка CAPI-событий: сделка (привязанная к рекламе по ctwa_clid) дошла до
// размеченного этапа воронки → шлём в пиксель событие этого этапа (карта capiEventMap). Meta
// оптимизирует WhatsApp-рекламу под качественных лидов.
//
// Дедуп: одно событие на (тенант, сделка, этап) — таблица CapiSentEvent + event_id в Meta.
// «Дошёл до этапа» = текущий этап сделки по sort не раньше размеченного (порог), и сделка не в
// отказе. Матч 100% по ctwa_clid из переписки. Опт-ин: только capiEnabled=true.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import { createBitrixAdapter } from '../connectors/bitrix-adapter.ts';
import { buildEvent, sendEvents, META_EVENT_NAME_MAX } from '../services/capi.ts';
import { bmEvent, bmPixelKey, bmReady, parseCapiBm, type CapiBmConfig } from '../services/capi-bm.ts';
import { Prisma } from '@prisma/client';
import { last10 } from '../lib/phone.ts';
import { almatyDayString } from '../lib/date-window.ts';
import { adSourcedBitrixDeals } from '../services/bitrix-funnel.ts';
import { altegioPipeline, appointmentToDeal, classifyAltegioRecord, type AltegioExtra } from '../connectors/altegio-adapter.ts';
import type { AltegioAppointment } from '../services/altegio-client.ts';
import type { SavedStageConfig } from '../connectors/types.ts';

const log = logger.child({ component: 'capi-dispatch' });

const CRON_INTERVAL_MS = 10 * 60 * 1000; // каждые 10 минут
const FIRST_DELAY_MS = 150 * 1000;       // первый прогон через 2.5 мин после старта

let timer: NodeJS.Timeout | null = null;

export interface DispatchResult {
  tenants: number; deals: number; sent: number; alreadySent: number;
  /** Рекламные сделки amo старше окна sinceDays: в пиксель не идут, число видно в ответе и журнале. */
  skippedOld: number;
  byEvent: Record<string, number>; dryRun: boolean;
}

/** Окно истории по умолчанию, дни: и для крона, и для кнопки «Догрузить историю». Bitrix24 180 как раньше;
 *  amoCRM и Altegio 30 (решение владельца 23.10.2026): конверсии старше 7 дней Meta не атрибутирует к клику,
 *  а в отчётах они ложатся «на сегодня». override (sinceDays) перекрывает умолчание. */
export function capiWindowDays(crmType: string, override?: number): number {
  return override ?? (crmType === 'bitrix24' ? 180 : 30);
}

/** Ключ в capi_backfill_runs.by_event для числа «пропущено: старше окна». Отдельной колонки нет
 *  (миграция — решение владельца), поэтому живёт в том же JSON; UI рисует его отдельной строкой. */
export const SKIPPED_OLD_KEY = '_skippedOld';

/** Bitrix ctwa-путь: контактов на один findDealsByContact и потолок сделок тенанта за прогон
 *  (инцидент 27–28.10, OOM прод-контейнера на 4 020 контактах pec одним запросом). */
export const CAPI_CONTACT_CHUNK = 100;
export const CAPI_MAX_ITEMS = 20_000;

interface StageMetaEntry { pipelineId: string; sort: number; kind: string }

/** Какие размеченные этапы «достигнуты» сделкой → [{stageId, eventName, value}] (ДО дедупа).
 *  Отказный этап засчитывается только если сделка ИМЕННО на нём (отказы сортируются после денег —
 *  порог по sort тут не работает); форвардный — сделка не в отказе и прошла порог по sort.
 *  Чистая функция — ядро логики диспетчера, покрыто тестами (capi-dispatch.test.ts). */
export function stagesReachedFor(
  deal: { statusId: string; pipelineId: string; price: number },
  stageMeta: Map<string, StageMetaEntry>,
  eventMap: Record<string, string>,
  saleStages: Set<string>,
): { stageId: string; eventName: string; value: number | null }[] {
  const dm = stageMeta.get(deal.statusId);
  if (!dm) return [];
  const out: { stageId: string; eventName: string; value: number | null }[] = [];
  for (const [stageId, eventName] of Object.entries(eventMap)) {
    const mm = stageMeta.get(stageId);
    if (!mm || mm.pipelineId !== deal.pipelineId) continue;
    const reached = mm.kind === 'loss' ? deal.statusId === stageId : (dm.kind !== 'loss' && dm.sort >= mm.sort);
    if (!reached) continue;
    out.push({ stageId, eventName, value: saleStages.has(stageId) ? (deal.price || null) : null });
  }
  return out;
}

export interface CapiItem {
  id: string; statusId: string; pipelineId: string; price: number; phone: string | null; ctwaClid: string | null;
  /** Статус — продажа, но доп. критерии конструктора её сняли (нет оплаты / сумма ниже порога). */
  saleBlocked?: boolean;
  /** Этап, который сделка заведомо проходила, хотя стоит сейчас ниже или в отказе (amo: «был квал —
   *  квал навсегда», флаг is_qualified в crm_leads). Даёт события пройденных этапов до него. */
  alsoReachedStatusId?: string;
}

/** Altegio: какие записи уходят в пиксель. Только записи РЕКЛАМНЫХ переписок, созданные не раньше
 *  первого сообщения (решение владельца 16.10.2026). Раньше уходили все записи салона с телефоном:
 *  за 30 дней ~1 400 событий по постоянным клиентам при одной записи с рекламы — пиксель учился
 *  не на тех людях, а Meta получала хеши телефонов всей базы. Продажа — по тому же вердикту, что
 *  дашборд (classifyAltegioRecord): критерии оплаты/суммы действуют и здесь. */
export function altegioCapiItems(
  records: AltegioAppointment[],
  adConvs: { contactPhone: string | null; firstMessageAt: Date | null; ctwaClid: string | null }[],
  stage: SavedStageConfig,
  extra: AltegioExtra | null,
  /** Записи НОВЫХ клиентов салона без рекламной переписки (решение владельца 02.11.2026): люди из
   *  рекламы на профиль Instagram пишут в Direct, звонят или записываются онлайн — переписки с меткой
   *  нет, и без этого трафиковым кампаниям нечего было приписывать. Постоянные не уходят (решение 16.10
   *  в силе). Предикат решает, новый ли клиент и свежая ли запись; событие — без ctwa_clid (матч по телефону). */
  isFreshNewClient?: (rec: AltegioAppointment) => boolean,
): CapiItem[] {
  const last10 = (p: string | null) => String(p ?? '').replace(/\D/g, '').slice(-10);
  const byPhone = new Map<string, { first: Date; ctwa: string | null }[]>(); // свежие первыми
  for (const c of adConvs) {
    const key = last10(c.contactPhone);
    if (key.length !== 10 || !c.firstMessageAt) continue;
    const ctwa = c.ctwaClid;
    (byPhone.get(key) ?? byPhone.set(key, []).get(key)!).push({ first: c.firstMessageAt, ctwa: ctwa ? String(ctwa) : null });
  }
  const out: CapiItem[] = [];
  for (const rec of records) {
    const d = appointmentToDeal(rec);
    const booked = rec.create_date ? new Date(rec.create_date) : null;
    if (!d.phone || !booked || Number.isNaN(booked.getTime())) continue;
    const conv = byPhone.get(last10(d.phone))?.find((c) => c.first.getTime() <= booked.getTime());
    if (!conv && !isFreshNewClient?.(rec)) continue;
    const saleBlocked = classifyAltegioRecord(rec, stage, null).won && !classifyAltegioRecord(rec, stage, extra).won;
    out.push({ id: d.id, statusId: d.statusId, pipelineId: d.pipelineId, price: d.price, phone: d.phone, ctwaClid: conv?.ctwa ?? null, saleBlocked });
  }
  return out;
}

export interface AmoLeadRow {
  amoLeadId: string; pipelineId: number | null; statusId: number | null;
  price: unknown; priceCurrency: string | null; contactPhone: string | null;
  source: string; sourceAdId: string | null; isQualified: boolean;
  createdAtAmo: Date | null; closedAtAmo: Date | null;
}
export interface AmoAdConv { amoLeadId: string | null; contactPhone: string | null; firstMessageAt: Date | null; ctwaClid: string | null }

/** amoCRM: какие сделки из crm_leads уходят в пиксель. Рекламная сделка = переписка, привязанная к ней
 *  (conversations.amo_lead_id, как на дашборде), ИЛИ переписка с тем же телефоном, начатая не позже создания
 *  сделки (как у Altegio), ИЛИ метка объявления у самой сделки (sourceAdId). TikTok-сделки в пиксель Meta
 *  не идут. price — сразу в тенге: валюта сделки × курс дня закрытия (как выручка дашборда); курса нет —
 *  price=0, событие уйдёт без суммы, а не с суммой в чужой валюте. rateOf(валюта, день|null) → KZT за 1. */
export function amoCapiItems(
  leads: AmoLeadRow[],
  adConvs: AmoAdConv[],
  rateOf: (currency: string, day: string | null) => number,
  qualFloor: Map<string, string>,
): CapiItem[] {
  const byLead = new Map<string, AmoAdConv>();
  const byPhone = new Map<string, AmoAdConv[]>(); // свежие первыми (вход отсортирован по firstMessageAt desc)
  for (const c of adConvs) {
    if (c.amoLeadId) byLead.set(c.amoLeadId, c);
    const key = last10(c.contactPhone);
    if (key.length === 10 && c.firstMessageAt) (byPhone.get(key) ?? byPhone.set(key, []).get(key)!).push(c);
  }
  const out: CapiItem[] = [];
  for (const l of leads) {
    if (l.statusId == null || l.pipelineId == null || l.source === 'tiktok') continue;
    const created = l.createdAtAmo;
    const conv = byLead.get(l.amoLeadId)
      ?? (created ? byPhone.get(last10(l.contactPhone))?.find((c) => c.firstMessageAt!.getTime() <= created.getTime()) : undefined);
    if (!conv && !l.sourceAdId) continue; // не рекламная
    const ctwa = conv?.ctwaClid;
    const rate = rateOf(String(l.priceCurrency || 'KZT').toUpperCase(), l.closedAtAmo ? almatyDayString(Math.floor(l.closedAtAmo.getTime() / 1000)) : null);
    const pipelineId = String(l.pipelineId);
    out.push({
      id: l.amoLeadId, statusId: String(l.statusId), pipelineId,
      price: rate > 0 ? Math.round((Number(l.price) || 0) * rate * 100) / 100 : 0,
      phone: l.contactPhone || conv?.contactPhone || null,
      ctwaClid: ctwa ? String(ctwa) : null,
      ...(l.isQualified && qualFloor.has(pipelineId) ? { alsoReachedStatusId: qualFloor.get(pipelineId) } : {}),
    });
  }
  return out;
}

/** dryRun — считает, ничего не шлёт и не помечает. ignoreEnabled — прогнать без опт-ин-флага.
 *  sinceDays — окно истории (умолчание — capiWindowDays по CRM): phone-путь Bitrix (сайтовые клиенты без
 *  переписок), записи Altegio и сделки amo (создана или закрыта за последние N дней). Все события уходят
 *  датой отправки: Meta принимает event_time не старше 7 дней (action_source=website), а времени перехода
 *  по этапам мы не храним. */
/** Сумма для Meta — в USD (решение владельца 02.11.2026): рекламные кабинеты клиентов в долларах, и
 *  ценность конверсий / ROAS в Ads Manager и Insights должны быть в той же валюте. value этапов приходит
 *  в тенге (amoCRM уже приведён к KZT по курсу дня закрытия, Altegio/Bitrix — в тенге). Курс — из
 *  usdRateToday (всегда > 0: сегодня → последний сохранённый → условный). */
export function kztToUsd(kzt: number | null, kztPerUsd: number): number | null {
  if (kzt == null || !(kztPerUsd > 0)) return null;
  const usd = Math.round((kzt / kztPerUsd) * 100) / 100;
  return usd > 0 ? usd : null;
}

/** Записи новых клиентов без рекламной переписки уходят, только если созданы или с визитом за эти дни:
 *  окно атрибуции Meta — клик за 7 дней до события, а событие уходит с event_time = сейчас. */
export const NEW_CLIENT_FRESH_DAYS = 7;

/** Условный курс на крайний случай (пустая fx_rate / база недоступна). Решение владельца 02.11: сумма
 *  в событии нужна всегда — Meta обучается на ценности; приблизительный курс лучше, чем без суммы. */
export const FALLBACK_KZT_PER_USD = 460;

/** KZT за 1 USD для событий, отправляемых сейчас. Цепочка, чтобы сумма уходила ВСЕГДА:
 *   1) курс на сегодня по Алматы (getFxRates сам подставит последний известный за 30 дней);
 *   2) последний сохранённый курс USD в fx_rate за любую дату;
 *   3) FALLBACK_KZT_PER_USD.
 *  Каждый откат на 2) или 3) — warn в лог: курс НБК должен обновляться кроном fx-rate. */
export async function usdRateToday(): Promise<number> {
  try {
    const { getFxRates } = await import('./fx-rate.ts');
    const day = almatyDayString(Math.floor(Date.now() / 1000));
    const today = (await getFxRates(day, day)).get(day)?.get('USD');
    if (today && today > 0) return today;
    const last = await prisma.fxRate.findFirst({ where: { currency: 'USD' }, orderBy: { date: 'desc' }, select: { toKzt: true, date: true } });
    if (last && last.toKzt > 0) {
      log.warn({ rate: last.toKzt, date: last.date }, 'capi: курса USD за 30 дней нет — беру последний сохранённый');
      return last.toKzt;
    }
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'capi: курсы недоступны');
  }
  log.warn({ rate: FALLBACK_KZT_PER_USD }, 'capi: курса USD нет совсем — беру условный');
  return FALLBACK_KZT_PER_USD;
}

export async function runCapiDispatch(
  opts: { dryRun?: boolean; tenantSlug?: string; ignoreEnabled?: boolean; sinceDays?: number } = {},
): Promise<DispatchResult> {
  const dryRun = !!opts.dryRun;
  const to = new Date().toISOString().slice(0, 10);
  const tenants = await prisma.tenant.findMany({
    where: {
      crmType: { in: ['bitrix24', 'altegio', 'amocrm'] }, deletedAt: null,
      // пиксель (обычный CAPI) или датасет WABA (business_messaging, capi_bm — выкл по умолчанию)
      OR: [{ capiPixelId: { not: null } }, { capiBm: { not: Prisma.DbNull } }],
      ...(opts.ignoreEnabled ? {} : { capiEnabled: true }),
      ...(opts.tenantSlug ? { slug: opts.tenantSlug } : {}),
    },
    select: { id: true, slug: true, crmType: true, capiPixelId: true, capiEventMap: true, capiBm: true },
  });
  let tenantsHit = 0, dealsScanned = 0, sent = 0, alreadySent = 0, skippedOld = 0;
  const byEvent: Record<string, number> = {};

  for (const t of tenants) {
    const map = (t.capiEventMap as Record<string, string>) || {};
    const bm = parseCapiBm(t.capiBm);
    const pixelOn = Object.keys(map).length > 0 && !!t.capiPixelId;
    if (!pixelOn && !bmReady(bm)) continue;
    const pixel = t.capiPixelId ?? ''; // дедуп в разрезе пикселя: смена пикселя → события летят заново
    const sinceDays = capiWindowDays(t.crmType, opts.sinceDays); // окно зависит от CRM
    const from = new Date(Date.now() - sinceDays * 86_400_000).toISOString().slice(0, 10);

    // Статус интеграции (ТЗ §3, коммит 2): один отчёт на тенант за цикл. dryRun — только счёт,
    // статус не пишет. Алерт на переход в error делает сам reportIntegration.
    let reported = false;
    const rep = (ok: boolean, error?: string): void => {
      if (dryRun || reported) return;
      reported = true;
      void reportIntegration(t.id, 'meta_capi', { ok, error });
    };

    const stageMeta = new Map<string, { pipelineId: string; sort: number; kind: string }>();
    // amo: id статусов 142/143 («успешно»/«закрыто») одинаковы во ВСЕХ воронках, поэтому этапы там
    // разбираются по воронке сделки, а не одной общей картой.
    const metaByPipeline = new Map<string, Map<string, StageMetaEntry>>();
    let tSkippedOld = 0;
    const saleStages = new Set<string>();
    type Item = CapiItem;
    const items: Item[] = [];
    let mode: 'ctwa' | 'phone' = 'phone';

    if (t.crmType === 'altegio') {
      // Altegio: сделки = записи филиалов; матч к рекламе — по ТЕЛЕФОНУ клиента записи ↔
      // WhatsApp-переписка (sourceAdId + ctwa_clid). UTM в Altegio нет, «сайтового» пути — тоже.
      const { loadAltegioConfig, fetchAltegioRecords } = await import('../services/altegio-funnel.ts');
      let cfg: Awaited<ReturnType<typeof loadAltegioConfig>>;
      let records: Awaited<ReturnType<typeof fetchAltegioRecords>> = [];
      try {
        cfg = await loadAltegioConfig(t.id);
        records = await fetchAltegioRecords(t.id, from, to);
      } catch (e) {
        log.warn({ tenantId: t.id, err: (e as Error).message }, 'capi: записи Altegio недоступны');
        rep(false, (e as Error).message);
        continue;
      }
      for (const p of [altegioPipeline()]) for (const s of p.statuses) stageMeta.set(s.id, { pipelineId: p.id, sort: s.sort, kind: s.kind });
      if (cfg.stage.saleStatusId != null) saleStages.add(String(cfg.stage.saleStatusId));

      const convs = await prisma.conversation.findMany({
        where: { tenantId: t.id, sourceAdId: { not: null }, contactPhone: { not: null } },
        select: { contactPhone: true, firstMessageAt: true, ctwaClid: true },
        orderBy: { firstMessageAt: 'desc' },
        take: 5000,
      });
      // Новые клиенты салона — тем же правилом, что «Новые клиенты» на дашборде (altegio-funnel):
      // первое появление в Altegio (altegio_client_first_seen, без строки — дата самой записи) не раньше
      // начала окна. Плюс запись свежая (создана или визит за NEW_CLIENT_FRESH_DAYS): событие уходит
      // с event_time = сейчас, а Meta приписывает по клику за 7 дней до события — старая запись
      // приписалась бы объявлению, которое человек увидел уже после неё.
      const { phoneKey, recordFirstAt } = await import('../services/altegio-client-history.ts');
      const keys = [...new Set(records.map((r) => phoneKey(r.client?.phone)).filter((k): k is string => !!k))];
      const firstAtOf = new Map((keys.length
        ? await prisma.altegioClientFirstSeen.findMany({ where: { tenantId: t.id, phoneKey: { in: keys } }, select: { phoneKey: true, firstAt: true } })
        : []).map((s) => [s.phoneKey, s.firstAt]));
      const windowStart = new Date(`${from}T00:00:00+05:00`).getTime();
      const freshFrom = Date.now() - NEW_CLIENT_FRESH_DAYS * 86_400_000;
      const isFreshNewClient = (r: AltegioAppointment): boolean => {
        const key = phoneKey(r.client?.phone);
        const firstAt = (key && firstAtOf.get(key)) || recordFirstAt(r);
        if (!firstAt || firstAt.getTime() < windowStart) return false; // постоянный клиент
        const touched = Math.max(new Date(r.create_date ?? '').getTime() || 0, new Date(r.datetime ?? '').getTime() || 0);
        return touched >= freshFrom;
      };
      const picked = altegioCapiItems(records, convs, cfg.stage, cfg.extra, isFreshNewClient);
      items.push(...picked);
      mode = picked.some((i) => i.ctwaClid) ? 'ctwa' : 'phone';
    } else if (t.crmType === 'amocrm') {
      // amoCRM: сделки берём из зеркала crm_leads (его наполняют синк и вебхуки), за сделками в amo не
      // ходим. В amo читаем только структуру воронок (порядок этапов) — как и дашборд. Этап-продажа и
      // квал-порог — из той же amo_pipeline_config, что у дашборда.
      let pipelines;
      try {
        const { createAmoAdapter } = await import('../connectors/amo-adapter.ts');
        pipelines = await (await createAmoAdapter(t.id)).fetchPipelines();
      } catch (e) { log.warn({ tenantId: t.id, err: (e as Error).message }, 'capi: воронки amo недоступны'); rep(false, (e as Error).message); continue; }
      for (const p of pipelines) {
        const m = new Map<string, StageMetaEntry>();
        for (const s of p.statuses) m.set(s.id, { pipelineId: p.id, sort: s.sort, kind: s.kind });
        metaByPipeline.set(p.id, m);
      }
      const qualFloor = new Map<string, string>(); // воронка → самый ранний квал-этап
      for (const c of await prisma.amoPipelineConfig.findMany({ where: { tenantId: t.id } })) {
        const sale = c.saleStatusId ?? (c.wonStatusId != null ? String(c.wonStatusId) : null); // порог продажи, иначе «успешно» CRM
        if (sale) saleStages.add(sale);
        const m = metaByPipeline.get(String(c.pipelineId));
        const q = ((c.qualifiedStatusIds as unknown[]) || []).map(String).filter((id) => m?.has(id))
          .sort((a, b) => m!.get(a)!.sort - m!.get(b)!.sort)[0];
        if (q) qualFloor.set(String(c.pipelineId), q);
      }

      const sinceDate = new Date(Date.now() - sinceDays * 86_400_000);
      const convs = await prisma.conversation.findMany({
        where: { tenantId: t.id, sourceAdId: { not: null }, OR: [{ amoLeadId: { not: null } }, { contactPhone: { not: null } }] },
        select: { amoLeadId: true, contactPhone: true, firstMessageAt: true, ctwaClid: true },
        orderBy: { firstMessageAt: 'desc' },
        take: 5000,
      });
      const linked = convs.flatMap((c) => (c.amoLeadId ? [c.amoLeadId] : []));
      // Окно: создана ИЛИ закрыта за последние N дней (свежая продажа по старой сделке тоже уходит).
      const leads = await prisma.crmLead.findMany({
        where: {
          tenantId: t.id,
          AND: [
            { OR: [{ createdAtAmo: { gte: sinceDate } }, { closedAtAmo: { gte: sinceDate } }] },
            { OR: [{ sourceAdId: { not: null } }, { contactPhone: { not: null } }, { amoLeadId: { in: linked } }] },
          ],
        },
        select: { amoLeadId: true, pipelineId: true, statusId: true, price: true, priceCurrency: true, contactPhone: true, source: true, sourceAdId: true, isQualified: true, createdAtAmo: true, closedAtAmo: true },
        take: 20000,
      });
      tSkippedOld = await prisma.crmLead.count({
        where: { tenantId: t.id, sourceAdId: { not: null }, NOT: { source: 'tiktok' }, createdAtAmo: { lt: sinceDate }, OR: [{ closedAtAmo: null }, { closedAtAmo: { lt: sinceDate } }] },
      });
      skippedOld += tSkippedOld;

      const { getFxRates } = await import('./fx-rate.ts');
      const fx = await getFxRates(from, to);
      const lastDay = [...fx.keys()].sort().pop();
      const rateOf = (cur: string, day: string | null): number => (fx.get(day ?? '') ?? fx.get(lastDay ?? ''))?.get(cur) ?? 0; // нет курса → без суммы
      const picked = amoCapiItems(leads, convs, rateOf, qualFloor);
      items.push(...picked);
      mode = picked.some((i) => i.ctwaClid) ? 'ctwa' : 'phone';
    } else {
    let adapter;
    try { adapter = await createBitrixAdapter(t.id); }
    catch (e) { log.warn({ tenantId: t.id, err: (e as Error).message }, 'capi: адаптер недоступен'); rep(false, (e as Error).message); continue; }

    let pipelines;
    try { pipelines = await adapter.fetchPipelines(); }
    catch (e) { log.warn({ tenantId: t.id, err: (e as Error).message }, 'capi: воронки недоступны'); rep(false, (e as Error).message); continue; }
    for (const p of pipelines) for (const s of p.statuses) stageMeta.set(s.id, { pipelineId: p.id, sort: s.sort, kind: s.kind });

    // Этапы-продажи (для value) — из той же конфигурации, что дашборд.
    const cfgs = await prisma.amoPipelineConfig.findMany({ where: { tenantId: t.id }, select: { saleStatusId: true } });
    for (const c of cfgs) if (c.saleStatusId) saleStages.add(String(c.saleStatusId));

    // contactId → {ctwaClid, phone} из WhatsApp-переписок (свежая выигрывает). ctwa_clid — из колонки,
    // не из referral_data: там ~30 КБ на переписку (base64-миниатюра объявления), у pec 4 051 переписка
    // → сотни МБ в памяти, прод-контейнер падал по OOM 13 часов (инцидент 27–28.10).
    const convs = await prisma.conversation.findMany({
      where: { tenantId: t.id, bitrixContactId: { not: null }, sourceAdId: { not: null } },
      select: { bitrixContactId: true, contactPhone: true, ctwaClid: true },
      orderBy: { createdAt: 'desc' },
    });
    const info = new Map<string, { ctwaClid: string; phone: string | null }>();
    for (const c of convs) {
      const cid = c.bitrixContactId!; if (info.has(cid)) continue;
      const ctwa = c.ctwaClid || null;
      if (ctwa) info.set(cid, { ctwaClid: ctwa, phone: c.contactPhone });
    }

    // Сид событий. Два взаимоисключающих пути:
    //   ctwa  — WhatsApp-клиент (есть переписки): сделки контактов из переписок, матч по ctwa_clid
    //           (100% привязка к объявлению), телефон — из переписки.
    //   phone — сайтовый клиент без переписок (Radar): рекламные сделки Bitrix (свой кабинет + с
    //           меткой — тот же фильтр, что дашборд), матч по ХЕШУ телефона контакта. Привязки к
    //           конкретному объявлению нет (ни ctwa_clid, ни fbclid) — сигнал слабее, пиксель всё
    //           равно учится «этот человек — квал».
    if (info.size) {
      if (!adapter.findDealsByContact) continue;
      // Пачками по CAPI_CONTACT_CHUNK контактов и только сделки окна (инцидент 27–28.10: у pec 4 020
      // контактов одним запросом, каждая страница batch повторяла фильтр из 4 020 id, прогон съедал
      // >400 МБ, контейнер 512 МБ падал по OOM 13 часов). Больше CAPI_MAX_ITEMS — тенант пропускаем.
      const sinceDate = new Date(Date.now() - sinceDays * 86_400_000);
      const contactIds = [...info.keys()];
      let failed: string | null = null;
      for (let i = 0; i < contactIds.length && !failed; i += CAPI_CONTACT_CHUNK) {
        let deals;
        try { deals = await adapter.findDealsByContact(contactIds.slice(i, i + CAPI_CONTACT_CHUNK)); }
        catch (e) { log.warn({ tenantId: t.id, err: (e as Error).message }, 'capi: сделки недоступны'); failed = (e as Error).message; break; }
        for (const d of deals) {
          if (d.createdAt && d.createdAt < sinceDate) continue;
          const ci = info.get(d.contactId); if (!ci) continue;
          items.push({ id: d.id, statusId: d.statusId, pipelineId: d.pipelineId, price: d.price, phone: ci.phone, ctwaClid: ci.ctwaClid });
        }
        if (items.length > CAPI_MAX_ITEMS) {
          log.warn({ tenantId: t.id, items: items.length }, 'capi: слишком много сделок, отправка остановлена');
          failed = `Слишком много сделок для отправки в пиксель (больше ${CAPI_MAX_ITEMS}), отправка остановлена`;
        }
      }
      if (failed) { rep(false, failed); continue; }
    } else {
      let adDeals;
      try { adDeals = await adSourcedBitrixDeals(t.id, from, to); }
      catch (e) { log.warn({ tenantId: t.id, err: (e as Error).message }, 'capi: рекламные сделки недоступны'); rep(false, (e as Error).message); continue; }
      // Телефон резолвим ТОЛЬКО у сделок, реально дошедших до размеченного этапа — лишних запросов нет.
      const relevant = adDeals.filter((d) => stagesReachedFor(d, stageMeta, map, saleStages).length > 0);
      if (relevant.length && adapter.fetchContactPhones) {
        const phones = await adapter.fetchContactPhones(relevant.map((d) => d.contactId!)).catch(() => new Map<string, string>());
        for (const d of relevant) items.push({ id: d.id, statusId: d.statusId, pipelineId: d.pipelineId, price: d.price, phone: phones.get(d.contactId!) ?? null, ctwaClid: null });
      }
    }
    mode = info.size ? 'ctwa' : 'phone';
    }
    // CAPI for Business Messaging (WABA): те же сделки и этапы, стандартные события, датасет WABA. Выкл по умолчанию.
    if (bmReady(bm) && items.length) {
      const b = await dispatchBm(t.id, bm, items, (it) => metaByPipeline.get(it.pipelineId) ?? stageMeta, saleStages, dryRun);
      sent += b.sent; alreadySent += b.alreadySent;
      for (const [k, v] of Object.entries(b.byEvent)) byEvent[k] = (byEvent[k] || 0) + v;
      if (b.error) rep(false, b.error);
    }
    if (!pixelOn) continue;
    if (!items.length) { rep(true); continue; } // источников дотянулись, рекламных записей нет — «нечего слать» = ok (§3)
    tenantsHit++;

    const sentRows = await prisma.capiSentEvent.findMany({ where: { tenantId: t.id, pixelId: pixel }, select: { dealId: true, stageId: true } });
    const sentSet = new Set(sentRows.map((r) => `${r.dealId}|${r.stageId}`));

    const events: Record<string, any>[] = [];
    const records: { tenantId: string; dealId: string; stageId: string; pixelId: string; eventName: string }[] = [];
    const kztPerUsd = await usdRateToday();
    let tAlready = 0;
    let longName: string | null = null; // первое имя длиннее 50 — для статуса пикселя
    for (const it of items) {
      dealsScanned++;
      const meta = metaByPipeline.get(it.pipelineId) ?? stageMeta;
      const reached = stagesReachedFor(it, meta, map, saleStages);
      if (it.alsoReachedStatusId) {
        for (const r of stagesReachedFor({ ...it, statusId: it.alsoReachedStatusId }, meta, map, saleStages)) {
          if (!reached.some((x) => x.stageId === r.stageId)) reached.push(r);
        }
      }
      for (const r of reached) {
        if (it.saleBlocked && (saleStages.has(r.stageId) || stageMeta.get(r.stageId)?.kind === 'won')) continue;
        const key = `${it.id}|${r.stageId}`;
        if (sentSet.has(key)) { alreadySent++; tAlready++; continue; }
        // Meta принимает длинные имена (events_received), но молча не показывает их в пикселе
        // (инцидент Luma 27.10.2026): не шлём и НЕ помечаем дедуп — починят имя, уйдёт заново.
        if (r.eventName.length > META_EVENT_NAME_MAX) { longName ??= r.eventName; continue; }
        const ev = buildEvent({ eventName: r.eventName, phone: it.phone, ctwaClid: it.ctwaClid, value: kztToUsd(r.value, kztPerUsd), currency: 'USD', eventId: `${it.id}_${r.stageId.replace(/[^A-Za-z0-9]/g, '_')}` });
        // Нечем матчить (ни телефона, ни ctwa_clid) → Meta отклонит ВЕСЬ батч (до 100), валидные
        // события чанка не уйдут, а на след. тике то же пустое событие снова травит батч. Пропускаем
        // и НЕ помечаем дедуп — если телефон появится позже, событие ещё уйдёт.
        if (!ev.user_data.ph && !ev.user_data.ctwa_clid) continue;
        events.push(ev);
        records.push({ tenantId: t.id, dealId: it.id, stageId: r.stageId, pixelId: pixel, eventName: r.eventName });
        byEvent[r.eventName] = (byEvent[r.eventName] || 0) + 1;
        sentSet.add(key);
      }
    }
    if (longName) {
      const msg = `Название события длиннее 50 символов, Meta его не покажет: ${longName}`;
      log.warn({ tenantId: t.id, eventName: longName }, 'capi: событие с именем длиннее 50 символов не отправлено');
      rep(false, msg);
    }
    if (!events.length) { rep(true); continue; } // всё дотянулись, новых событий нет — ok (§3: «нечего слать»)
    if (dryRun) { sent += events.length; continue; }

    // Отправка партиями по 100 + запись дедупа только по факту успешной отправки.
    let tSent = 0;
    let chunkFailed = false;
    for (let i = 0; i < events.length; i += 100) {
      const chunk = events.slice(i, i + 100);
      const res = await sendEvents(t.id, pixel, chunk); // LIVE (без test_event_code)
      if (!res.ok) {
        log.warn({ tenantId: t.id, err: res.error }, 'capi dispatch send failed');
        rep(false, res.error ?? 'отправка в пиксель не прошла');
        chunkFailed = true;
        break;
      }
      tSent += res.received ?? chunk.length;
      await prisma.capiSentEvent.createMany({ data: records.slice(i, i + 100), skipDuplicates: true });
    }
    sent += tSent;
    // Отчёт о статусе пикселя (ТЗ §3): успешная отправка — ok, нечего слать — не пишем
    // (писать ok «в пустоту» значило бы выдавать отсутствие данных за живой пиксель).
    if (!chunkFailed) rep(true);
    // Отчёт о РЕАЛЬНОЙ догрузке (>0 отправлено) — пишем и для кнопки, и для крона (тик, который
    // реально что-то залил). Пустые прогоны (0 новых) в журнал НЕ пишем, чтобы не засорять отчёты.
    if (tSent > 0) {
      const tByEvent: Record<string, number> = {};
      for (const r of records) tByEvent[r.eventName] = (tByEvent[r.eventName] || 0) + 1;
      await prisma.capiBackfillRun.create({ data: {
        tenantId: t.id, pixelId: pixel,         mode,
        deals: items.length, sent: tSent, alreadySent: tAlready, windowDays: sinceDays,
        byEvent: tSkippedOld ? { ...tByEvent, [SKIPPED_OLD_KEY]: tSkippedOld } : tByEvent,
      } }).catch((e) => log.warn({ tenantId: t.id, err: (e as Error).message }, 'capi backfill run log failed'));
    }
  }
  return { tenants: tenantsHit, deals: dealsScanned, sent, alreadySent, skippedOld, byEvent, dryRun };
}

export function startCapiDispatchCron(): void {
  startCapiWaCron();   // CAPI без CRM (WhatsApp) — свой такт раз в минуту
  if (timer) return;
  log.info({ intervalMin: CRON_INTERVAL_MS / 60000 }, 'capi-dispatch cron started');
  setTimeout(() => {
    runCapiDispatch().then((r) => { beat('capi-dispatch', CRON_INTERVAL_MS); if (r.sent > 0) log.info(r, 'capi-dispatch first run'); })
      .catch((e) => { beatFail('capi-dispatch', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'capi-dispatch first run failed'); });
  }, FIRST_DELAY_MS);
  timer = setInterval(() => {
    // Пульс для сторожа (по образцу altegio-sync, D4): 3 ошибочных тика подряд или молчание
    // дольше 2 интервалов → Telegram-алерт сторожа.
    runCapiDispatch().then((r) => { beat('capi-dispatch', CRON_INTERVAL_MS); if (r.sent > 0) log.info(r, 'capi-dispatch tick'); })
      .catch((e) => { beatFail('capi-dispatch', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'capi-dispatch tick failed'); });
  }, CRON_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopCapiDispatchCron(): void {
  stopCapiWaCron();
  if (!timer) return;
  clearInterval(timer); timer = null;
  log.info('capi-dispatch cron stopped');
}

// ═══ CAPI без CRM (WhatsApp): события из переписок → пиксель ═══
// Проект без CRM (services/capi-wa.ts hasNoCrm), реклама ведёт в WhatsApp. Раз в минуту: новые переписки с момента
// включения (не старше 7 дней — так принимает Meta) → «Начата переписка» / «Переписка состоялась». Всё общее с CRM-путём:
// buildEvent/sendEvents (capi.ts), дедуп capi_sent_events (deal_id = wa:<переписка>), статус интеграции meta_capi.
// Плюс журнал capi_wa_log (последние 20 — в админке). Проекты с CRM не трогаем.

export interface CapiWaRun { tenants: number; conversations: number; sent: number; alreadySent: number; noKey: number; failed: number; byEvent: Record<string, number> }

const WA_INTERVAL_MS = 60 * 1000;
let waTimer: NodeJS.Timeout | null = null;

export async function runCapiWa(opts: { tenantId?: string; ignoreEnabled?: boolean; since?: Date; now?: Date; testEventCode?: string } = {}): Promise<CapiWaRun> {
  const { parseCapiWa, waAllowed, isAdConversation, waEventTimes, matchKeys, WA_EVENT_KEYS, WA_STAGE, waDealId, waEventId, MAX_EVENT_AGE_MS } = await import('../services/capi-wa.ts');
  const now = opts.now ?? new Date();
  const res: CapiWaRun = { tenants: 0, conversations: 0, sent: 0, alreadySent: 0, noKey: 0, failed: 0, byEvent: {} };
  const tenants = await prisma.tenant.findMany({
    where: { deletedAt: null, capiPixelId: { not: null }, ...(opts.tenantId ? { id: opts.tenantId } : {}) },
    select: { id: true, slug: true, crmType: true, amoAccessTokenEnc: true, bitrixWebhookUrlEnc: true, capiPixelId: true, capiWa: true },
  });
  for (const t of tenants) {
    if (t.capiWa == null || !t.capiPixelId) continue;
    if (!waAllowed(t)) continue;                                  // проекты с CRM — через runCapiDispatch (если не включено «и при CRM»)
    const cfg = parseCapiWa(t.capiWa);
    if (!cfg.enabled && !opts.ignoreEnabled) continue;
    const on = WA_EVENT_KEYS.filter((k) => cfg.events[k].on);
    if (!on.length) continue;
    const pixel = t.capiPixelId;
    const oldest = now.getTime() - MAX_EVENT_AGE_MS;
    const startAt = Math.max(oldest, (opts.since ?? (cfg.since ? new Date(cfg.since) : now)).getTime());
    const convs = await prisma.conversation.findMany({
      where: {
        tenantId: t.id, firstMessageAt: { gte: new Date(startAt) }, NOT: { chatId: { endsWith: '@g.us' } },
        ...(cfg.adsOnly ? { OR: [{ attributionType: 'ad' }, { ctwaClid: { not: null } }, { sourceAdId: { not: null } }] } : {}),
      },
      select: { id: true, chatId: true, contactPhone: true, ctwaClid: true, attributionType: true, sourceAdId: true },
      orderBy: { firstMessageAt: 'asc' },
      take: 500,
    });
    if (!convs.length) continue;
    res.tenants++;
    const sentRows = await prisma.capiSentEvent.findMany({
      where: { tenantId: t.id, pixelId: pixel, dealId: { in: convs.map((c) => waDealId(c.id)) } }, select: { dealId: true, stageId: true },
    });
    const sentSet = new Set(sentRows.map((r) => `${r.dealId}|${r.stageId}`));

    const events: Record<string, any>[] = [];
    const recs: { tenantId: string; dealId: string; stageId: string; pixelId: string; eventName: string; conversationId: string; key: string }[] = [];
    for (const c of convs) {
      if (cfg.adsOnly && !isAdConversation(c)) continue;
      const todo = on.filter((k) => !sentSet.has(`${waDealId(c.id)}|${WA_STAGE[k]}`));
      res.alreadySent += on.length - todo.length;
      if (!todo.length) continue;
      res.conversations++;
      // Матч: ctwa_clid и/или хеш номера. Нечем (@lid без ctwa_clid) — не шлём и не помечаем: номер может появиться.
      const keys = matchKeys(c);
      if (!keys) { res.noKey++; continue; }
      const msgs = await prisma.message.findMany({
        where: { tenantId: t.id, conversationId: c.id }, orderBy: { timestamp: 'asc' }, take: 80,
        select: { fromMe: true, type: true, text: true, timestamp: true },
      });
      const times = waEventTimes(msgs, cfg.engagedMin);
      for (const k of todo) {
        const at = times[k];
        if (!at || at.getTime() < oldest) continue;               // не случилось или старше окна Meta
        const name = cfg.events[k].name;
        const ev = buildEvent({ eventName: name, phone: keys.phone, ctwaClid: keys.ctwaClid, eventId: waEventId(c.id, k), eventTimeSec: Math.floor(at.getTime() / 1000) });
        if (!ev.user_data.ph && !ev.user_data.ctwa_clid) { res.noKey++; continue; }   // номер не нормализовался
        events.push(ev);
        recs.push({ tenantId: t.id, dealId: waDealId(c.id), stageId: WA_STAGE[k], pixelId: pixel, eventName: name, conversationId: c.id, key: k });
      }
    }
    if (!events.length) continue;
    for (let i = 0; i < events.length; i += 100) {
      const chunk = events.slice(i, i + 100);
      const part = recs.slice(i, i + 100);
      const r = await sendEvents(t.id, pixel, chunk, opts.testEventCode);
      await prisma.capiWaLog.createMany({ data: part.map((x) => ({
        tenantId: t.id, conversationId: x.conversationId, eventKey: x.key, eventName: x.eventName, test: !!opts.testEventCode,
        ok: r.ok, response: r.ok ? `events_received: ${r.received ?? chunk.length}` : `${r.error ?? 'ошибка'}${r.fbtrace ? ` (fbtrace ${r.fbtrace})` : ''}`.slice(0, 500),
      })) }).catch((e) => log.warn({ tenantId: t.id, err: (e as Error).message }, 'capi-wa: журнал не записан'));
      if (!r.ok) {
        res.failed += chunk.length;
        log.warn({ tenantId: t.id, err: r.error }, 'capi-wa: отправка в пиксель не прошла');
        void reportIntegration(t.id, 'meta_capi', { ok: false, error: r.error ?? 'отправка в пиксель не прошла' });
        break;
      }
      if (!opts.testEventCode) {   // тестовые события («Тест событий») дедуп не помечают
        await prisma.capiSentEvent.createMany({ data: part.map(({ tenantId, dealId, stageId, pixelId, eventName }) => ({ tenantId, dealId, stageId, pixelId, eventName })), skipDuplicates: true });
      }
      res.sent += chunk.length;
      for (const x of part) res.byEvent[x.eventName] = (res.byEvent[x.eventName] || 0) + 1;
      void reportIntegration(t.id, 'meta_capi', { ok: true });
    }
    if (res.sent) log.info({ slug: t.slug, sent: res.sent, byEvent: res.byEvent }, 'capi-wa: события переписок отправлены');
  }
  return res;
}

/** «Отправить тестовое событие» (test_event_code из Events Manager → «Тест событий», без влияния на оптимизацию).
 *  Берём свежую переписку с ключом матча; без неё — синтетический номер. Дедуп не помечается. */
export async function sendCapiWaTest(tenantId: string, testEventCode: string, key: 'start' | 'engaged' = 'start'): Promise<{ ok: boolean; received?: number; error?: string; eventName: string; matchedBy: string }> {
  const { parseCapiWa, matchKeys, waEventId } = await import('../services/capi-wa.ts');
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { capiPixelId: true, capiWa: true } });
  const cfg = parseCapiWa(t?.capiWa);
  const eventName = cfg.events[key].name;
  if (!t?.capiPixelId) return { ok: false, error: 'Пиксель не задан', eventName, matchedBy: '-' };
  const c = await prisma.conversation.findFirst({
    where: { tenantId, NOT: { chatId: { endsWith: '@g.us' } }, OR: [{ ctwaClid: { not: null } }, { contactPhone: { not: null } }] },
    orderBy: { firstMessageAt: 'desc' }, select: { id: true, chatId: true, contactPhone: true, ctwaClid: true },
  });
  const keys = (c && matchKeys(c)) || { phone: '+77000000000', ctwaClid: null };
  const ev = buildEvent({ eventName, phone: keys.phone, ctwaClid: keys.ctwaClid, eventId: `${waEventId(c?.id ?? 'test', key)}_test_${Math.floor(Date.now() / 1000)}` });
  const r = await sendEvents(tenantId, t.capiPixelId, [ev], testEventCode);
  await prisma.capiWaLog.create({ data: {
    tenantId, conversationId: c?.id ?? null, eventKey: key, eventName, test: true, ok: r.ok,
    response: r.ok ? `events_received: ${r.received ?? 1} (тест ${testEventCode})` : `${r.error ?? 'ошибка'}`.slice(0, 500),
  } }).catch(() => undefined);
  return { ok: r.ok, received: r.received, error: r.error, eventName, matchedBy: keys.ctwaClid ? 'ctwa_clid' : 'телефон' };
}

export function startCapiWaCron(): void {
  if (waTimer) return;
  log.info({ intervalSec: WA_INTERVAL_MS / 1000 }, 'capi-wa cron started');
  waTimer = setInterval(() => {
    runCapiWa().then((r) => { beat('capi-wa', WA_INTERVAL_MS); if (r.sent || r.failed) log.info(r, 'capi-wa tick'); })
      .catch((e) => { beatFail('capi-wa', WA_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'capi-wa tick failed'); });
  }, WA_INTERVAL_MS);
  if (typeof waTimer.unref === 'function') waTimer.unref();
}
export function stopCapiWaCron(): void {
  if (!waTimer) return;
  clearInterval(waTimer); waTimer = null;
}

/** Отправка business_messaging-событий (датасет WABA) по сделкам, дошедшим до размеченных этапов (stageMap).
 *  Дедуп — capi_sent_events с pixel_id 'bm:<dataset>' (Meta их сама не дедуплицирует). Экспорт — для тестов. */
export async function dispatchBm(
  tenantId: string, bm: CapiBmConfig & { datasetId: string; wabaId: string }, items: CapiItem[],
  metaOf: (it: CapiItem) => Map<string, StageMetaEntry>, saleStages: Set<string>, dryRun: boolean,
): Promise<{ sent: number; alreadySent: number; byEvent: Record<string, number>; error?: string }> {
  const key = bmPixelKey(bm.datasetId);
  const sentRows = await prisma.capiSentEvent.findMany({ where: { tenantId, pixelId: key }, select: { dealId: true, stageId: true } });
  const done = new Set(sentRows.map((r) => `${r.dealId}|${r.stageId}`));
  const kztPerUsd = await usdRateToday();
  const events: Record<string, any>[] = [];
  const recs: { tenantId: string; dealId: string; stageId: string; pixelId: string; eventName: string }[] = [];
  let already = 0;
  for (const it of items) {
    for (const r of stagesReachedFor(it, metaOf(it), bm.stageMap, saleStages)) {
      if (it.saleBlocked && saleStages.has(r.stageId)) continue;
      const k = `${it.id}|${r.stageId}`;
      if (done.has(k)) { already++; continue; }
      const ev = bmEvent({ eventName: bm.stageMap[r.stageId], dealId: it.id, stageId: r.stageId, phone: it.phone, ctwaClid: it.ctwaClid, valueUsd: kztToUsd(r.value, kztPerUsd) }, bm);
      if (!ev) continue;   // нет ctwa_clid и нет page_id+телефона — Meta отклонит; не помечаем
      events.push(ev);
      recs.push({ tenantId, dealId: it.id, stageId: r.stageId, pixelId: key, eventName: r.eventName });
      done.add(k);
    }
  }
  const byEvent: Record<string, number> = {};
  if (dryRun) { for (const r of recs) byEvent[r.eventName] = (byEvent[r.eventName] || 0) + 1; return { sent: events.length, alreadySent: already, byEvent }; }
  let sent = 0;
  for (let i = 0; i < events.length; i += 100) {
    const res = await sendEvents(tenantId, bm.datasetId, events.slice(i, i + 100));
    if (!res.ok) { log.warn({ tenantId, err: res.error }, 'capi-bm: отправка в датасет WABA не прошла'); return { sent, alreadySent: already, byEvent, error: res.error ?? 'business_messaging: отправка не прошла' }; }
    const part = recs.slice(i, i + 100);
    await prisma.capiSentEvent.createMany({ data: part, skipDuplicates: true });
    sent += part.length;
    for (const r of part) byEvent[r.eventName] = (byEvent[r.eventName] || 0) + 1;
  }
  return { sent, alreadySent: already, byEvent };
}
