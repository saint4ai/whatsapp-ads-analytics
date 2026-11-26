// Аналитика переписок WhatsApp для клиентского раздела «Продажи»: скорость первого ответа менеджера,
// конверсия в квал/продажу в разрезе источника и скорости, флаги качества, список переписок и карточка.
// ТОЛЬКО ЧТЕНИЕ.
//
// Без Fastify: чистые функции (метка источника, рабочие часы, разбор одной переписки, агрегаты) + prisma.
// Главный принцип: и сводка, и список считают по ОДНОМУ разбору (analyzeConversation). Поэтому каждая
// цифра сводки совпадает с числом строк в списке с соответствующим фильтром. Список = разбор окна +
// фильтры в памяти, второй реализации правил (SQL-фильтров) нет.
//
// Изоляция тенантов: каждая публичная функция берёт tenantId, ставит его в ALS-контекст (как
// requireTenantApiKey в HTTP-путях) — Prisma-расширение выставляет app.current_tenant, и RLS БД
// замыкает чтение на этот проект. Поверх этого в каждом where стоит явный tenantId.
//
// Время: периоды from/to — календарные дни Almaty (UTC+5, как на дашборде), метки в ответе — Almaty.

import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.ts';
import { tenantStore } from '../lib/tenant-store.ts';
import { almatyDayRange, almatyDayString } from '../lib/date-window.ts';
import { salonStatus } from './altegio-funnel.ts';

// ───────────────────────── общие типы и пороги ─────────────────────────

/** Ошибка во входных данных (период, фильтр, рабочие часы): текст можно показывать пользователю. */
export class AnalyticsInputError extends Error {}

export const MAX_PERIOD_DAYS = 366;
/** Потолок выборки: больше переписок в периоде — считаем по самым свежим и ставим truncated=true. */
export const MAX_CONVERSATIONS = 50_000;
/** Корзина или источник с меньшим числом переписок помечается lowData: по ним выводов не делаем. */
export const MIN_SAMPLE = 10;
const SLA_MIN = 15;          // «ответ позже 15 мин»; неотвеченное моложе этого срока ещё не просрочено
const SLOW_MIN = 60;         // «ответ позже часа», «клиент ждёт больше часа»
const FOLLOWUP_MS = 24 * 3600_000; // «молчание больше суток»
const MAX_TEXT_CHARS = 4000;
const ALMATY_OFFSET_MS = 5 * 3600_000;

/**
 * Выполнить fn в тенант-скоупе (RLS app.current_tenant). Пустой tenantId запрещён: '' RLS пускает ко всем.
 * ВАЖНО: fn должна быть async и ждать (await) запросы Prisma внутри себя. Запрос Prisma ленивый и уходит в БД
 * только при await/then: вернёшь его наружу без await, он выполнится уже вне скоупа, без set_config, и RLS
 * его не замкнёт.
 */
function withTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  if (!tenantId) throw new Error('tenantId обязателен');
  return tenantStore.run({ tenant: tenantId }, fn);
}

/** Время в Almaty с явным смещением: «2026-10-20T14:05:12+05:00». */
export function toAlmatyIso(d: Date | null | undefined): string | null {
  if (!d) return null;
  return new Date(d.getTime() + ALMATY_OFFSET_MS).toISOString().slice(0, 19) + '+05:00';
}

/** Период YYYY-MM-DD..YYYY-MM-DD (дни Almaty) → границы-инстанты. Бросает AnalyticsInputError. */
export function parsePeriod(from: string, to: string): { fromD: Date; toD: Date } {
  // Date не бросает на «2026-02-31»: сверяем день после разбора (31 февраля стало бы 3 марта).
  const valid = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s)
    && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
  if (!valid(from)) throw new AnalyticsInputError(`from: ожидается дата YYYY-MM-DD, получено «${from}»`);
  if (!valid(to)) throw new AnalyticsInputError(`to: ожидается дата YYYY-MM-DD, получено «${to}»`);
  if (from > to) throw new AnalyticsInputError('from не может быть позже to');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > MAX_PERIOD_DAYS) throw new AnalyticsInputError(`период ${days} дн. длиннее лимита ${MAX_PERIOD_DAYS} дн.`);
  return almatyDayRange(from, to);
}

/** CRM проекта и адреса её кабинета (нужны для ссылки «Открыть в CRM»). */
async function crmOf(tenantId: string): Promise<{ crmType: string; hosts: CrmHosts }> {
  const t = await prisma.tenant.findUnique({
    where: { id: tenantId }, select: { crmType: true, amoSubdomain: true, bitrixDomain: true },
  });
  return { crmType: t?.crmType ?? 'amocrm', hosts: { amoSubdomain: t?.amoSubdomain ?? null, bitrixDomain: t?.bitrixDomain ?? null } };
}

// ───────────────────────── ссылка на карточку в CRM ─────────────────────────

export interface CrmHosts { amoSubdomain: string | null; bitrixDomain: string | null }

/**
 * Адрес кабинета CRM из настроек проекта → «host» для https-ссылки, либо null. В настройках бывает
 * «x.amocrm.ru», «https://x.amocrm.ru/» и мусор. Пропускаем только https (или без схемы) и обычное имя
 * хоста: буквы, цифры, точки, дефисы. Любая другая схема (http, javascript, data), путь, порт и пробелы
 * дают null: ссылка собирается только из проверенных частей.
 */
function cleanHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const h = raw.trim().replace(/^https:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(h) ? h : null;
}

/**
 * Ссылка на переписку в CRM клиента. amoCRM: сделка (amoLeadId). Bitrix24: карточка контакта, в ней
 * сделки (bitrixContactId). Altegio и пустые поля: null. Идентификаторы экранируются.
 */
export function crmUrlOf(
  crmType: string,
  ids: { amoLeadId?: string | null; bitrixContactId?: string | null },
  hosts: CrmHosts,
): string | null {
  if (crmType === 'amocrm') {
    const host = cleanHost(hosts.amoSubdomain);
    return host && ids.amoLeadId ? `https://${host}/leads/detail/${encodeURIComponent(ids.amoLeadId)}` : null;
  }
  if (crmType === 'bitrix24') {
    const host = cleanHost(hosts.bitrixDomain);
    return host && ids.bitrixContactId ? `https://${host}/crm/contact/details/${encodeURIComponent(ids.bitrixContactId)}/` : null;
  }
  return null;
}

const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
const rate = (n: number, of: number) => (of ? round(n / of, 3) : null);

// ───────────────────────── источник переписки ─────────────────────────

export type SourceKind = 'ad' | 'site' | 'organic' | 'other';
export const SOURCE_KINDS: readonly SourceKind[] = ['ad', 'site', 'organic', 'other'];

// Типы атрибуции, которые НЕ считаем прямым кликом по рекламе: ручное назначение оператором, добор
// по истории телефона, «неизвестно». Всё это «другое», с объявлением или без.
const INDIRECT_TYPES = ['manual', 'ad_phone', 'unknown'];

/**
 * Метка источника — единственное правило (вердикт «реклама / сайт / органика / другое»).
 * Порядок проверок важен — от более сильной метки к слабой:
 *  ad      — есть sourceAdId (кампания и объявление), атрибуция прямая;
 *  other   — ручная атрибуция, добор по телефону, unknown, либо клик по рекламе без распознанного
 *            объявления (есть только ctwa_clid): органикой это назвать нельзя, рекламой с кампанией тоже;
 *  site    — переписка без рекламы, начавшаяся после заявки с сайта клиента (siteSource ставит
 *            фоновый резолвер, services/site-attribution.ts);
 *  organic — остальное: человек написал сам.
 */
export function sourceKindOf(c: { sourceAdId: string | null; ctwaClid: string | null; attributionType: string | null; siteSource?: string | null }): SourceKind {
  if (c.attributionType && INDIRECT_TYPES.includes(c.attributionType)) return 'other';
  if (c.sourceAdId) return 'ad';
  if (c.ctwaClid) return 'other';
  if (c.siteSource) return 'site';
  return 'organic';
}

// ───────────────────────── рабочие часы ─────────────────────────

export type Clock = 'work' | 'calendar';

export interface WorkHours { startMin: number; endMin: number }
export const DEFAULT_WORK_HOURS: WorkHours = { startMin: 9 * 60, endMin: 21 * 60 };

/** 'HH:MM' → минуты от полуночи. Бросает AnalyticsInputError. */
export function parseHm(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  const min = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  if (!m || Number(m[2]) > 59 || min > 24 * 60) throw new AnalyticsInputError(`время «${s}»: ожидается HH:MM`);
  return min;
}

export function parseWorkHours(w?: { start?: string; end?: string }): WorkHours {
  const wh = {
    startMin: w?.start ? parseHm(w.start) : DEFAULT_WORK_HOURS.startMin,
    endMin: w?.end ? parseHm(w.end) : DEFAULT_WORK_HOURS.endMin,
  };
  if (wh.startMin >= wh.endMin) throw new AnalyticsInputError('workHours: начало должно быть раньше конца');
  return wh;
}

const fmtHm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Накопленные рабочие минуты от эпохи до t (Almaty без DST): целые сутки * длину окна + часть текущих. */
function workMinutesUntil(t: Date, wh: WorkHours): number {
  const local = (t.getTime() + ALMATY_OFFSET_MS) / 60_000;
  const day = Math.floor(local / 1440);
  const inDay = local - day * 1440;
  return day * (wh.endMin - wh.startMin) + Math.min(Math.max(inDay - wh.startMin, 0), wh.endMin - wh.startMin);
}

/** Минуты РАБОЧЕГО времени между a и b: ночь и время вне окна не считаются. Сообщение вне окна = 0 минут ожидания. */
export function workMinutesBetween(a: Date, b: Date, wh: WorkHours = DEFAULT_WORK_HOURS): number {
  return workMinutesUntil(b, wh) - workMinutesUntil(a, wh);
}

const minutesBetween = (a: Date, b: Date, clock: Clock, wh: WorkHours) =>
  clock === 'work' ? workMinutesBetween(a, b, wh) : (b.getTime() - a.getTime()) / 60_000;

// ───────────────────────── разбор одной переписки ─────────────────────────

export type SpeedBucket = 'under5' | 'min5to15' | 'min15to60' | 'over60' | 'no_reply';
export const SPEED_BUCKETS: readonly SpeedBucket[] = ['under5', 'min5to15', 'min15to60', 'over60', 'no_reply'];
/** Для фильтра списка: корзины + «ещё не просрочено» (клиент написал недавно, ждём ответа в пределах 15 мин). */
export type SpeedFilter = SpeedBucket | 'pending';
export const SPEED_FILTERS: readonly SpeedFilter[] = [...SPEED_BUCKETS, 'pending'];

