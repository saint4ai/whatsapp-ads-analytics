// Параплан-синк: цикл проверки раз в минуту, тик аккаунта по расписанию из настроек частоты тенанта
// (админка: интервал 15-60 минут, по умолчанию 30; тики филиалов сдвинуты хешем, nextParaplanTickAt).
// На каждый тенант с paraplanAccountsEnc, аккаунты (филиалы) по очереди; ошибка одного аккаунта не валит
// остальные. Тянем заявки, продажи абонементов и оплаты за скользящее окно 35 дней (переписка
// конвертируется в ученика не сразу), сшиваем с WhatsApp-перепиской по телефону
// (connectors/paraplan-apply.ts) и пишем обезличенные дневные итоги филиала.
//
// Только чтение Параплана (services/paraplan-client.ts, белый список). Инкремент: карточка заявки
// (comment, leadHistoryList) читается только для новых и изменённых заявок и не больше MAX_LEAD_DETAILS
// за тик (остаток добирают следующие тики), ученики и их телефоны кэшируются в памяти. Рестарт безопасен:
// холодный тик просто перечитает окно.
// Нагрузка: не больше запросов на аккаунт за тик, чем задано в настройках тенанта (по умолчанию
// PARAPLAN_MAX_REQUESTS_PER_TICK, клиент), и пауза между запросами оттуда же. Не хватило: то, что
// прочитано ПОЛНОСТЬЮ, применяем к перепискам, остальное дочитает следующий тик, а итоги дня по неполным
// данным не пишем. 429/503: аккаунт на паузе (клиент), тик прекращаем до записи в БД.
// Любой сбой аккаунта: статус «нет данных» с причиной, а не нули (читает services/paraplan-summary.ts).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import { getParaplanSettings, nextParaplanTickAt, PARAPLAN_DEFAULTS, type ParaplanSettings } from '../integrations/paraplan-admin.ts';
import {
  decryptParaplanAccounts, getParaplanSession, getParaplanStatus, setParaplanStatus,
  listIncome, listSubscriptionCharges, listIncomeCategories, listLeads, getLead, getStudent, listSubscriptionSales, listStudentsByPhone,
  ParaplanError, ParaplanThrottledError, ParaplanBudgetError, ParaplanPaymentOverdueError, hostThrottledUntil,
  type ParaplanAccount, type ParaplanSession, type ParaplanStatus, type ParaplanTickStats, type ParaplanTickLimits,
} from '../services/paraplan-client.ts';
import {
  parsePayments, parseCharges, parseSales, parseLead, parseLeadDetail, parseStudent,
  buildPhoneFacts, dailyTotals, dayInZone, startOfDay, DASHBOARD_TIME_ZONE,
  type ParaplanLeadDetail, type ParaplanStudent, type ParaplanPhoneHistory, type ParaplanHistoryStudent,
} from '../connectors/paraplan-adapter.ts';
import { applyParaplanPhone } from '../connectors/paraplan-apply.ts';

const log = logger.child({ component: 'paraplan-sync' });

/** Как часто цикл смотрит, чьё время тика пришло; сам тик аккаунта идёт раз в интервал из настроек. */
const CHECK_MS = 60_000;
export const WINDOW_DAYS = 35;
/** Дочитки карточек учеников за тик: холодный старт не должен долбить кабинет сотней запросов подряд. */
export const MAX_STUDENT_LOOKUPS = 60;
/** Чтение карточек заявок за тик (то же самое для заявок): остаток добирают следующие тики. */
export const MAX_LEAD_DETAILS = 60;
const STUDENT_CACHE_MAX = 5000;
/** Ответ «кто ещё есть с этим номером» по сети филиалов живёт в памяти столько же (потом спросим заново). */
export const PHONE_HISTORY_TTL_MS = 6 * 60 * 60_000;
const phoneHistoryCache = new Map<string, { until: number; history: ParaplanPhoneHistory }>();
/** Сбросить кэш истории номеров (для тестов и ручного сброса). */
export function clearPhoneHistoryCache(): void {
  phoneHistoryCache.clear();
}
/** Карточка, которую Параплан не отдал (403/404), и отчёт по продажам с ответом 402 перечитываются не раньше чем через это время. */
export const NULL_CARD_TTL_MS = 6 * 60 * 60_000;

