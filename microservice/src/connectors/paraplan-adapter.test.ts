// Параплан-адаптер: разбор фикстур (синтетика), ID сделки Битрикс24 из комментария, телефон, вердикт.
import { describe, it, expect } from 'vitest';
import incomeFixture from '../__fixtures__/paraplan/income.json';
import chargesFixture from '../__fixtures__/paraplan/income-from-subscriptions.json';
import categoriesFixture from '../__fixtures__/paraplan/categories-income.json';
import salesFixture from '../__fixtures__/paraplan/sales-quantity.json';
import salesEmpty from '../__fixtures__/paraplan/sales-time-empty.json';
import leadsFixture from '../__fixtures__/paraplan/leads.json';
import leadDetailFixture from '../__fixtures__/paraplan/lead-detail.json';
import studentFixture from '../__fixtures__/paraplan/student-detail.json';
import {
  parseParaplanDate, paraplanPhone, parseBitrixDealId, parsePayments, parseCharges, parseSales, parseLead,
  parseLeadDetail, parseStudent, decideParaplanApply, buildPhoneFacts, dailyTotals,
  normalizeTimeZone, dayInZone, startOfDay, zonedTime, DEFAULT_TIME_ZONE, DASHBOARD_TIME_ZONE,
  type ParaplanStudentFact, type ParaplanConvState, type ParaplanPhoneHistory,
} from './paraplan-adapter.ts';
import { jidToPhone, normalizePhone } from '../lib/phone.ts';

const A1 = '00000000-0000-4000-8000-0000000000a1';
const A2 = '00000000-0000-4000-8000-0000000000a2';
const A3 = '00000000-0000-4000-8000-0000000000a3';
const cats = new Map(categoriesFixture.categoryList.map((c) => [c.id, c.name]));

describe('parseParaplanDate', () => {
  it('объект с временем читается как время Алматы', () => {
    expect(parseParaplanDate({ year: 2026, month: 10, day: 19, hour: 10, minute: 15 })!.toISOString()).toBe('2026-10-19T05:15:00.000Z');
  });
  it('объект без времени = конец дня Алматы', () => {
    expect(parseParaplanDate({ year: 2026, month: 10, day: 20 })!.toISOString()).toBe('2026-10-20T18:59:59.999Z');
  });
  it('строка без пояса = Алматы, с поясом как есть, только дата = конец дня', () => {
    // секунды из DateTimeDto учитываются, строки не принимаются: по спецификации даты это объекты
    expect(parseParaplanDate({ year: 2026, month: 10, day: 19, hour: 14, minute: 30, second: 7 })!.toISOString()).toBe('2026-10-19T09:30:07.000Z');
    for (const str of ['2026-10-19T14:30:00', '2026-10-19T14:30:00Z', '2026-10-19']) expect(parseParaplanDate(str), str).toBeNull();
  });
  it('мусор → null', () => {
    for (const v of [null, undefined, '', 'вчера', {}, { year: 2026 }, { year: 2026, month: 13, day: 40 }, 5]) {
      expect(parseParaplanDate(v), String(JSON.stringify(v))).toBeNull();
    }
  });
});

describe('телефон', () => {
  it('Параплан отдаёт без «+»: 77000000107 → тот же вид, что Conversation.contactPhone', () => {
    const dto = { phone: '77000000107', main: true, name: 'Мама' };
    expect(paraplanPhone(dto)).toBe('+77000000107');
    expect(paraplanPhone(dto)).toBe(jidToPhone('77000000107@s.whatsapp.net')); // как кладёт вебхук WhatsApp
    expect(paraplanPhone(dto)).toBe(normalizePhone('+7 700 000 01 07'));
  });
  it('объект {phone,main,name} и список объектов (главный первым)', () => {
    expect(paraplanPhone({ phone: '77000000101', main: true, name: 'Мама 1' })).toBe('+77000000101');
    expect(paraplanPhone([{ phone: '77000000102', main: false }, { phone: '77000000101', main: true }])).toBe('+77000000101');
    expect(paraplanPhone([])).toBeNull();
    expect(paraplanPhone(null)).toBeNull();
    expect(paraplanPhone({ phone: 'нет' })).toBeNull();
    expect(paraplanPhone('77000000107')).toBeNull(); // по спецификации телефон всегда PhoneDto, голая строка это не она
  });
});

