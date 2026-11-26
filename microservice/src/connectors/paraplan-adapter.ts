// Параплан-адаптер: разбор ответов открытого API Параплана в наши типы и ОДНА чистая функция
// вердикта decideParaplanApply. Без сети и без БД: тестируется на фикстурах.
//
// Форма ответов взята из официальной спецификации открытого API Параплана (Swagger 2.0, версия 1.54.1):
// даты это объекты DateDto {year,month,day} и DateTimeDto {+hour,minute,second}, телефон это PhoneDto
// {phone,main,name} (phone без «+»). Строк-дат и «терпимого» разбора нет: другая форма это ParaplanShapeError
// ещё в клиенте (services/paraplan-client.ts).
//
// Параплан стоит ПОВЕРХ Битрикс24 у тенанта: Битрикс ведёт заявки из рекламы, Параплан знает, кто
// стал учеником, купил абонемент и сколько заплатил. Сшивка с WhatsApp-перепиской по телефону
// (normalizePhone, тот же вид, что Conversation.contactPhone); ID сделки Битрикс24 из комментария
// заявки хранится для аудита.
//
// Два пояса, не путать:
//  - пояс КОМПАНИИ Параплана (GET user -> user.companySettings.timeZone.id, запасной Asia/Almaty) нужен
//    только чтобы перевести время дня из ответов Параплана (заявка в 10:15, ученик в 16:40) в абсолютный момент;
//  - пояс ДАШБОРДА Asia/Almaty задаёт календарные дни: окно синка, строки paraplan_daily, периоды сводки.
//    Иначе у компании в другом поясе ночью дни итогов и сводки расходились бы (period_not_covered).
// Дата без времени (оплата, покупка) это деловой день: считается КОНЦОМ этого дня по поясу дашборда,
// так день не сдвигается при переводе и покупка в день первого сообщения не теряется.

import { normalizePhone } from '../lib/phone.ts';

// ─── Часовой пояс компании, даты, телефоны, комментарий заявки ──────────────

/** Пояс компании по умолчанию, если Параплан его не назвал. */
export const DEFAULT_TIME_ZONE = 'Asia/Almaty';
/** Пояс дашборда: по нему считаются все календарные дни (как в lib/date-window.ts). */
export const DASHBOARD_TIME_ZONE = 'Asia/Almaty';

/** Пояс из ответа Параплана, если это известный IANA-пояс; иначе Asia/Almaty. */
export function normalizeTimeZone(v: unknown): string {
  if (typeof v !== 'string' || !v) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v });
    return v;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function parts(tz: string, ms: number): Record<string, string> {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
}

/** Смещение пояса от UTC в миллисекундах в данный момент. */
function offsetMs(tz: string, ms: number): number {
  const p = parts(tz, ms);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Местное время пояса -> Date. Несуществующая календарная дата (13-й месяц, 31 июня) -> null. */
export function zonedTime(
  y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number, tz: string,
): Date | null {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const g = new Date(guess);
  if (Number.isNaN(g.getTime()) || g.getUTCFullYear() !== y || g.getUTCMonth() !== mo - 1 || g.getUTCDate() !== d) return null;
  return new Date(guess - offsetMs(tz, guess - offsetMs(tz, guess)));
}

/** Календарный день 'YYYY-MM-DD' момента в поясе компании. */
export function dayInZone(d: Date, tz: string): string {
  const p = parts(tz, d.getTime());
  return `${p.year}-${p.month}-${p.day}`;
}

/** Начало календарного дня 'YYYY-MM-DD' в поясе компании. */
export function startOfDay(day: string, tz: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return zonedTime(y, m, d, 0, 0, 0, 0, tz) ?? new Date(NaN);
}

/** Дата Параплана -> Date. Только объекты спецификации: DateTimeDto {year,month,day,hour,minute[,second]}
 *  (время дня местное время компании tz) и DateDto {year,month,day} (без времени возвращает конец этого дня
 *  по поясу ДАШБОРДА: деловой день не сдвигается). Не объект или несуществующая дата -> null. */
export function parseParaplanDate(v: unknown, tz: string = DEFAULT_TIME_ZONE): Date | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const y = Number(o.year), m = Number(o.month), d = Number(o.day);
  if (![y, m, d].every(Number.isInteger)) return null;
  if (o.hour === undefined || o.hour === null) return zonedTime(y, m, d, 23, 59, 59, 999, DASHBOARD_TIME_ZONE);
  return zonedTime(y, m, d, Number(o.hour), Number(o.minute ?? 0), Number(o.second ?? 0), 0, tz);
}