/** Окно синка по календарным дням ДАШБОРДА (Asia/Almaty, не пояс компании): от (сегодня − 35) до сегодня
 *  включительно. Те же дни использует сводка, иначе ночью они бы расходились. */
export function windowRange(
  now: Date = new Date(), days = WINDOW_DAYS,
): { from: string; to: string; days: string[] } {
  const today = dayInZone(now, DASHBOARD_TIME_ZONE);
  const base = Date.parse(`${today}T00:00:00Z`);
  const list: string[] = [];
  for (let i = days; i >= 0; i--) list.push(new Date(base - i * 86_400_000).toISOString().slice(0, 10));
  return { from: list[0], to: today, days: list };
}

/** Кэш карточки заявки: подпись (статус|ученик) и разобранная карточка; detail=null значит Параплан карточку не
 *  отдал (403/404): запись пропускаем и перечитаем не раньше retryAt. */
interface LeadCacheEntry { sig: string; detail: ParaplanLeadDetail | null; retryAt?: number }
/** Кэш карточки ученика (телефон и дата заведения не меняются); st=null: не отдан, перечитаем не раньше retryAt. */
interface StudentCacheEntry { st: ParaplanStudent | null; retryAt?: number }
interface AccountCache {
  leads: Map<string, LeadCacheEntry>;
  students: Map<string, StudentCacheEntry>;
  /** Отчёт по продажам вернул 402 (у компании просрочена оплата Параплана): не спрашиваем до этого момента. */
  salesRetryAt?: number;
}
// Кэш привязан к сессии аккаунта: новая сессия (смена пароля, ручной сброс) начинает с чистого листа.
const caches = new WeakMap<ParaplanSession, AccountCache>();

export interface AccountSyncStats {
  leads: number; leadDetails: number; pendingLeads: number; payments: number; sales: number; students: number;
  matchedPhones: number; applied: number; days: number; studentLookups: number;
  /** Номера, по которым спрашивали сеть филиалов (students/paginated по телефону). */
  phoneLookups: number;
  /** Отчёт по продажам недоступен (402, у компании просрочена оплата Параплана): продаж не знаем, итоги дня не пишем. */
  salesOverdue: boolean;
  /** Всё окно прочитано полностью и дневные итоги записаны. false: упёрлись в потолок запросов или карточек. */
  complete: boolean;
  budgetHit: boolean;
}

/** Один проход по аккаунту (филиалу). Бросает при любом сбое: вызывающий ставит статус «нет данных».
 *  В БД пишем только после того, как ВСЕ чтения прошли: половину данных за окно не записываем. */