export type QualityFlag = 'no_reply' | 'slow_15' | 'slow_60' | 'waiting' | 'no_followup' | 'no_result';
export const QUALITY_FLAGS: readonly QualityFlag[] = ['no_reply', 'slow_15', 'slow_60', 'waiting', 'no_followup', 'no_result'];
/** Флаги про первый ответ: считаются от переписок, где клиент обратился первым. Остальные флаги: от всех с входящими. */
const RESPONSE_FLAGS: readonly QualityFlag[] = ['no_reply', 'slow_15', 'slow_60'];

export type Outcome = 'closed' | 'open' | 'lost';
export const OUTCOMES: readonly Outcome[] = ['closed', 'open', 'lost'];

type SalonRecord = { attendance: number; deleted: boolean; won: boolean };

/** Сырые факты одной переписки: поля Conversation + первые/последние сообщения по направлениям. */
export interface ConvFacts {
  id: string;
  phone: string | null;
  firstMessageAt: Date | null;
  lastMessageAt: Date | null;
  messagesCount: number;
  sourceAdId: string | null;
  sourceAdName: string | null;
  sourceCampaignId: string | null;
  sourceCampaignName: string | null;
  ctwaClid: string | null;
  attributionType: string | null;
  /** Метка «Сайт» (ставит фоновый резолвер, site-attribution.ts); null — не с сайта/не проверяли. */
  siteSource: string | null;
  siteCampaign: string | null;
  qualifiedAt: Date | null;
  saleCompleted: boolean;
  saleRecordedAt: Date | null;
  saleAmount: number | null;
  saleCurrency: string;
  /** Записи Altegio этой переписки; null — проект на CRM (amo, Bitrix). */
  salon: SalonRecord[] | null;
  /** Ссылка на карточку в CRM клиента (crmUrlOf); нет — null или не задано. */
  crmUrl?: string | null;
  firstIn: Date | null;
  lastIn: Date | null;
  firstOut: Date | null;
  lastOut: Date | null;
}

/** Строка списка: то, что видит пользователь. Время — Almaty, телефон как в базе (клиент видит свои номера целиком). */
export interface ConversationRow {
  id: string;
  phone: string | null;
  firstMessageAt: string | null;
  lastMessageAt: string | null;
  messagesCount: number;
  source: SourceKind;
  attributionType: string | null;
  campaign: { id: string | null; name: string | null } | null;
  ad: { id: string; name: string | null } | null;
  /** Ссылка «Открыть в CRM»: amoCRM — сделка, Bitrix24 — карточка контакта; Altegio и пустые поля — null. */
  crmUrl: string | null;
  /** CRM: new / qualified / sale. Салон: new / booked / came / no_show / cancelled. */
  status: string;
  /** Дошёл до квала (CRM) или записи (салон). */
  qualified: boolean;
  outcome: Outcome;
  /** null — скорость не определяется: менеджер написал первым или входящих сообщений в базе нет. */
  speed: SpeedFilter | null;
  /** Минуты до первого ответа в выбранных часах (clock); null — ответа нет или скорость не определяется. */
  firstResponseMin: number | null;
  /** Минуты, которые клиент ждёт: он написал последним. null — последнее слово за менеджером. */
  waitingMin: number | null;
  flags: QualityFlag[];
}

/** Разбор + внутренние величины для агрегатов. */
export interface Analyzed {
  row: ConversationRow;
  firstInAt: Date | null;
  /** Первый ответ в календарных и в рабочих минутах (оба варианта нужны сводке). */
  calMin: number | null;
  workMin: number | null;
  /** Скорость определяется (клиент обратился первым, входящие есть). */
  speedApplicable: boolean;
  /** Для неотвеченных: сколько уже ждёт, в календарных и рабочих минутах. */
  wait: { cal: number; work: number } | null;
  revenue: { amount: number; currency: string } | null;
}

const ALTEGIO_STATUS_OF: Record<string, string> = {
  came: 'came', awaiting: 'booked', no_show: 'no_show', cancelled: 'cancelled',
};

function bucketOf(min: number): SpeedBucket {
  return min <= 5 ? 'under5' : min <= 15 ? 'min5to15' : min <= 60 ? 'min15to60' : 'over60';
}

/**
 * Единственное место, где решается, что произошло с перепиской. Правила:
 *  - первый ответ: от первого входящего до первого исходящего ПОСЛЕ него; если менеджер написал раньше
 *    клиента (исходящий обзвон), скорость не определяется;
 *  - исход: closed — продажа (CRM) или визит (салон); lost — отказ в CRM / не пришёл или отменил в салоне;
 *    open — остальное. qualified — квал (CRM) или запись (салон);
 *  - флаги — см. QualityFlag. Пороги 15/60 мин считаются в выбранных часах (clock), сутки в календарных.
 */