describe('parseBitrixDealId', () => {
  it('настоящий формат комментария заявки', () => {
    expect(parseBitrixDealId('Битрикс24: филиал Жулдыз, занятие 24.10.2026 11:00:00, сделка 217')).toBe('217');
    expect(parseBitrixDealId('Битрикс24: филиал Байтал, занятие 25.10.2026 10:00:00, сделка 5')).toBe('5');
    expect(parseBitrixDealId('битрикс24 : филиал Байтал, занятие 1.11.2026, сделка №4021.')).toBe('4021');
  });
  it('мусор и чужие комментарии → null', () => {
    for (const v of [null, undefined, '', 42, 'просто текст', 'сделка 217', 'Битрикс24: филиал Жулдыз, занятие 24.10.2026 11:00:00', 'Битрикс24: сделка без номера']) {
      expect(parseBitrixDealId(v), String(v)).toBeNull();
    }
  });
});

describe('разбор оплат, списаний, продаж', () => {
  it('оплаты: сумма, дата, ученик, категория по справочнику компании, оплата клиента только WORLD_TO_STUDENT', () => {
    const p = parsePayments(incomeFixture.itemList, cats);
    expect(p).toHaveLength(5);
    expect(p[0]).toMatchObject({ amount: 15000, studentId: A1, phone: '+77000000101', category: 'Оплата за абонемент', clientPayment: true });
    expect(p[1]).toMatchObject({ amount: 2000, category: 'Оплата за пробный урок', clientPayment: true });
    expect(p[3]).toMatchObject({ amount: 1500, category: 'Оплата за подгузник' });
    expect(p[4]).toMatchObject({ clientPayment: false, studentId: null, phone: null, category: 'Без категории' });
    expect(p[0].paidAt.toISOString()).toBe('2026-10-20T18:59:59.999Z');
  });

  it('категория, которой нет в справочнике этой компании, не теряется', () => {
    const p = parsePayments([{ ...incomeFixture.itemList[0], operationCategoryId: 'чужая' }], cats);
    expect(p[0].category).toBe('Категория не найдена');
  });

  it('списания за абонементы: ученик, телефон, абонемент, сумма', () => {
    const c = parseCharges(chargesFixture.itemList);
    expect(c).toHaveLength(2);
    expect(c[0]).toMatchObject({ studentId: A1, phone: '+77000000101', amount: 15000 });
    expect(c[0].subscriptionId).toBe('00000000-0000-4000-8000-000000000301');
  });

  it('продажи: QUANTITY разбираются, пустой TIME даёт []', () => {
    const q = parseSales(salesFixture.itemList);
    expect(q).toHaveLength(2);
    expect(q[0]).toMatchObject({ studentId: A1, amount: 15000, type: 'QUANTITY' });
    expect(q[1].purchasedAt.toISOString()).toBe('2026-10-21T18:59:59.999Z');
    expect(parseSales(salesEmpty.itemList)).toEqual([]);
  });

  it('в разобранных данных нет ФИО, дат рождения и комментариев', () => {
    const dump = JSON.stringify([
      parsePayments(incomeFixture.itemList, cats), parseCharges(chargesFixture.itemList), parseSales(salesFixture.itemList),
      leadsFixture.itemList.map((x) => parseLead(x)), parseLeadDetail(leadDetailFixture.lead), parseStudent(studentFixture.student),
    ]);
    expect(dump).not.toMatch(/Ученик \d|Мама \d|Сотрудник|birthday|Жулдыз|занятие/);
  });
});