export async function collectAndStore(
  tenantId: string, account: ParaplanAccount, now: Date = new Date(), tenantAccounts: ParaplanAccount[] = [account],
): Promise<AccountSyncStats> {
  const { companyId } = account;
  const session = getParaplanSession(tenantId, account);
  const cache: AccountCache = caches.get(session) ?? { leads: new Map(), students: new Map() };
  caches.set(session, cache); // сразу: даже оборванный тик не теряет то, что уже узнал (например, 402 по продажам)
  if (cache.students.size > STUDENT_CACHE_MAX) cache.students.clear();

  // Потолок запросов за тик: чтение, не уместившееся в него, остаётся null (прочитано неполностью, не
  // используем), последующие чтения не делаем. Список читается целиком или никак.
  let budgetHit = false;
  const within = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    if (budgetHit) return fallback;
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ParaplanBudgetError) { budgetHit = true; return fallback; }
      throw e;
    }
  };

  // Справочник категорий этой компании (у филиалов разные). Первым запросом: он же выполняет вход, а после
  // входа известен пояс компании. Он нужен только для перевода времени дня из ответов Параплана в
  // абсолютный момент; дни окна и итогов считаются по поясу дашборда.
  const categories = await within(() => listIncomeCategories(session), null);
  const categoryNames = new Map((categories ?? []).map((c) => [c.id, c.name]));
  const tz = session.timeZone;
  const { from, to, days } = windowRange(now);
  const windowStart = startOfDay(from, DASHBOARD_TIME_ZONE);
  const inWindow = new Set(days);

  const incomeRaw = await within(() => listIncome(session, from, to), null);
  const payments = incomeRaw ? parsePayments(incomeRaw, categoryNames, tz) : [];
  const chargesRaw = await within(() => listSubscriptionCharges(session, from, to), null);
  const charges = chargesRaw ? parseCharges(chargesRaw) : [];
  // Отчёт по продажам недоступен компании с просроченной оплатой Параплана (402). Тогда продаж не знаем (вердиктов
  // «продажа» не будет), остальное читаем как обычно; повторный запрос не чаще раза в NULL_CARD_TTL_MS.
  let salesOverdue = (cache.salesRetryAt ?? 0) > Date.now();
  let salesQuantity: any[] | null = null;
  let salesTime: any[] | null = null;
  if (!salesOverdue) {
    try {
      salesQuantity = await within(() => listSubscriptionSales(session, from, to, 'QUANTITY'), null);
      salesTime = await within(() => listSubscriptionSales(session, from, to, 'TIME'), null);
      cache.salesRetryAt = undefined; // отчёт снова отдаётся
    } catch (e) {
      if (!(e instanceof ParaplanPaymentOverdueError)) throw e;
      salesOverdue = true;
      cache.salesRetryAt = Date.now() + NULL_CARD_TTL_MS;
      log.warn({ tenantId, companyId }, 'paraplan: отчёт по продажам недоступен (402), у компании просрочена оплата Параплана');
    }
  }
  // Продажи нужны оба типа сразу: «первая покупка» по одному типу могла бы оказаться не первой.
  const sales = salesQuantity && salesTime ? [...parseSales(salesQuantity, tz), ...parseSales(salesTime, tz)] : [];

  // Заявки окна: серверный фильтр по дате создания (с запасом в сутки), от новых к старым; лишнее отсекаем сами.
  const leadsRaw = await within(() => listLeads(session, from, to), null);
  const leads = (leadsRaw ?? [])
    .map((it) => parseLead(it, tz))
    .filter((l): l is NonNullable<typeof l> => !!l && inWindow.has(dayInZone(l.createdAt, DASHBOARD_TIME_ZONE)));
  const nextLeads = new Map<string, LeadCacheEntry>();
  let leadDetails = 0;
  let missingLeads = 0; // заявки, чью карточку ещё не читали (упёрлись в потолок)
  for (const l of [...leads].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) { // свежие первыми
    const sig = `${l.statusId ?? ''}|${l.studentId ?? ''}`;
    const hit = cache.leads.get(l.id);
    if (hit && hit.sig === sig && (hit.detail !== null || (hit.retryAt ?? 0) > Date.now())) { nextLeads.set(l.id, hit); continue; }
    if (leadDetails >= MAX_LEAD_DETAILS) {
      if (hit) nextLeads.set(l.id, hit); else missingLeads++; // прежняя карточка лучше, чем ничего; подпись старая, тик добавит
      continue;
    }
    const raw = await within<any>(() => getLead(session, l.id), undefined); // 403/404: null; undefined: потолок запросов
    if (raw === undefined) {
      if (hit) nextLeads.set(l.id, hit); else missingLeads++;
      continue;
    }
    leadDetails++;
    nextLeads.set(l.id, raw
      ? { sig, detail: parseLeadDetail(raw, tz) }
      : { sig, detail: null, retryAt: Date.now() + NULL_CARD_TTL_MS });
  }
  const details = [...nextLeads.values()].flatMap((v) => (v.detail ? [v.detail] : []));

  // Телефоны учеников: из заявок, оплат и списаний; у кого нет, из карточки (с кэшем и потолком за тик).
  const studentPhones = new Map<string, string>();
  const setPhone = (id: string | null, phone: string | null) => { if (id && phone && !studentPhones.has(id)) studentPhones.set(id, phone); };
  for (const d of details) setPhone(d.studentId, d.phone);
  for (const p of payments) if (p.clientPayment) setPhone(p.studentId, p.phone);
  for (const c of charges) setPhone(c.studentId, c.phone);

  const studentIds = new Set<string>();
  for (const d of details) if (d.studentId) studentIds.add(d.studentId);
  for (const p of payments) if (p.clientPayment && p.studentId) studentIds.add(p.studentId);
  for (const s of sales) studentIds.add(s.studentId);

  let studentLookups = 0;
  /** Карточка ученика: из кэша или из Параплана. undefined = не читали (потолок за тик), null = недоступна. */
  const lookup = async (id: string): Promise<ParaplanStudent | null | undefined> => {
    const hit = cache.students.get(id);
    if (hit && (hit.st !== null || (hit.retryAt ?? 0) > Date.now())) return hit.st;
    if (studentLookups >= MAX_STUDENT_LOOKUPS) return undefined;
    studentLookups++;
    const raw = await within<any>(() => getStudent(session, id), undefined);
    if (raw === undefined) return undefined; // потолок запросов за тик
    const st = raw ? parseStudent(raw, tz) : null;
    cache.students.set(id, st ? { st } : { st: null, retryAt: Date.now() + NULL_CARD_TTL_MS });
    return st;
  };
  for (const id of studentIds) {
    if (studentPhones.has(id)) continue;
    setPhone(id, (await lookup(id))?.phone ?? null);
  }

  // Сшивка: только телефоны, по которым есть переписка. Остальных учеников в нашу БД не берём.
  const phones = [...new Set(studentPhones.values())];
  const convRows = phones.length
    ? await prisma.conversation.findMany({
        where: { tenantId, contactPhone: { in: phones }, firstMessageAt: { not: null } },
        select: { contactPhone: true, firstMessageAt: true },
      })
    : [];
  const matched = new Set(convRows.map((c) => c.contactPhone!).filter(Boolean));
  // Самое раннее первое сообщение по номеру: от него считаем, есть ли у номера кандидат в новые клиенты.
  const firstMessageOf = new Map<string, Date>();
  for (const c of convRows) {
    if (!c.contactPhone || !c.firstMessageAt) continue;
    const prev = firstMessageOf.get(c.contactPhone);
    if (!prev || c.firstMessageAt.getTime() < prev.getTime()) firstMessageOf.set(c.contactPhone, c.firstMessageAt);
  }

  // Дату заведения каждого сшитого ученика берём из его карточки ВСЕГДА (заявку могли конвертировать
  // позже, чем ученика завели); итоговая дата = раньше из карточки и перевода заявки (buildPhoneFacts).
  const matchedPhonesByStudent = new Map([...studentPhones].filter(([, ph]) => matched.has(ph)));
  const cardCreatedAt = new Map<string, Date>();
  for (const id of matchedPhonesByStudent.keys()) {
    const at = (await lookup(id))?.createdAt;
    if (at) cardCreatedAt.set(id, at);
  }

  const facts = buildPhoneFacts({ payments, sales, leads: details, studentPhones: matchedPhonesByStudent, cardCreatedAt });

  // Клиент это номер телефона: у кандидата в новые клиенты (ученик заведён не раньше первого сообщения, переписка
  // найдена) спрашиваем во ВСЕХ аккаунтах тенанта, кто ещё есть с этим номером. Был ученик раньше первого
  // сообщения, значит постоянный клиент. Запрос на номер: students/paginated {page:1,size:100,phone}, совпадение
  // только точное. Чужой филиал недоступен (стоп, пауза, ошибка) или упёрлись в потолок запросов: история
  // неполная, решение по номеру откладывается (pending). Ответ кэшируется на 6 часов.
  let phoneLookups = 0;
  const historyOf = async (phone: string): Promise<ParaplanPhoneHistory> => {
    const key = `${tenantId}:${phone}`;
    const hit = phoneHistoryCache.get(key);
    if (hit && hit.until > Date.now()) return hit.history;
    phoneLookups++;
    const digits = phone.replace(/\D/g, '');
    const found = new Map<string, ParaplanHistoryStudent>();
    let completeHistory = true;
    for (const acc of tenantAccounts) {
      const other = acc.companyId !== companyId;
      const sess = other ? getParaplanSession(tenantId, acc) : session;
      if (other && (sess.blocked || hostThrottledUntil() || (sess.throttledUntil && sess.throttledUntil.getTime() > Date.now()))) {
        completeHistory = false; // филиал остановлен или на паузе: его не трогаем, решение откладываем
        continue;
      }
      let page: { itemList: any[]; totalCount: number } | undefined;
      try {
        page = await within<{ itemList: any[]; totalCount: number } | undefined>(async () => {
          if (other) session.reserveRequest(); // запрос уйдёт чужой сессией, но уложится в потолок ЭТОГО тика
          return listStudentsByPhone(sess, digits);
        }, undefined);
      } catch (e) {
        if (!other || !(e instanceof ParaplanError)) throw e; // свой аккаунт: как любая другая ошибка чтения
        completeHistory = false;
        continue;
      }
      // потолок запросов, либо совпадений больше страницы: история неполная
      if (!page || page.totalCount > page.itemList.length) { completeHistory = false; continue; }
      for (const raw of page.itemList) {
        const st = parseStudent(raw, sess.timeZone);
        if (st.phone !== phone) continue; // на префикс откликаются и более длинные номера: берём только точный
        const prev = found.get(st.id);
        if (!prev || (st.createdAt && (!prev.createdAt || st.createdAt.getTime() < prev.createdAt.getTime()))) {
          found.set(st.id, { studentId: st.id, createdAt: st.createdAt });
        }
      }
    }
    const history: ParaplanPhoneHistory = { complete: completeHistory, students: [...found.values()] };
    if (completeHistory) phoneHistoryCache.set(key, { until: Date.now() + PHONE_HISTORY_TTL_MS, history });
    return history;
  };

  let applied = 0;
  for (const [phone, students] of facts) {
    const first = firstMessageOf.get(phone);
    const candidate = !!first && students.some((st) => st.createdAt && st.createdAt.getTime() >= first.getTime());
    const history = candidate ? await historyOf(phone) : undefined;
    const res = await applyParaplanPhone(tenantId, companyId, phone, students, windowStart, history);
    if (res.action === 'qualified' || res.action === 'sale') applied++;
  }

  // Обезличенные дневные итоги филиала за всё окно (нулевые дни тоже: это настоящие нули, чтение прошло).
  // Пока не все карточки заявок прочитаны (холодный старт), новые ученики по дням неполны: итоги не
  // пишем, сводка покажет «нет данных», а не заниженное число. Следующие тики добирают карточки.
  const complete = !budgetHit && missingLeads === 0 && !salesOverdue;
  const rows = dailyTotals(days, {
    leads: leads.map((l) => l.createdAt),
    converted: details.flatMap((d) => (d.convertedAt ? [d.convertedAt] : [])),
    sales,
    payments,
  });
  if (complete) {
    for (const r of rows) {
      const data = {
        leads: r.leads, newStudents: r.newStudents,
        subscriptionSales: r.subscriptionSales, subscriptionSalesSum: r.subscriptionSalesSum,
        payments: r.payments, paymentsSum: r.paymentsSum, paymentsByCategory: r.paymentsByCategory,
      };
      const day = new Date(`${r.day}T00:00:00.000Z`);
      await prisma.paraplanDaily.upsert({
        where: { tenantId_companyId_day: { tenantId, companyId, day } },
        create: { tenantId, companyId, day, ...data },
        update: data,
      });
    }
  }

  // Список заявок не прочитан (потолок запросов): прежний кэш карточек не затираем пустым.
  if (leadsRaw) cache.leads = nextLeads;
  return {
    leads: leads.length, leadDetails, pendingLeads: missingLeads, payments: payments.length, sales: sales.length,
    students: studentIds.size, matchedPhones: matched.size, applied, days: rows.length, studentLookups, phoneLookups, complete, budgetHit, salesOverdue,
  };
}