export function analyzeConversation(f: ConvFacts, o: { now: Date; wh: WorkHours; clock: Clock }): Analyzed {
  const { now, wh, clock } = o;
  const noIncoming = !f.firstIn;
  const managerInitiated = !!f.firstIn && !!f.firstOut && f.firstOut < f.firstIn;
  const speedApplicable = !noIncoming && !managerInitiated;
  const answered = speedApplicable && !!f.firstOut;

  const calMin = answered ? (f.firstOut!.getTime() - f.firstIn!.getTime()) / 60_000 : null;
  const workMin = answered ? workMinutesBetween(f.firstIn!, f.firstOut!, wh) : null;
  const firstResponseMin = clock === 'work' ? workMin : calMin;
  const wait = speedApplicable && !answered
    ? { cal: minutesBetween(f.firstIn!, now, 'calendar', wh), work: workMinutesBetween(f.firstIn!, now, wh) }
    : null;

  let speed: SpeedFilter | null = null;
  if (answered) speed = bucketOf(firstResponseMin!);
  else if (wait) speed = (clock === 'work' ? wait.work : wait.cal) > SLA_MIN ? 'no_reply' : 'pending';

  // Исход и квал.
  const salon = f.salon ? salonStatus(f.salon) : null;
  const closed = f.saleCompleted || salon === 'came';
  const lost = !closed && (f.salon ? salon === 'no_show' || salon === 'cancelled' : f.saleRecordedAt !== null);
  const qualified = closed || f.qualifiedAt !== null || (f.salon ? salon !== null : false);
  const outcome: Outcome = closed ? 'closed' : lost ? 'lost' : 'open';
  const status = f.salon
    ? ALTEGIO_STATUS_OF[salon ?? ''] ?? 'new'
    : f.saleCompleted ? 'sale' : f.qualifiedAt ? 'qualified' : 'new';

  // Клиент ждёт: он написал последним.
  const clientLast = !!f.lastIn && (!f.lastOut || f.lastIn > f.lastOut);
  const waitingMin = clientLast ? minutesBetween(wait ? f.firstIn! : f.lastIn!, now, clock, wh) : null;

  // Флаги качества (все требуют хотя бы одно входящее сообщение).
  const flags: QualityFlag[] = [];
  if (!noIncoming) {
    const endedAt = new Date(Math.max(f.lastIn?.getTime() ?? 0, f.lastOut?.getTime() ?? 0));
    const silentDay = now.getTime() - endedAt.getTime() > FOLLOWUP_MS;
    if (speed === 'no_reply') flags.push('no_reply');
    if (firstResponseMin !== null && firstResponseMin > SLA_MIN) flags.push('slow_15');
    if (firstResponseMin !== null && firstResponseMin > SLOW_MIN) flags.push('slow_60');
    if (waitingMin !== null && waitingMin > SLOW_MIN) flags.push('waiting');
    // Менеджер ответил, клиент замолчал больше суток, и менеджер к нему не вернулся. Если последний
    // исходящий ушёл через сутки и позже последнего входящего, повторное касание уже было.
    if (!closed && f.lastOut && f.lastIn && f.lastOut > f.lastIn
      && f.lastOut.getTime() - f.lastIn.getTime() < FOLLOWUP_MS && silentDay) flags.push('no_followup');
    if (!qualified && !closed && silentDay) flags.push('no_result');
  }

  return {
    row: {
      id: f.id,
      phone: f.phone,
      firstMessageAt: toAlmatyIso(f.firstMessageAt),
      lastMessageAt: toAlmatyIso(f.lastMessageAt),
      messagesCount: f.messagesCount,
      source: sourceKindOf(f),
      attributionType: f.attributionType,
      // У сайтовой переписки кампании из рекламы нет — подпись берётся из UTM кампании заявки с сайта.
      campaign: f.siteSource
        ? (f.siteCampaign ? { id: null, name: f.siteCampaign } : null)
        : f.sourceCampaignId || f.sourceCampaignName ? { id: f.sourceCampaignId, name: f.sourceCampaignName } : null,
      ad: f.sourceAdId ? { id: f.sourceAdId, name: f.sourceAdName } : null,
      crmUrl: f.crmUrl ?? null, status, qualified, outcome, speed,
      firstResponseMin: firstResponseMin === null ? null : round(firstResponseMin, 1),
      waitingMin: waitingMin === null ? null : round(waitingMin, 1),
      flags,
    },
    firstInAt: f.firstIn, calMin, workMin, speedApplicable, wait,
    revenue: f.saleCompleted && f.saleAmount ? { amount: f.saleAmount, currency: f.saleCurrency } : null,
  };
}

// ───────────────────────── загрузка фактов из БД ─────────────────────────

const factsSelect = {
  id: true, contactPhone: true, firstMessageAt: true, lastMessageAt: true, messagesCount: true,
  sourceAdId: true, sourceAdName: true, sourceCampaignId: true, sourceCampaignName: true,
  ctwaClid: true, attributionType: true, siteSource: true, siteCampaign: true,
  qualifiedAt: true, saleCompleted: true, saleRecordedAt: true,
  saleAmount: true, saleCurrency: true, amoLeadId: true, bitrixContactId: true,
} satisfies Prisma.ConversationSelect;