/** Телефон из PhoneDto {phone,main,name} или списка PhoneDto (главный первым, как отдаёт Параплан). Номер без
 *  «+» приводится к виду Conversation.contactPhone. Не PhoneDto -> null. */
export function paraplanPhone(v: unknown): string | null {
  if (Array.isArray(v)) return paraplanPhone(v.find((p) => p && (p as any).main) ?? v[0]);
  if (v === null || typeof v !== 'object') return null;
  const phone = (v as any).phone;
  return typeof phone === 'string' ? normalizePhone(phone) : null;
}

/** ID сделки Битрикс24 из комментария заявки: «Битрикс24: филиал …, занятие …, сделка 217» → "217". */
export function parseBitrixDealId(comment: unknown): string | null {
  if (typeof comment !== 'string') return null;
  const m = /Битрикс24\s*:[^]*?сделка\s*№?\s*(\d+)/i.exec(comment);
  return m ? m[1] : null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ─── Разбор ответов ──────────────────────────────────────────────────────────

export interface ParaplanPayment {
  id: string;
  studentId: string | null;
  phone: string | null;
  amount: number;
  paidAt: Date;
  /** Название категории прихода этой компании. */
  category: string;
  /** Оплата клиента (WORLD_TO_STUDENT): только такие идут в выручку. */
  clientPayment: boolean;
}

/** Оплаты (income/paginated). Категории у каждого филиала свои: названия берём из его справочника. */
export function parsePayments(items: any[], categoryNames: Map<string, string>, tz: string = DEFAULT_TIME_ZONE): ParaplanPayment[] {
  const out: ParaplanPayment[] = [];
  for (const it of items) {
    const paidAt = parseParaplanDate(it.paymentDate, tz);
    if (!paidAt) continue;
    const catId = it.operationCategoryId ? String(it.operationCategoryId) : null;
    out.push({
      id: String(it.id),
      studentId: it.to?.student?.id ? String(it.to.student.id) : null,
      phone: paraplanPhone(it.to?.student?.phone),
      amount: Number(it.sum) || 0,
      paidAt,
      category: catId ? (categoryNames.get(catId) ?? 'Категория не найдена') : 'Без категории',
      clientPayment: it.fromToFinancialOperationType === 'WORLD_TO_STUDENT',
    });
  }
  return out;
}

export interface ParaplanCharge {
  id: string;
  studentId: string;
  phone: string | null;
  subscriptionId: string;
  amount: number;
}

/** Списания с баланса ученика за абонемент (incomeFromSubscriptions). Дают телефон ученика для продаж. */
export function parseCharges(items: any[]): ParaplanCharge[] {
  return items.map((it) => ({
    id: String(it.id),
    studentId: String(it.from.student.id),
    phone: paraplanPhone(it.from.student.phone),
    subscriptionId: String(it.subscription.id),
    amount: Number(it.subscription.totalPrice ?? it.sum) || 0,
  }));
}

export interface ParaplanSale {
  id: string;
  studentId: string;
  purchasedAt: Date;
  /** totalPrice абонемента. */
  amount: number;
  type: string;
}

/** Продажи абонементов (reports/subscriptions/sales), QUANTITY и TIME вместе. */
export function parseSales(items: any[], tz: string = DEFAULT_TIME_ZONE): ParaplanSale[] {
  const out: ParaplanSale[] = [];
  for (const it of items) {
    const purchasedAt = parseParaplanDate(it.purchaseDate, tz);
    if (!purchasedAt) continue;
    out.push({
      id: String(it.id),
      studentId: String(it.student.id),
      purchasedAt,
      amount: Number(it.totalPrice) || 0,
      type: String(it.type ?? ''),
    });
  }
  return out;
}

export interface ParaplanLead {
  id: string;
  phone: string | null;
  createdAt: Date;
  studentId: string | null;
  statusId: string | null;
}

/** Заявка из списка leads/paginated. */
export function parseLead(it: any, tz: string = DEFAULT_TIME_ZONE): ParaplanLead | null {
  const createdAt = parseParaplanDate(it.creationDate, tz);
  if (!createdAt) return null;
  return {
    id: String(it.id),
    phone: paraplanPhone(it.phone),
    createdAt,
    studentId: it.student?.id ? String(it.student.id) : null,
    statusId: it.statusId ? String(it.statusId) : null,
  };
}

export interface ParaplanLeadDetail extends ParaplanLead {
  /** ID сделки Битрикс24 из комментария (для аудита). Самого комментария не храним. */
  bitrixDealId: string | null;
  /** Когда заявку перевели в ученики: ранняя запись leadHistoryList с type = CONVERSION_TO_STUDENT. */
  convertedAt: Date | null;
}

/** Карточка заявки (leads/{id}, LeadDetailsDto). Телефон: phoneList (главный первым), иначе phone. */
export function parseLeadDetail(it: any, tz: string = DEFAULT_TIME_ZONE): ParaplanLeadDetail | null {
  const base = parseLead(it, tz);
  if (!base) return null;
  let convertedAt: Date | null = null;
  let studentId = base.studentId;
  for (const h of Array.isArray(it.leadHistoryList) ? it.leadHistoryList : []) {
    if (h?.type !== 'CONVERSION_TO_STUDENT') continue;
    const at = parseParaplanDate(h.creationDate, tz);
    if (at && (!convertedAt || at < convertedAt)) convertedAt = at;
    if (!studentId && h.student?.id) studentId = String(h.student.id);
  }
  return {
    ...base,
    studentId,
    phone: paraplanPhone(it.phoneList) ?? base.phone,
    bitrixDealId: parseBitrixDealId(it.comment),
    convertedAt,
  };
}

export interface ParaplanStudent {
  id: string;
  phone: string | null;
  createdAt: Date | null;
}

/** Карточка ученика (students/{id}, StudentDetailsDto): creationDate это DateDto без времени. ФИО, дату рождения и
 *  баланс не берём и не храним. */
export function parseStudent(it: any, tz: string = DEFAULT_TIME_ZONE): ParaplanStudent {
  return { id: String(it.id), phone: paraplanPhone(it.phone), createdAt: parseParaplanDate(it.creationDate, tz) };
}

// ─── Вердикт ─────────────────────────────────────────────────────────────────

export interface ParaplanPurchase { saleId: string; purchasedAt: Date; amount: number }
export interface ParaplanPaymentFact { id: string; paidAt: Date; amount: number; category: string }

/** Что известно об одном ученике. payments в вердикт НЕ входят: оплата за пробный урок (и вообще любая
 *  оплата без покупки абонемента) продажей не считается, оплаты нужны только для зеркала выручки. */
export interface ParaplanStudentFact {
  studentId: string;
  /** Когда ученик заведён (заявка конвертирована или создан вручную). null = не знаем. */
  createdAt: Date | null;
  bitrixDealId: string | null;
  purchases: ParaplanPurchase[];
  payments: ParaplanPaymentFact[];
}
/** Ученик с этим телефоном в любом филиале сети (students/paginated по телефону): только id и дата заведения. */
export interface ParaplanHistoryStudent { studentId: string; createdAt: Date | null }
/** Все ученики номера по сети филиалов тенанта. complete=false: какой-то филиал не ответил (пауза, стоп, потолок
 *  запросов, слишком много совпадений), историю нельзя считать полной. */
export interface ParaplanPhoneHistory { complete: boolean; students: ParaplanHistoryStudent[] }

export interface ParaplanFacts {
  students: ParaplanStudentFact[];
  /** История номера по сети филиалов. Без полной истории продажу и квал не решаем (pending). */
  history?: ParaplanPhoneHistory;
  /** Начало окна синка. Ученик, заведённый раньше него, мог купить настоящий первый абонемент вне окна:
   *  то, что мы видим внутри окна, может быть продлением, и продажей его не выдаём. */
  windowStart: Date;
}

export interface ParaplanConvState {
  firstMessageAt: Date | null;
  qualifiedAt: Date | null;
  saleCompleted: boolean;
}

export interface ParaplanVerdict {
  qualify: boolean;
  sell: boolean;
  reason: 'no_first_message' | 'returning_client' | 'pending' | 'no_students' | 'in_window';
  /** Момент квала по фактам (ранний подходящий ученик), даже если на переписке квал уже стоит. */
  qualifiedAt: Date | null;
  /** Первая покупка абонемента подходящих учеников, даже если продажа на переписке уже стоит. */
  sale: { studentId: string; saleId: string; at: Date; amount: number } | null;
  /** Подходящие ученики: заведены не раньше первого сообщения. Только их записи зеркалим. */
  students: ParaplanStudentFact[];
}

/** Что сделать с перепиской по фактам Параплана. ЕДИНАЯ точка истины: синк, сводка и будущий дашборд
 *  берут только её (AGENTS.md §4). Клиент это НОМЕР ТЕЛЕФОНА (решение Александра 23.10.2026). Правила:
 *  - постоянный клиент: если у номера есть ХОТЬ ОДИН ученик (в любом филиале тенанта) с датой заведения раньше
 *    первого сообщения, то ни квала, ни продажи (reason 'returning_client'). Новые ученики того же номера
 *    (братья и сёстры) рекламе не засчитываются;
 *  - не гадаем (reason 'pending'): у кого-то из учеников номера дата заведения неизвестна (карточку ещё не
 *    прочитали) или история номера по сети филиалов неполна (филиал на паузе или остановлен, потолок запросов);
 *    решится на одном из следующих тиков;
 *  - квал = ученик заведён (заявка конвертирована или создан вручную) НЕ РАНЬШЕ первого сообщения;
 *  - продажа = ПЕРВАЯ покупка абонемента такого ученика (reports/subscriptions/sales, purchaseDate,
 *    сумма totalPrice) не раньше первого сообщения; ставится один раз и не снимается;
 *  - абонемент с нулевой суммой не продажа; оплата за пробный урок не продажа (оплаты не в фактах покупок);
 *  - продажа только у ученика, заведённого не раньше windowStart (начала окна синка): у более старого
 *    видимая в окне покупка может быть продлением, а настоящая первая лежит вне окна. Квал при этом
 *    остаётся.
 *  Даты заведения без времени (DateDto) сравниваются по концу дня Алматы, как и раньше. */
export function decideParaplanApply(conv: ParaplanConvState, facts: ParaplanFacts): ParaplanVerdict {
  const none = (reason: ParaplanVerdict['reason']): ParaplanVerdict =>
    ({ qualify: false, sell: false, reason, qualifiedAt: null, sale: null, students: [] });
  if (!conv.firstMessageAt) return none('no_first_message');
  const t0 = conv.firstMessageAt.getTime();

  // Все известные ученики номера: из фактов окна и из истории по сети филиалов. Один и тот же ученик в двух
  // источниках: берём раньшую из известных дат.
  const known = new Map<string, Date | null>();
  const note = (id: string, at: Date | null) => {
    const prev = known.get(id);
    known.set(id, prev && (!at || prev.getTime() <= at.getTime()) ? prev : (at ?? prev ?? null));
  };
  for (const st of facts.students) note(st.studentId, st.createdAt);
  for (const st of facts.history?.students ?? []) note(st.studentId, st.createdAt);

  const dates = [...known.values()];
  if (dates.some((d) => d && d.getTime() < t0)) return none('returning_client');
  if (dates.some((d) => !d)) return none('pending');

  const students = facts.students.filter((s) => s.createdAt && s.createdAt.getTime() >= t0);
  if (!students.length) return none('no_students');
  if (!facts.history || !facts.history.complete) return none('pending');

  const qualifiedAt = students.reduce((min, s) => (s.createdAt!.getTime() < min.getTime() ? s.createdAt! : min), students[0].createdAt!);

  let sale: ParaplanVerdict['sale'] = null;
  for (const s of students) {
    if (s.createdAt!.getTime() < facts.windowStart.getTime()) continue;
    for (const p of s.purchases) {
      if (!(p.amount > 0) || p.purchasedAt.getTime() < t0) continue;
      const earlier = !sale || p.purchasedAt.getTime() < sale.at.getTime()
        || (p.purchasedAt.getTime() === sale.at.getTime() && p.saleId < sale.saleId);
      if (earlier) sale = { studentId: s.studentId, saleId: p.saleId, at: p.purchasedAt, amount: p.amount };
    }
  }

  return { qualify: !conv.qualifiedAt, sell: !!sale && !conv.saleCompleted, reason: 'in_window', qualifiedAt, sale, students };
}

// ─── Сборка фактов и дневных итогов ──────────────────────────────────────────

/** Сгруппировать факты по нормализованному телефону. studentPhones: ученик → телефон (из оплат,
 *  списаний, заявок или карточек); ученика без телефона в группы не берём.
 *  Дата заведения ученика = РАНЬШЕЙ из двух: даты в его карточке (students/{id}, creationDate) и
 *  момента перевода заявки в ученики. Заявка, конвертированная после первого сообщения, не должна
 *  делать «новым» ученика, которого завели давно. Карточка обязательна: нет карточки, нет даты
 *  (createdAt = null), ученик не подходит, пока карточку не прочитали. */
export function buildPhoneFacts(input: {
  payments: ParaplanPayment[];
  sales: ParaplanSale[];
  leads: ParaplanLeadDetail[];
  studentPhones: Map<string, string>;
  /** studentId → creationDate из карточки students/{id}. */
  cardCreatedAt: Map<string, Date>;
}): Map<string, ParaplanStudentFact[]> {
  const out = new Map<string, ParaplanStudentFact[]>();
  for (const [studentId, phone] of input.studentPhones) {
    const card = input.cardCreatedAt.get(studentId) ?? null;
    const converted = input.leads
      .filter((l) => l.studentId === studentId && l.convertedAt)
      .reduce<Date | null>((min, l) => (!min || l.convertedAt!.getTime() < min.getTime() ? l.convertedAt! : min), null);
    const fact: ParaplanStudentFact = {
      studentId,
      createdAt: card && converted && converted.getTime() < card.getTime() ? converted : card,
      bitrixDealId: input.leads.find((l) => l.studentId === studentId && l.bitrixDealId)?.bitrixDealId ?? null,
      purchases: input.sales
        .filter((s) => s.studentId === studentId)
        .map((s) => ({ saleId: s.id, purchasedAt: s.purchasedAt, amount: s.amount })),
      payments: input.payments
        .filter((p) => p.clientPayment && p.studentId === studentId)
        .map((p) => ({ id: p.id, paidAt: p.paidAt, amount: p.amount, category: p.category })),
    };
    (out.get(phone) ?? out.set(phone, []).get(phone)!).push(fact);
  }
  return out;
}

export interface ParaplanDailyRow {
  day: string; // YYYY-MM-DD, календарный день по Asia/Almaty
  leads: number;
  newStudents: number;
  subscriptionSales: number;
  subscriptionSalesSum: number;
  payments: number;
  paymentsSum: number;
  paymentsByCategory: Record<string, { count: number; sum: number }>;
}

/** Обезличенные дневные итоги филиала за указанные дни (по одной строке на день, нули тоже). Дни по
 *  поясу дашборда Asia/Almaty, чтобы совпадали с периодами сводки.
 *  leads: даты создания заявок; converted: даты перевода заявок в ученики (новые ученики по заявкам).
 *  Продажи: все покупки абонементов (новые и продления), выручка: только оплаты клиентов. */
export function dailyTotals(days: string[], input: {
  leads: Date[];
  converted: Date[];
  sales: ParaplanSale[];
  payments: ParaplanPayment[];
}): ParaplanDailyRow[] {
  const dayOf = (d: Date) => dayInZone(d, DASHBOARD_TIME_ZONE);
  const rows = new Map<string, ParaplanDailyRow>(days.map((day) => [day, {
    day, leads: 0, newStudents: 0, subscriptionSales: 0, subscriptionSalesSum: 0,
    payments: 0, paymentsSum: 0, paymentsByCategory: {},
  }]));
  for (const d of input.leads) { const r = rows.get(dayOf(d)); if (r) r.leads++; }
  for (const d of input.converted) { const r = rows.get(dayOf(d)); if (r) r.newStudents++; }
  for (const s of input.sales) {
    const r = rows.get(dayOf(s.purchasedAt));
    if (!r) continue;
    r.subscriptionSales++;
    r.subscriptionSalesSum = round2(r.subscriptionSalesSum + s.amount);
  }
  for (const p of input.payments) {
    if (!p.clientPayment) continue;
    const r = rows.get(dayOf(p.paidAt));
    if (!r) continue;
    r.payments++;
    r.paymentsSum = round2(r.paymentsSum + p.amount);
    const c = (r.paymentsByCategory[p.category] ||= { count: 0, sum: 0 });
    c.count++;
    c.sum = round2(c.sum + p.amount);
  }
  return days.map((d) => rows.get(d)!);
}