/** Итог прохода по аккаунту для статуса интеграции тенанта:
 *  ok: чтение полное и без ошибок;
 *  temporary: пауза после 429/503 или неполный тик (потолок запросов), это временное состояние, не авария;
 *  error: стоп аккаунта (captcha, login_failed, unauthorized, company_mismatch, shape_changed), просрочка оплаты
 *  Параплана (paraplan_payment_overdue) или сбой чтения (http_error, error). */
export interface AccountOutcome { outcome: 'ok' | 'temporary' | 'error'; reason: string | null }

/** Проход по аккаунту с учётом остановки, паузы и статусом «ок / нет данных». Не бросает. */
export async function syncAccount(
  tenantId: string, account: ParaplanAccount, now: Date = new Date(), tenantAccounts: ParaplanAccount[] = [account], limits?: ParaplanTickLimits,
): Promise<AccountOutcome> {
  const { companyId, branch } = account;
  const prev = getParaplanStatus(tenantId, companyId);
  const session = getParaplanSession(tenantId, account);
  const status = (over: Partial<ParaplanStatus>): ParaplanStatus => ({
    ok: false, reason: null, lastSyncAt: prev?.lastSyncAt ?? null, throttledUntil: null, lastTick: prev?.lastTick ?? null, ...over,
  });
  if (session.blocked) {
    setParaplanStatus(tenantId, companyId, status({ reason: session.blocked }));
    return { outcome: 'error', reason: session.blocked };
  }
  // Пауза после 429/503 (своя или общая на хост, объявленная другим аккаунтом): ни одного запроса.
  const pausedUntil = [session.throttledUntil, hostThrottledUntil()]
    .filter((d): d is Date => !!d && d.getTime() > Date.now())
    .sort((a, b) => b.getTime() - a.getTime())[0];
  if (pausedUntil) {
    setParaplanStatus(tenantId, companyId, status({ reason: 'throttled', throttledUntil: pausedUntil.toISOString() }));
    return { outcome: 'temporary', reason: 'throttled' };
  }

  const started = Date.now();
  session.beginTick(limits);
  const tickStats = (): ParaplanTickStats => ({
    requests: session.tickRequests, http429: session.tickHttp429, http503: session.tickHttp503,
    companySwitches: session.tickSwitches, durationMs: Date.now() - started, at: new Date().toISOString(),
  });
  let result: AccountOutcome;
  try {
    const stats = await collectAndStore(tenantId, account, now, tenantAccounts);
    session.clearThrottle(); // тик прошёл без 429/503: лесенка паузы с начала
    const lastTick = tickStats();
    if (stats.salesOverdue) {
      // Продажи недоступны, остальное прочитано и применено; цифры сводки при этом null с понятной причиной.
      setParaplanStatus(tenantId, companyId, status({ reason: 'paraplan_payment_overdue', lastTick }));
      result = { outcome: 'error', reason: 'paraplan_payment_overdue' };
    } else if (stats.complete) {
      setParaplanStatus(tenantId, companyId, status({ ok: true, lastSyncAt: lastTick.at, lastTick }));
      result = { outcome: 'ok', reason: null };
    } else if (prev?.ok) {
      // Неполный тик (потолок запросов): время последней ПОЛНОЙ синхронизации не двигаем.
      setParaplanStatus(tenantId, companyId, { ...prev, throttledUntil: null, lastTick });
      result = { outcome: 'temporary', reason: 'partial' };
    } else {
      setParaplanStatus(tenantId, companyId, status({ reason: 'partial', lastTick }));
      result = { outcome: 'temporary', reason: 'partial' };
    }
    // Только числа и идентификаторы: ни телефонов, ни имён.
    log.info({ tenantId, companyId, branch, ...stats, ...counters(lastTick) }, 'paraplan sync tick done');
  } catch (e) {
    const lastTick = tickStats();
    const reason = e instanceof ParaplanError ? (e.reason === 'http' ? 'http_error' : e.reason) : 'error';
    const throttledUntil = e instanceof ParaplanThrottledError ? e.until.toISOString() : null;
    setParaplanStatus(tenantId, companyId, status({ reason, throttledUntil, lastTick }));
    // Остановка (капча и др.) уже записана в лог уровнем error самим клиентом.
    if (!session.blocked) {
      log.warn({ tenantId, companyId, branch, reason, ...counters(lastTick), err: (e as Error).message }, 'paraplan sync account failed');
    }
    result = e instanceof ParaplanThrottledError ? { outcome: 'temporary', reason } : { outcome: 'error', reason };
  } finally {
    session.endTick();
  }
  return result;
}