/** Факты по переписке из условия where (окно периода или одна переписка). Три запроса независимо от числа строк. */
async function loadFacts(tenantId: string, where: Prisma.ConversationWhereInput, take: number) {
  const { crmType, hosts } = await crmOf(tenantId);
  const found = await prisma.conversation.findMany({
    where, orderBy: [{ firstMessageAt: 'desc' }, { id: 'desc' }], take: take + 1, select: factsSelect,
  });
  const truncated = found.length > take;
  const convs = truncated ? found.slice(0, take) : found;

  // Первое и последнее сообщение по направлениям: по две строки на переписку, без загрузки текстов.
  const [aggs, salonRows] = await Promise.all([
    prisma.message.groupBy({
      by: ['conversationId', 'fromMe'], where: { tenantId, conversation: where },
      _min: { timestamp: true }, _max: { timestamp: true },
    }),
    crmType === 'altegio'
      ? prisma.altegioRecord.findMany({
          where: { tenantId, conversation: where },
          select: { conversationId: true, attendance: true, deleted: true, won: true },
        })
      : Promise.resolve([] as Array<{ conversationId: string } & SalonRecord>),
  ]);

  const byConv = new Map<string, Pick<ConvFacts, 'firstIn' | 'lastIn' | 'firstOut' | 'lastOut'>>();
  for (const a of aggs) {
    const e = byConv.get(a.conversationId) ?? { firstIn: null, lastIn: null, firstOut: null, lastOut: null };
    if (a.fromMe) { e.firstOut = a._min.timestamp; e.lastOut = a._max.timestamp; }
    else { e.firstIn = a._min.timestamp; e.lastIn = a._max.timestamp; }
    byConv.set(a.conversationId, e);
  }
  const salonBy = new Map<string, SalonRecord[]>();
  for (const r of salonRows) (salonBy.get(r.conversationId) ?? salonBy.set(r.conversationId, []).get(r.conversationId)!).push(r);

  const facts: ConvFacts[] = convs.map((c) => ({
    id: c.id, phone: c.contactPhone, firstMessageAt: c.firstMessageAt, lastMessageAt: c.lastMessageAt,
    messagesCount: c.messagesCount, sourceAdId: c.sourceAdId, sourceAdName: c.sourceAdName,
    sourceCampaignId: c.sourceCampaignId, sourceCampaignName: c.sourceCampaignName, ctwaClid: c.ctwaClid,
    attributionType: c.attributionType, siteSource: c.siteSource, siteCampaign: c.siteCampaign,
    qualifiedAt: c.qualifiedAt, saleCompleted: c.saleCompleted,
    saleRecordedAt: c.saleRecordedAt, saleAmount: c.saleAmount === null ? null : Number(c.saleAmount.toString()),
    saleCurrency: c.saleCurrency,
    salon: crmType === 'altegio' ? salonBy.get(c.id) ?? [] : null,
    crmUrl: crmUrlOf(crmType, c, hosts),
    firstIn: null, lastIn: null, firstOut: null, lastOut: null,
    ...byConv.get(c.id),
  }));
  return { crmType, truncated, facts };
}

export interface WindowOpts {
  from: string;
  to: string;
  /** work — минуты рабочего времени (по умолчанию), calendar — обычные минуты. Влияет на корзины, флаги и фильтры. */
  clock?: Clock;
  workHours?: { start?: string; end?: string };
  /** Для тестов. */
  now?: Date;
}

export interface AnalyzedWindow {
  period: { from: string; to: string; timezone: string };
  crmType: string;
  clock: Clock;
  wh: WorkHours;
  now: Date;
  truncated: boolean;
  records: Analyzed[];
}

/** Переписки, начатые в периоде (по дате первого сообщения), разобранные по правилам. */
export async function analyzeWindow(tenantId: string, opts: WindowOpts): Promise<AnalyzedWindow> {
  return withTenant(tenantId, async () => {
    const { fromD, toD } = parsePeriod(opts.from, opts.to);
    const wh = parseWorkHours(opts.workHours);
    const clock = opts.clock ?? 'work';
    if (clock !== 'work' && clock !== 'calendar') throw new AnalyticsInputError('clock: work или calendar');
    const now = opts.now ?? new Date();
    const { crmType, truncated, facts } = await loadFacts(
      tenantId, { tenantId, firstMessageAt: { gte: fromD, lte: toD } }, MAX_CONVERSATIONS,
    );
    return {
      period: { from: opts.from, to: opts.to, timezone: 'Asia/Almaty (UTC+5)' },
      crmType, clock, wh, now, truncated,
      records: facts.map((f) => analyzeConversation(f, { now, wh, clock })),
    };
  });
}

// ───────────────────────── скорость ответа ─────────────────────────

export interface StatsBlock {
  /** answered + unanswered */
  total: number;
  answered: number;
  /** Ответа нет, и ждут уже дольше 15 минут. */
  unanswered: number;
  unansweredShare: number | null;
  /** Клиент написал недавно (ждёт до 15 минут): ещё не просрочено, в total не входит. */
  pending: number;
  /** Медиана и p90 (ближайший ранг) по отвеченным, минуты. */
  medianMin: number | null;
  p90Min: number | null;
  /** Доли от отвеченных: первый ответ дольше 15 и дольше 60 минут. */
  over15MinShare: number | null;
  over60MinShare: number | null;
}

function toBlock(delays: number[], unanswered: number, pending: number): StatsBlock {
  const s = [...delays].sort((a, b) => a - b);
  const n = s.length;
  const total = n + unanswered;
  const median = n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null;
  return {
    total, answered: n, unanswered, pending,
    unansweredShare: rate(unanswered, total),
    medianMin: median === null ? null : round(median, 1),
    p90Min: n ? round(s[Math.max(Math.ceil(n * 0.9) - 1, 0)], 1) : null,
    over15MinShare: n ? round(s.filter((d) => d > SLA_MIN).length / n, 3) : null,
    over60MinShare: n ? round(s.filter((d) => d > SLOW_MIN).length / n, 3) : null,
  };
}