describe('заявки', () => {
  it('список (LeadExtendedDto): телефон PhoneDto, момент создания DateTimeDto, ученик', () => {
    const byId = (suffix: string) => parseLead(leadsFixture.itemList.find((x) => x.id.endsWith(suffix))!)!;
    expect(byId('b1')).toMatchObject({ phone: '+77000000101', studentId: A1 });
    expect(byId('b1').createdAt.toISOString()).toBe('2026-10-19T05:15:00.000Z');
    expect(byId('b2').createdAt.toISOString()).toBe('2026-10-19T09:30:00.000Z');
    expect(byId('b3')).toMatchObject({ studentId: null });
  });

  it('карточка: ID сделки из comment и момент перевода в ученики из leadHistoryList', () => {
    const d = parseLeadDetail(leadDetailFixture.lead)!;
    expect(d.bitrixDealId).toBe('217');
    expect(d.studentId).toBe(A1);
    expect(d.phone).toBe('+77000000101');
    expect(d.convertedAt!.toISOString()).toBe('2026-10-19T11:40:00.000Z'); // 16:40 Алматы
  });

  it('карточка без перевода: convertedAt null', () => {
    const plain = { ...leadDetailFixture.lead, student: null, comment: null, leadHistoryList: [leadDetailFixture.lead.leadHistoryList[0]] };
    expect(parseLeadDetail(plain)).toMatchObject({ convertedAt: null, bitrixDealId: null, studentId: null });
  });

  it('момент «стал учеником» только по записи type = CONVERSION_TO_STUDENT; смена статуса и названия не в счёт', () => {
    const [created, conversion] = leadDetailFixture.lead.leadHistoryList;
    // смена статуса на «успешный» без перевода в ученика переводом не считается, как бы статус ни назывался
    const transition = { ...conversion, type: 'STATE_TRANSITION', student: null };
    expect(parseLeadDetail({ ...leadDetailFixture.lead, student: null, leadHistoryList: [created, transition] })!.convertedAt).toBeNull();
    // перевод берётся по типу, даже если ученик в записи не указан; при двух записях берётся ранняя
    const later = { ...conversion, id: 'x', creationDate: { year: 2026, month: 10, day: 25, hour: 9, minute: 0, second: 0 } };
    const d = parseLeadDetail({ ...leadDetailFixture.lead, leadHistoryList: [later, conversion] })!;
    expect(d.convertedAt!.toISOString()).toBe('2026-10-19T11:40:00.000Z');
  });

  it('карточка ученика: телефон и дата заведения, баланс и прочее не берём', () => {
    const s = parseStudent(studentFixture.student);
    // StudentDetailsDto.creationDate это DateDto без времени: конец дня 18 октября по Алматы
    expect(s).toEqual({ id: A3, phone: '+77000000103', createdAt: new Date('2026-10-18T18:59:59.999Z') });
  });
});