/** Статус интеграции тенанта (дашборд, ТЗ §3) по итогам всех его аккаунтов за тик, ОДИН вызов на тенант.
 *  Есть аккаунты в ошибке: ok:false и перечень «филиал: причина» (без логинов и паролей). Все аккаунты ok:
 *  ok:true. Остальное (пауза после 429/503, неполный тик) временное состояние: статус не трогаем, чтобы не
 *  будить алертом. */
function reportTenantIntegration(tenantId: string, results: { branch: string; r: AccountOutcome }[]): void {
  const failed = results.filter((x) => x.r.outcome === 'error');
  if (failed.length) {
    void reportIntegration(tenantId, 'paraplan', { ok: false, error: failed.map((x) => `${x.branch}: ${x.r.reason}`).join('; ') });
  } else if (results.length && results.every((x) => x.r.outcome === 'ok')) {
    void reportIntegration(tenantId, 'paraplan', { ok: true });
  }
}

const counters = (t: ParaplanTickStats) => ({ requests: t.requests, http429: t.http429, http503: t.http503, companySwitches: t.companySwitches, durationMs: t.durationMs });

/** Последний проход по аккаунту: когда начат и чем кончился. Итог нужен для статуса тенанта (отчёт идёт по всем
 *  его филиалам, а за один цикл мог пройти только тот, чьё время пришло) и для расписания. В памяти процесса:
 *  после рестарта все аккаунты проходятся сразу, как и раньше. */