export interface StatsPair { calendar: StatsBlock; workHours: StatsBlock }

/** Два варианта подряд: календарное время и рабочее. */
function speedPair(list: Analyzed[]): StatsPair {
  const cal: number[] = [], work: number[] = [];
  let calUn = 0, workUn = 0, calPending = 0, workPending = 0;
  for (const a of list) {
    if (!a.speedApplicable) continue;
    if (a.calMin !== null) { cal.push(a.calMin); work.push(a.workMin!); continue; }
    if (a.wait!.cal > SLA_MIN) calUn++; else calPending++;
    if (a.wait!.work > SLA_MIN) workUn++; else workPending++;
  }
  return { calendar: toBlock(cal, calUn, calPending), workHours: toBlock(work, workUn, workPending) };
}

export interface ResponseStatsResult {
  period: AnalyzedWindow['period'];
  workHours: { start: string; end: string };
  truncated: boolean;
  /** Вне расчёта: менеджер написал первым; во входящих нет ни одного сообщения (например, история без текстов в базе). */
  excluded: { managerInitiated: number; noIncoming: number };
  overall: StatsPair;
  bySource: Record<SourceKind, StatsPair>;
  byDay: Array<{ date: string; conversations: number } & StatsPair>;
}

/** Скорость первого ответа менеджера: медиана, p90, без ответа, доли дольше 15 мин и 1 ч. Целиком, по источникам, по дням. */
export function summarizeSpeed(w: AnalyzedWindow): ResponseStatsResult {
  const days = new Map<string, Analyzed[]>();
  for (const a of w.records) {
    if (!a.speedApplicable) continue;
    const d = almatyDayString(Math.floor(a.firstInAt!.getTime() / 1000));
    (days.get(d) ?? days.set(d, []).get(d)!).push(a);
  }
  return {
    period: w.period,
    workHours: { start: fmtHm(w.wh.startMin), end: fmtHm(w.wh.endMin) },
    truncated: w.truncated,
    excluded: {
      managerInitiated: w.records.filter((a) => !a.speedApplicable && a.firstInAt).length,
      noIncoming: w.records.filter((a) => !a.firstInAt).length,
    },
    overall: speedPair(w.records),
    bySource: Object.fromEntries(
      SOURCE_KINDS.map((k) => [k, speedPair(w.records.filter((a) => a.row.source === k))]),
    ) as Record<SourceKind, StatsPair>,
    byDay: [...days.keys()].sort().map((date) => ({ date, conversations: days.get(date)!.length, ...speedPair(days.get(date)!) })),
  };
}

// ───────────────────────── источники и конверсия ─────────────────────────

export function stageLabels(crmType: string): { qualified: string; closed: string } {
  return crmType === 'altegio'
    ? { qualified: 'Записались', closed: 'Пришли' }
    : { qualified: 'Квалифицированы', closed: 'Продажи' };
}

export interface Conversion {
  conversations: number;
  qualified: number;
  closed: number;
  qualifiedRate: number | null;
  closedRate: number | null;
  /** Переписок меньше MIN_SAMPLE: доли ничего не доказывают. */
  lowData: boolean;
}

function conversion(list: Analyzed[]): Conversion {
  const qualified = list.filter((a) => a.row.qualified).length;
  const closed = list.filter((a) => a.row.outcome === 'closed').length;
  return {
    conversations: list.length, qualified, closed,
    qualifiedRate: rate(qualified, list.length), closedRate: rate(closed, list.length),
    lowData: list.length < MIN_SAMPLE,
  };
}

function revenueOf(list: Analyzed[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of list) if (a.revenue) out[a.revenue.currency] = round((out[a.revenue.currency] ?? 0) + a.revenue.amount, 2);
  return out;
}

export interface SourceRow extends Conversion {
  source: SourceKind;
  share: number;
  /** Выручка по валютам: у проектов бывает не только KZT. */
  revenue: Record<string, number>;
}

/** Обращения → квалы/записи → продажи/визиты по источникам. Каждая переписка в одном источнике: сумма строк = всего. */
export function summarizeSources(w: AnalyzedWindow) {
  const n = w.records.length;
  return {
    period: w.period,
    crmType: w.crmType,
    stageLabels: stageLabels(w.crmType),
    truncated: w.truncated,
    total: { ...conversion(w.records), revenue: revenueOf(w.records) },
    bySource: SOURCE_KINDS.map((source): SourceRow => {
      const list = w.records.filter((a) => a.row.source === source);
      return { source, share: n ? round(list.length / n, 3) : 0, ...conversion(list), revenue: revenueOf(list) };
    }),
  };
}

// ───────────────────────── сводка раздела «Продажи» ─────────────────────────

export const SPEED_LABELS: Record<SpeedBucket, string> = {
  under5: 'До 5 мин', min5to15: 'От 5 до 15 мин', min15to60: 'От 15 до 60 мин', over60: 'Позже часа', no_reply: 'Без ответа',
};