describe('decideParaplanApply', () => {
  const WINDOW_START = new Date('2026-09-18T00:00:00+05:00');
  // По умолчанию история номера по сети филиалов полная и пустая (кроме самих учеников из фактов)
  const decide = (c: ParaplanConvState, f: { students: ParaplanStudentFact[]; windowStart?: Date; history?: ParaplanPhoneHistory }) =>
    decideParaplanApply(c, { windowStart: WINDOW_START, history: { complete: true, students: [] }, ...f });
  const firstMsg = new Date('2026-10-19T04:00:00Z');
  const conv = (over: Partial<ParaplanConvState> = {}): ParaplanConvState => ({ firstMessageAt: firstMsg, qualifiedAt: null, saleCompleted: false, ...over });
  const student = (over: Partial<ParaplanStudentFact> = {}): ParaplanStudentFact => ({
    studentId: A1, createdAt: new Date('2026-10-19T11:40:00Z'), bitrixDealId: '217', purchases: [], payments: [], ...over,
  });
  const buy = (id: string, at: string, amount = 15000) => ({ saleId: id, purchasedAt: new Date(at), amount });

  it('до первого сообщения ничего: ученик заведён раньше = постоянный клиент', () => {
    const v = decide(conv(), { students: [student({ createdAt: new Date('2026-10-01T05:00:00Z'), purchases: [buy('s1', '2026-10-20T10:00:00Z')] })] });
    expect(v).toMatchObject({ qualify: false, sell: false, reason: 'returning_client', sale: null });
    expect(v.students).toEqual([]);
  });

  it('нет первого сообщения или неизвестна дата заведения: не гадаем', () => {
    expect(decide(conv({ firstMessageAt: null }), { students: [student()] })).toMatchObject({ qualify: false, sell: false, reason: 'no_first_message' });
    // дата заведения неизвестна (карточку ещё не прочитали): решение откладывается, не гадаем
    expect(decide(conv(), { students: [student({ createdAt: null })] })).toMatchObject({ qualify: false, sell: false, reason: 'pending' });
    expect(decide(conv(), { students: [] })).toMatchObject({ qualify: false, sell: false, reason: 'no_students' });
  });

  it('ученик заведён после сообщения → квал один раз', () => {
    const facts = { students: [student()] };
    const v = decide(conv(), facts);
    expect(v).toMatchObject({ qualify: true, sell: false, reason: 'in_window', sale: null });
    expect(v.qualifiedAt).toEqual(new Date('2026-10-19T11:40:00Z'));
    expect(decide(conv({ qualifiedAt: v.qualifiedAt }), facts)).toMatchObject({ qualify: false });
  });

  it('первая покупка абонемента → продажа один раз; продление не перебивает первую', () => {
    const facts = { students: [student({ purchases: [buy('s2', '2026-10-25T10:00:00Z', 20000), buy('s1', '2026-10-20T10:00:00Z')] })] };
    const v = decide(conv(), facts);
    expect(v).toMatchObject({ qualify: true, sell: true });
    expect(v.sale).toEqual({ studentId: A1, saleId: 's1', at: new Date('2026-10-20T10:00:00Z'), amount: 15000 });
    // повторная обработка: продажа уже стоит, ничего не снимается и не добавляется
    const done = decide(conv({ qualifiedAt: v.qualifiedAt, saleCompleted: true }), facts);
    expect(done).toMatchObject({ qualify: false, sell: false });
    expect(done.sale!.saleId).toBe('s1'); // для зеркала записей вердикт про первую продажу тот же
  });

  it('покупка до первого сообщения продажей не считается', () => {
    const v = decide(conv(), { students: [student({ purchases: [buy('old', '2026-10-18T10:00:00Z')] })] });
    expect(v).toMatchObject({ qualify: true, sell: false, sale: null });
  });

  it('оплата за пробный урок продажей не считается', () => {
    const trial = { id: 'p1', paidAt: new Date('2026-10-20T10:00:00Z'), amount: 2000, category: 'Оплата за пробный урок' };
    const v = decide(conv(), { students: [student({ payments: [trial] })] });
    expect(v).toMatchObject({ qualify: true, sell: false, sale: null });
  });

  it('абонемент с нулевой суммой не продажа', () => {
    const v = decide(conv(), { students: [student({ purchases: [buy('free', '2026-10-20T10:00:00Z', 0)] })] });
    expect(v.sale).toBeNull();
  });

  it('несколько детей одной мамы: уже был старший брат до сообщения, новый ребёнок рекламе не засчитывается (клиент это номер)', () => {
    const old = student({ studentId: A2, createdAt: new Date('2026-09-01T05:00:00Z'), purchases: [buy('old', '2026-10-21T10:00:00Z')] });
    const v = decide(conv(), { students: [old, student({ purchases: [buy('s1', '2026-10-22T10:00:00Z')] })] });
    expect(v).toMatchObject({ qualify: false, sell: false, reason: 'returning_client', sale: null });
    expect(v.students).toEqual([]);
  });
});