const lastRuns = new Map<string, { at: number; branch: string; r: AccountOutcome }>();
const runKey = (tenantId: string, companyId: string) => `${tenantId}:${companyId}`;

/** Пришло ли время тика аккаунта: ближайшая точка его сетки после прошлого прохода уже позади. Прохода ещё не
 *  было, или остановку сбросили вручную (статуса нет): идём сразу, а не ждём своей точки. */
function isDue(tenantId: string, companyId: string, intervalMin: number, now: number): boolean {
  const last = lastRuns.get(runKey(tenantId, companyId));
  if (!last || !getParaplanStatus(tenantId, companyId)) return true;
  return now >= nextParaplanTickAt(tenantId, companyId, intervalMin, last.at);
}

/** Настройки тенанта; не прочитались (сбой базы): работаем по умолчанию, а не встаём. */
async function settingsOf(tenantId: string): Promise<ParaplanSettings> {
  try {
    return await getParaplanSettings(tenantId);
  } catch (e) {
    log.warn({ tenantId, err: (e as Error).message }, 'paraplan sync: настройки частоты не прочитаны, берём по умолчанию');
    return { ...PARAPLAN_DEFAULTS };
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Один проход по тенантам с Параплан-аккаунтами (экспорт для тестов). onlyDue: только аккаунты, чьё время тика
 *  пришло (так зовёт цикл); без него идут все. now: «сейчас» для расписания, по умолчанию Date.now(). */
export async function paraplanTick(opts: { onlyDue?: boolean; now?: number } = {}): Promise<void> {
  if (running) return;
  running = true;
  try {
    const now = opts.now ?? Date.now();
    const tenants = await prisma.tenant.findMany({
      where: { active: true, deletedAt: null, paraplanAccountsEnc: { not: null } },
      select: { id: true, paraplanAccountsEnc: true },
    });
    for (const t of tenants) {
      let accounts: ParaplanAccount[];
      try {
        accounts = decryptParaplanAccounts(t.paraplanAccountsEnc);
      } catch (e) {
        log.warn({ tenantId: t.id, err: (e as Error).message }, 'paraplan sync: аккаунты тенанта не разобраны');
        continue;
      }
      const settings = await settingsOf(t.id);
      const limits: ParaplanTickLimits = { maxRequests: settings.maxRequestsPerTick, pauseMs: settings.pauseSec * 1000 };
      const due = opts.onlyDue ? accounts.filter((a) => isDue(t.id, a.companyId, settings.intervalMin, now)) : accounts;
      if (!due.length) continue;
      for (const account of due) {
        const r = await syncAccount(t.id, account, new Date(), accounts, limits);
        lastRuns.set(runKey(t.id, account.companyId), { at: now, branch: account.branch, r });
      }
      // Отчёт по всем филиалам тенанта: тем, кто в этот раз не шёл, берём итог их прошлого прохода.
      reportTenantIntegration(t.id, accounts.flatMap((a) => {
        const last = lastRuns.get(runKey(t.id, a.companyId));
        return last ? [{ branch: last.branch, r: last.r }] : [];
      }));
    }
    beat('paraplan-sync');
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'paraplan sync cycle failed');
  } finally {
    running = false;
  }
}

export function startParaplanSync(): void {
  if (timer) return;
  timer = setInterval(() => { void paraplanTick({ onlyDue: true }); }, CHECK_MS);
  setTimeout(() => { void paraplanTick({ onlyDue: true }); }, 20_000); // первый проход скоро после старта: прохода ещё не было, идут все
  log.info({ checkMs: CHECK_MS, windowDays: WINDOW_DAYS }, 'paraplan-sync запущен');
}

export function stopParaplanSync(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