export function flagLabels(crmType: string): Record<QualityFlag, string> {
  return {
    no_reply: 'Нет ответа',
    slow_15: 'Первый ответ позже 15 мин',
    slow_60: 'Первый ответ позже часа',
    waiting: 'Клиент написал последним и ждёт больше часа',
    no_followup: 'Клиент молчит больше суток, менеджер не написал повторно',
    no_result: crmType === 'altegio' ? 'Закончилась без записи и визита' : 'Закончилась без квала и продажи',
  };
}

/**
 * Сводка: скорость ответа, источники, конверсия по скорости ответа, флаги качества, исходы.
 * Каждое число конверсии и флагов равно числу строк в listConversations с тем же периодом и фильтром
 * (speed / source / outcome / qualified / flag).
 */
export function summarizeSales(w: AnalyzedWindow) {
  const r = w.records;
  const withIncoming = r.filter((a) => a.firstInAt);
  const answeredOrMissed = r.filter((a) => a.row.speed !== null && a.row.speed !== 'pending');
  const labels = flagLabels(w.crmType);
  return {
    period: w.period,
    clock: w.clock,
    workHours: { start: fmtHm(w.wh.startMin), end: fmtHm(w.wh.endMin) },
    crmType: w.crmType,
    stageLabels: stageLabels(w.crmType),
    truncated: w.truncated,
    totals: {
      conversations: r.length,
      withIncoming: withIncoming.length,
      qualified: r.filter((a) => a.row.qualified).length,
      outcomes: Object.fromEntries(OUTCOMES.map((o) => [o, r.filter((a) => a.row.outcome === o).length])) as Record<Outcome, number>,
      revenue: revenueOf(r),
      /** Клиент написал меньше 15 минут назад: ещё не просрочено, в корзины не входит. */
      pending: r.filter((a) => a.row.speed === 'pending').length,
    },
    sources: summarizeSources(w).bySource,
    speed: summarizeSpeed(w),
    bySpeed: SPEED_BUCKETS.map((bucket) => ({
      bucket, label: SPEED_LABELS[bucket], ...conversion(r.filter((a) => a.row.speed === bucket)),
    })),
    flags: QUALITY_FLAGS.map((flag) => {
      const base = RESPONSE_FLAGS.includes(flag) ? answeredOrMissed.length : withIncoming.length;
      const conversations = r.filter((a) => a.row.flags.includes(flag)).length;
      return { flag, label: labels[flag], conversations, base, share: rate(conversations, base) };
    }),
  };
}

export async function responseStats(tenantId: string, opts: WindowOpts): Promise<ResponseStatsResult> {
  return summarizeSpeed(await analyzeWindow(tenantId, opts));
}

export async function sourceBreakdown(tenantId: string, opts: WindowOpts) {
  return summarizeSources(await analyzeWindow(tenantId, opts));
}

export async function salesSummary(tenantId: string, opts: WindowOpts) {
  return summarizeSales(await analyzeWindow(tenantId, opts));
}

// ───────────────────────── список переписок ─────────────────────────

export interface ListFilters {
  source?: SourceKind;
  speed?: SpeedFilter;
  outcome?: Outcome;
  /** true — только дошедшие до квала/записи. */
  qualified?: boolean;
  flag?: QualityFlag;
  campaignId?: string;
}

const clamp = (n: number | undefined, def: number, max: number) => Math.min(Math.max(Math.trunc(n ?? def) || def, 1), max);

function oneOf<T extends string>(name: string, v: string | undefined, allowed: readonly T[]): T | undefined {
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw new AnalyticsInputError(`${name}: допустимы ${allowed.join(', ')}`);
  return v as T;
}

/** Чистый фильтр списка: тот же, что стоит за каждой цифрой сводки. */
export function filterRecords(records: Analyzed[], f: ListFilters): Analyzed[] {
  return records.filter((a) => {
    const r = a.row;
    return (!f.source || r.source === f.source)
      && (!f.speed || r.speed === f.speed)
      && (!f.outcome || r.outcome === f.outcome)
      && (f.qualified === undefined || r.qualified === f.qualified)
      && (!f.flag || r.flags.includes(f.flag))
      && (!f.campaignId || r.campaign?.id === f.campaignId);
  });
}

/** Значения фильтров приходят из запроса строками: проверяет listConversations (AnalyticsInputError). */
export interface ListConversationsOpts extends WindowOpts {
  source?: string;
  speed?: string;
  outcome?: string;
  qualified?: boolean;
  flag?: string;
  campaignId?: string;
  cursor?: string;
  limit?: number;
}

/** Переписки периода, новые сверху, по 50 (до 100). Фильтры проверяются здесь же: неверное значение = AnalyticsInputError. */
export async function listConversations(tenantId: string, opts: ListConversationsOpts) {
  const filters: ListFilters = {
    source: oneOf('source', opts.source, SOURCE_KINDS),
    speed: oneOf('speed', opts.speed, SPEED_FILTERS),
    outcome: oneOf('outcome', opts.outcome, OUTCOMES),
    flag: oneOf('flag', opts.flag, QUALITY_FLAGS),
    qualified: opts.qualified,
    campaignId: opts.campaignId,
  };
  const w = await analyzeWindow(tenantId, opts);
  const matched = filterRecords(w.records, filters);
  const limit = clamp(opts.limit, 50, 100);
  const start = opts.cursor ? matched.findIndex((a) => a.row.id === opts.cursor) + 1 : 0;
  if (opts.cursor && start === 0) throw new AnalyticsInputError('cursor не найден в этой выборке: начните с первой страницы');
  const page = matched.slice(start, start + limit);
  return {
    period: w.period, clock: w.clock, crmType: w.crmType, truncated: w.truncated,
    total: matched.length,
    items: page.map((a) => a.row),
    nextCursor: start + limit < matched.length ? page[page.length - 1].row.id : null,
  };
}