// Клиент это номер телефона (решение Александра 23.10.2026)
describe('decideParaplanApply: клиент = номер телефона', () => {
  const firstMsg = new Date('2026-10-19T04:00:00Z');
  const conv: ParaplanConvState = { firstMessageAt: firstMsg, qualifiedAt: null, saleCompleted: false };
  const windowStart = new Date('2026-09-18T00:00:00+05:00');
  const NEW = A1; // новый ребёнок, заведён 19.10 после сообщения, купил абонемент
  const OLD = '00000000-0000-4000-8000-0000000000aa'; // старший ребёнок той же мамы
  const fact = (over: Partial<ParaplanStudentFact> = {}): ParaplanStudentFact => ({
    studentId: NEW, createdAt: new Date('2026-10-19T11:40:00Z'), bitrixDealId: null, payments: [],
    purchases: [{ saleId: 's1', purchasedAt: new Date('2026-10-20T10:00:00Z'), amount: 15000 }], ...over,
  });
  const decide = (facts: { students: ParaplanStudentFact[]; history?: ParaplanPhoneHistory }) =>
    decideParaplanApply(conv, { windowStart, ...facts });
  const NOTHING = { qualify: false, sell: false, qualifiedAt: null, sale: null, students: [] };

  it('мама с ребёнком с 2024 и новый ребёнок после сообщения: returning_client, ни квала, ни продажи', () => {
    const history = { complete: true, students: [{ studentId: OLD, createdAt: new Date('2024-03-05T18:59:59.999Z') }, { studentId: NEW, createdAt: new Date('2026-10-19T18:59:59.999Z') }] };
    expect(decide({ students: [fact()], history })).toEqual({ ...NOTHING, reason: 'returning_client' });
  });

  it('старший ребёнок в другом филиале: тоже returning_client (история приходит по всей сети)', () => {
    const history = { complete: true, students: [{ studentId: 'other-branch-kid', createdAt: new Date('2025-09-01T18:59:59.999Z') }] };
    expect(decide({ students: [fact()], history })).toMatchObject({ ...NOTHING, reason: 'returning_client' });
  });

  it('номер без истории, ученик заведён вручную в день сообщения: новый клиент, квал и продажа', () => {
    // заведён вручную без перевода заявки: дата только DateDto (конец дня 19.10 по Алматы), сообщение в тот же день утром
    const manual = fact({ createdAt: new Date('2026-10-19T18:59:59.999Z') });
    const history = { complete: true, students: [{ studentId: NEW, createdAt: new Date('2026-10-19T18:59:59.999Z') }] };
    const v = decide({ students: [manual], history });
    expect(v).toMatchObject({ qualify: true, sell: true, reason: 'in_window' });
    expect(v.sale!.saleId).toBe('s1');
  });

  it('новый брат или сестра после сообщения рекламе не засчитываются, если у номера уже был ученик до сообщения', () => {
    const sibling = fact({ studentId: 'sibling', purchases: [{ saleId: 's2', purchasedAt: new Date('2026-10-22T10:00:00Z'), amount: 15000 }] });
    const history = { complete: true, students: [{ studentId: OLD, createdAt: new Date('2025-02-01T18:59:59.999Z') }] };
    expect(decide({ students: [fact(), sibling], history })).toMatchObject({ ...NOTHING, reason: 'returning_client' });
  });

  it('карточка не прочитана или у ученика номера неизвестна дата: pending, не гадаем', () => {
    const history = { complete: true, students: [] };
    expect(decide({ students: [fact({ createdAt: null })], history })).toMatchObject({ ...NOTHING, reason: 'pending' });
    // у другого ученика того же номера дата неизвестна
    expect(decide({ students: [fact()], history: { complete: true, students: [{ studentId: 'x', createdAt: null }] } })).toMatchObject({ ...NOTHING, reason: 'pending' });
  });

  it('какой-то филиал недоступен (история неполная) или истории нет: pending', () => {
    expect(decide({ students: [fact()], history: { complete: false, students: [] } })).toMatchObject({ ...NOTHING, reason: 'pending' });
    expect(decide({ students: [fact()] })).toMatchObject({ ...NOTHING, reason: 'pending' });
  });

  it('но известный более ранний ученик решает и при неполной истории: returning_client', () => {
    const history = { complete: false, students: [{ studentId: OLD, createdAt: new Date('2024-03-05T18:59:59.999Z') }] };
    expect(decide({ students: [fact()], history })).toMatchObject({ ...NOTHING, reason: 'returning_client' });
  });

  it('один и тот же ученик в фактах и в истории: берётся ранняя из известных дат', () => {
    // в списке только дата без времени (конец дня), в фактах точное время перевода заявки: точное время раньше
    const history = { complete: true, students: [{ studentId: NEW, createdAt: new Date('2026-10-19T18:59:59.999Z') }] };
    const v = decide({ students: [fact({ createdAt: new Date('2026-10-19T11:40:00Z') })], history });
    expect(v.qualifiedAt).toEqual(new Date('2026-10-19T11:40:00Z'));
  });
});

describe('decideParaplanApply: окно синка (B2)', () => {
  const firstMsg = new Date('2026-08-20T04:00:00Z');
  const conv: ParaplanConvState = { firstMessageAt: firstMsg, qualifiedAt: null, saleCompleted: false };
  const windowStart = new Date('2026-09-18T00:00:00+05:00');
  const mk = (createdAt: string, saleAt: string): ParaplanStudentFact => ({
    studentId: A1, createdAt: new Date(createdAt), bitrixDealId: null, payments: [],
    purchases: [{ saleId: 'renewal', purchasedAt: new Date(saleAt), amount: 15000 }],
  });

  it('продление у старого ученика (заведён до окна синка) продажей не выдаётся, квал остаётся', () => {
    const v = decideParaplanApply(conv, { history: { complete: true, students: [] }, students: [mk('2026-09-01T05:00:00Z', '2026-10-20T10:00:00Z')], windowStart });
    expect(v).toMatchObject({ qualify: true, sell: false, sale: null, reason: 'in_window' });
  });

  it('ученик заведён внутри окна: его первая покупка продажа', () => {
    const v = decideParaplanApply(conv, { history: { complete: true, students: [] }, students: [mk('2026-09-18T00:00:00+05:00', '2026-10-20T10:00:00Z')], windowStart });
    expect(v.sale).toMatchObject({ saleId: 'renewal' });
    expect(v.sell).toBe(true);
  });

  it('граница: заведён раньше начала окна на секунду, продажи нет', () => {
    const v = decideParaplanApply(conv, { history: { complete: true, students: [] }, students: [mk('2026-09-17T18:59:59Z', '2026-10-20T10:00:00Z')], windowStart });
    expect(v.sale).toBeNull();
  });
});