// ───────────────────────── «требуют внимания» ─────────────────────────

export const ATTENTION_FLAGS: readonly QualityFlag[] = ['no_reply', 'slow_60', 'waiting'];
const ATTENTION_LIMIT = 50;

export interface AttentionItem extends ConversationRow {
  /** Почему в списке: нет ответа, первый ответ позже часа, клиент ждёт. */
  reasons: QualityFlag[];
  /** Сколько клиент ждёт ответа (или ждал первого ответа), минуты в выбранных часах. */
  waitMin: number | null;
}

/**
 * Переписки, где клиент потерян или вот-вот потеряется. Сначала те, где клиент ждёт прямо сейчас
 * (дольше ждёт, выше), затем старые медленные ответы. Не больше 50, total показывает сколько их всего.
 */
export async function attentionList(tenantId: string, opts: WindowOpts & { limit?: number }) {
  const w = await analyzeWindow(tenantId, opts);
  const items = w.records
    .map((a): AttentionItem => {
      const reasons = a.row.flags.filter((f) => ATTENTION_FLAGS.includes(f));
      return { ...a.row, reasons, waitMin: a.row.waitingMin ?? a.row.firstResponseMin };
    })
    .filter((i) => i.reasons.length);
  const live = (i: AttentionItem) => (i.waitingMin !== null && i.waitingMin > SLOW_MIN ? 1 : 0);
  items.sort((a, b) => live(b) - live(a) || (b.waitMin ?? 0) - (a.waitMin ?? 0));
  return {
    period: w.period, clock: w.clock, crmType: w.crmType, truncated: w.truncated,
    total: items.length, items: items.slice(0, clamp(opts.limit, ATTENTION_LIMIT, ATTENTION_LIMIT)),
  };
}

// ───────────────────────── карточка переписки ─────────────────────────

export type MediaType = 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'marker' | 'other';

const MEDIA_OF: Record<string, MediaType> = {
  conversation: 'text', extendedText: 'text', buttonsResponseMessage: 'text', listResponseMessage: 'text',
  imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', pttMessage: 'audio',
  documentMessage: 'document', stickerMessage: 'sticker',
  statusMarker: 'marker',   // исходящее через провайдера WABA (Cloud API): текст недоступен
};

export interface MessageItem {
  id: string;
  at: string;
  /** client — написал клиент, manager — исходящее с номера проекта (живой менеджер или автоответчик, не различить). */
  from: 'client' | 'manager';
  mediaType: MediaType;
  text: string | null;
  textTruncated?: true;
  /** Расшифровка голосового клиента (orbita-stt), если есть: дашборд показывает её под голосовым свёрнутой. */
  transcript?: string;
  /** Маркер исходящего WABA (mediaType 'marker'): через кого ушёл ответ (провайдер номера, например Corta). */
  provider?: string | null;
}

/**
 * Карточка переписки (те же метрики и флаги, что в списке) + страница сообщений по времени, старые сверху.
 * null — такой переписки нет в этом проекте (чужой id неотличим от несуществующего).
 */
export async function getConversation(
  tenantId: string,
  conversationId: string,
  opts: { cursor?: string; limit?: number; clock?: Clock; workHours?: { start?: string; end?: string }; now?: Date } = {},
) {
  return withTenant(tenantId, async () => {
    const wh = parseWorkHours(opts.workHours);
    const clock = opts.clock ?? 'work';
    const now = opts.now ?? new Date();
    const { crmType, facts } = await loadFacts(tenantId, { id: conversationId, tenantId }, 1);
    if (!facts.length) return null;
    const limit = clamp(opts.limit, 200, 500);
    const rows = await prisma.message.findMany({
      where: { conversationId, tenantId },
      orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
      select: { id: true, fromMe: true, type: true, text: true, timestamp: true, transcript: true },
    });
    const page = rows.slice(0, limit);
    // Маркеры исходящих WABA: кто отправил (провайдер номера, например Corta) — подпись в «Открыть диалог»
    const provider = page.some((m) => m.type === 'statusMarker')
      ? (await prisma.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { instance: { select: { providerName: true } } } }))?.instance.providerName ?? null
      : null;
    return {
      crmType, clock,
      conversation: analyzeConversation(facts[0], { now, wh, clock }).row,
      flagLabels: flagLabels(crmType),
      messages: page.map((m): MessageItem => {
        const long = (m.text?.length ?? 0) > MAX_TEXT_CHARS;
        return {
          id: m.id,
          at: toAlmatyIso(m.timestamp)!,
          from: m.fromMe ? 'manager' : 'client',
          mediaType: MEDIA_OF[m.type] ?? 'other',
          text: long ? m.text!.slice(0, MAX_TEXT_CHARS) : m.text,
          ...(long ? { textTruncated: true as const } : {}),
          ...(m.transcript ? { transcript: m.transcript } : {}),
          ...(m.type === 'statusMarker' ? { provider } : {}),
        };
      }),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  });
}