describe('сборка фактов и дневные итоги', () => {
  const cats2 = parsePayments(incomeFixture.itemList, cats);
  const sales = parseSales(salesFixture.itemList);
  const lead = parseLeadDetail(leadDetailFixture.lead)!;

  it('факты по телефону: покупки и оплаты ученика, ID сделки; чужие оплаты (не WORLD_TO_STUDENT) не попадают', () => {
    const facts = buildPhoneFacts({
      payments: cats2, sales, leads: [lead],
      studentPhones: new Map([[A1, '+77000000101'], [A2, '+77000000102'], [A3, '+77000000103']]),
      cardCreatedAt: new Map([[A1, lead.convertedAt!]]),
    });
    const f1 = facts.get('+77000000101')![0];
    expect(f1).toMatchObject({ studentId: A1, bitrixDealId: '217', createdAt: lead.convertedAt });
    expect(f1.purchases).toEqual([{ saleId: '00000000-0000-4000-8000-000000000301', purchasedAt: sales[0].purchasedAt, amount: 15000 }]);
    expect(f1.payments).toHaveLength(1);
    const f2 = facts.get('+77000000102')![0];
    expect(f2.createdAt).toBeNull();
    expect(f2.payments.map((p) => p.category)).toEqual(['Оплата за пробный урок', 'Оплата за абонемент']);
    expect(facts.get('+77000000103')![0].purchases).toEqual([]);
  });

  it('два ребёнка с одним телефоном лежат в одной группе', () => {
    const facts = buildPhoneFacts({
      payments: [], sales: [], leads: [],
      studentPhones: new Map([[A1, '+77000000101'], [A2, '+77000000101']]),
      cardCreatedAt: new Map(),
    });
    expect(facts.get('+77000000101')!.map((s) => s.studentId)).toEqual([A1, A2]);
  });

  it('дневные итоги: заявки, новые ученики, продажи, оплаты по категориям; нулевые дни есть', () => {
    const days = ['2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22'];
    const rows = dailyTotals(days, {
      leads: leadsFixture.itemList.map((x) => parseLead(x)).map((l) => l!.createdAt),
      converted: [lead.convertedAt!],
      sales,
      payments: cats2,
    });
    expect(rows.map((r) => r.day)).toEqual(days);
    expect(rows[0]).toMatchObject({ leads: 2, newStudents: 1, subscriptionSales: 0, payments: 0 });
    expect(rows[1]).toMatchObject({ subscriptionSales: 1, subscriptionSalesSum: 15000, payments: 2, paymentsSum: 17000 });
    expect(rows[1].paymentsByCategory).toEqual({ 'Оплата за абонемент': { count: 1, sum: 15000 }, 'Оплата за пробный урок': { count: 1, sum: 2000 } });
    // 21 октября: заявка b3, продажа sub302, две оплаты клиентов (абонемент, подгузник), приход без ученика (3000) не считается
    expect(rows[2]).toMatchObject({ leads: 1, subscriptionSales: 1, payments: 2, paymentsSum: 16500 });
    expect(rows[3]).toMatchObject({ leads: 0, newStudents: 0, subscriptionSales: 0, subscriptionSalesSum: 0, payments: 0, paymentsSum: 0, paymentsByCategory: {} });
  });
});

describe('дата заведения ученика (B1): раньше из карточки и перевода заявки', () => {
  const lead = parseLeadDetail(leadDetailFixture.lead)!; // переведена 19.10 16:40 Алматы
  const base = { payments: [], sales: [], leads: [lead], studentPhones: new Map([[A1, '+77000000101']]) };
  const created = (card: Date | null) =>
    buildPhoneFacts({ ...base, cardCreatedAt: new Map(card ? [[A1, card]] : []) }).get('+77000000101')![0].createdAt;

  it('ученика завели давно, заявку конвертировали позже: берётся дата карточки', () => {
    expect(created(new Date('2026-10-10T05:00:00Z'))).toEqual(new Date('2026-10-10T05:00:00Z'));
  });
  it('карточка новее перевода заявки: берётся перевод', () => {
    expect(created(new Date('2026-10-19T12:00:00Z'))).toEqual(lead.convertedAt);
  });
  it('карточку не читали: даты нет (ученик не подходит), перевод заявки один её не заменяет', () => {
    expect(created(null)).toBeNull();
  });
  it('ученик создан до первого сообщения, заявка конвертирована после: returning_client, ни квала, ни продажи', () => {
    const fact = buildPhoneFacts({
      ...base,
      sales: [{ id: 's1', studentId: A1, purchasedAt: new Date('2026-10-20T10:00:00Z'), amount: 15000, type: 'QUANTITY' }],
      cardCreatedAt: new Map([[A1, new Date('2026-10-10T05:00:00Z')]]),
    }).get('+77000000101')!;
    const conv: ParaplanConvState = { firstMessageAt: new Date('2026-10-18T03:00:00Z'), qualifiedAt: null, saleCompleted: false };
    const v = decideParaplanApply(conv, { students: fact, windowStart: new Date('2026-09-18T00:00:00+05:00'), history: { complete: true, students: [] } });
    expect(v).toMatchObject({ qualify: false, sell: false, reason: 'returning_client', sale: null });
  });
});

describe('часовой пояс компании (I5)', () => {
  const MSK = 'Europe/Moscow'; // UTC+3

  it('нормализация: неизвестный и пустой пояс -> Asia/Almaty', () => {
    expect(normalizeTimeZone('Europe/Moscow')).toBe('Europe/Moscow');
    expect(normalizeTimeZone('Mars/Olympus')).toBe(DEFAULT_TIME_ZONE);
    expect(normalizeTimeZone(undefined)).toBe(DEFAULT_TIME_ZONE);
    expect(normalizeTimeZone(5)).toBe(DEFAULT_TIME_ZONE);
  });

  it('время с часами читается в поясе компании', () => {
    const v = { year: 2026, month: 10, day: 19, hour: 10, minute: 15 };
    expect(parseParaplanDate(v)!.toISOString()).toBe('2026-10-19T05:15:00.000Z');          // Алматы по умолчанию
    expect(parseParaplanDate(v, MSK)!.toISOString()).toBe('2026-10-19T07:15:00.000Z');
    expect(parseParaplanDate({ year: 2026, month: 10, day: 19, hour: 14, minute: 30, second: 0 }, MSK)!.toISOString()).toBe('2026-10-19T11:30:00.000Z');
  });

  it('дата без времени = конец этого дня по поясу ДАШБОРДА, пояс компании её не двигает (N3)', () => {
    const d = parseParaplanDate({ year: 2026, month: 10, day: 20 }, MSK)!;
    expect(d.toISOString()).toBe('2026-10-20T18:59:59.999Z'); // 23:59:59.999 в Алматы, не 20:59Z московского конца дня
    expect(dayInZone(d, DASHBOARD_TIME_ZONE)).toBe('2026-10-20');
    expect(parseParaplanDate({ year: 2026, month: 10, day: 20 }, 'Asia/Almaty')!.toISOString()).toBe('2026-10-20T18:59:59.999Z');
  });

  it('несуществующая календарная дата -> null', () => {
    expect(zonedTime(2026, 2, 30, 0, 0, 0, 0, MSK)).toBeNull();
    expect(parseParaplanDate({ year: 2026, month: 13, day: 1 }, MSK)).toBeNull();
  });

  it('начало дня в поясе компании', () => {
    expect(startOfDay('2026-09-18', DEFAULT_TIME_ZONE).toISOString()).toBe('2026-09-17T19:00:00.000Z');
    expect(startOfDay('2026-09-18', MSK).toISOString()).toBe('2026-09-17T21:00:00.000Z');
  });

  it('дни итогов всегда по Алматы (N3): оплата за 20-е остаётся 20-м, время дня переводится из пояса компании', () => {
    const payments = parsePayments(
      [{ ...incomeFixture.itemList[0], paymentDate: { year: 2026, month: 10, day: 20 } }], cats, MSK,
    );
    // Заявка в 23:30 по Москве (пояс компании) это 01:30 следующего дня по Алматы
    const lead = parseLead({ ...leadsFixture.itemList[0], creationDate: { year: 2026, month: 10, day: 20, hour: 23, minute: 30 } }, MSK)!;
    expect(lead.createdAt.toISOString()).toBe('2026-10-20T20:30:00.000Z');
    const rows = dailyTotals(['2026-10-20', '2026-10-21'], { leads: [lead.createdAt], converted: [], sales: [], payments });
    expect(rows.map((r) => r.payments)).toEqual([1, 0]);
    expect(rows.map((r) => r.leads)).toEqual([0, 1]);
  });
});
