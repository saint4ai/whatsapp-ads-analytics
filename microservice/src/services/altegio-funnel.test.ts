// «Заявки CRM» Altegio: контракт дашборда + сквозная проверка через настоящий шим дашборда.
// РЕГРЕССИЯ (ревью 16.10.2026): ответ без revenue/source/итогов давал на экране 0 квалов,
// 0 продаж, ROMI −100% и 850 «заявок без метки» — все записи салона, а не реклама.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

vi.mock('../lib/prisma.ts', () => ({ prisma: { conversation: { findMany: vi.fn() }, tenant: { findUnique: vi.fn() }, altegioRecord: { findMany: vi.fn() }, altegioClientFirstSeen: { findMany: vi.fn() }, amoPipelineConfig: { findUnique: vi.fn() }, $queryRaw: vi.fn() } }));
// Остальной altegio-client остаётся настоящим (его импортирует адаптер), подменяем только вызовы в сеть.
vi.mock('./altegio-client.ts', async (orig) => ({ ...(await orig<typeof import('./altegio-client.ts')>()), getCompany: vi.fn(), listAppointments: vi.fn() }));

import { countAltegioLeads, altegioBranches, salonStatus } from './altegio-funnel.ts';
import { prisma } from '../lib/prisma.ts';
import { getCompany, listAppointments } from './altegio-client.ts';

const AD1 = '120250000000000001';
const AD2 = '120250000000000002';
const NOVA = '700001';   // ЖК Nova
const CENTRAL = '700002';
const rec = (attendance: number, over: Partial<{ deleted: boolean; won: boolean; price: number; locationId: string }> = {}) =>
  ({ attendance, deleted: false, won: attendance === 1, price: attendance === 1 ? 20000 : null, locationId: NOVA, ...over });
// Заявки периода (когорта) и все их записи после первого сообщения — так отдаёт prisma.
// firstMessageAt — день когорты для byAdDay/bySourceDay: числа заявок/квалов он не меняет.
const CONVS = [
  { sourceAdId: AD1, firstMessageAt: new Date('2026-10-01T23:30:00Z'), altegioRecords: [rec(1, { price: 25000 }), rec(1, { price: 15000, locationId: CENTRAL })] }, // пришла в оба филиала; 23:30 UTC = 04:30 Алматы 02.10
  { sourceAdId: AD1, firstMessageAt: new Date('2026-10-03T06:00:00Z'), altegioRecords: [] },   // ещё думает
  { sourceAdId: AD1, firstMessageAt: new Date('2026-10-05T10:00:00+05:00'), altegioRecords: [rec(0)] }, // ждёт визита (Nova)
  { sourceAdId: AD2, firstMessageAt: new Date('2026-10-06T10:00:00+05:00'), altegioRecords: [rec(-1, { locationId: CENTRAL })] }, // не пришла (Central)
  { sourceAdId: AD2, firstMessageAt: new Date('2026-10-07T10:00:00+05:00'), altegioRecords: [rec(0, { deleted: true })] },         // отменила (Nova)
];

// Филиалы тенанта t1 и их карточки в Altegio (GET /company/{id}).
const COMPANIES: Record<string, { id: number; title: string; address: string }> = {
  [NOVA]: { id: 700001, title: "ЖК Nova", address: 'улица Абая, 194 блок 14' },
  [CENTRAL]: { id: 700002, title: 'Central', address: 'проспект Сатпаева, 20' },
};
const BRANCHES = [
  { id: NOVA, title: "ЖК Nova", address: 'улица Абая, 194 блок 14' },
  { id: CENTRAL, title: 'Central', address: 'проспект Сатпаева, 20' },
];
beforeEach(() => {
  vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ altegioLocationIds: [700001, 700002] } as any);
  // Конфиг этапов не сохранён: classifyAltegioRecord работает на дефолте (won = attendance 1)
  vi.mocked(prisma.amoPipelineConfig.findUnique).mockResolvedValue(null as any);
  // Сверка (fetchAltegioRecords) по умолчанию без записей: толькоcreds-free пустой ответ.
  vi.mocked(listAppointments).mockResolvedValue([] as any);
  vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([] as any);
  (prisma.$queryRaw as any).mockReset();
  (prisma.$queryRaw as any).mockResolvedValue([] as any);
  vi.mocked(getCompany).mockReset();
  vi.mocked(getCompany).mockImplementation(async (id) => COMPANIES[String(id)] as any);
});

describe('salonStatus — чем кончилась заявка', () => {
  it('приоритет: пришёл > ждёт визита > не пришёл > отменил; без записей — null', () => {
    expect(salonStatus([])).toBeNull();
    expect(salonStatus([rec(-1), rec(1)])).toBe('came');           // не пришёл, потом пришёл
    expect(salonStatus([rec(-1), rec(0)])).toBe('awaiting');       // не пришёл, перезаписался
    expect(salonStatus([rec(-1), rec(0, { deleted: true })])).toBe('no_show');
    expect(salonStatus([rec(0, { deleted: true })])).toBe('cancelled');
    // визит отмечен, но доп. критерии (оплата) продажу сняли — не «пришёл», а «ждёт»
    expect(salonStatus([rec(1, { won: false })])).toBe('awaiting');
  });
});

describe('countAltegioLeads — воронка салона по заявкам периода', () => {
  it('контракт дашборда + vocab, воронка сходится', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce(CONVS as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r).toMatchObject({ vocab: 'salon', total: 5, qualified: 4, won: 1, visits: 2, revenue: 40000, bookedSum: 40000,
      awaiting: 1, noShow: 1, cancelled: 1, inWork: 1, notReachedQual: 0, stages: [], lostReasons: [] });
    // записались = пришли + ждут + не пришли + отменили; заявки = записались + не записались
    expect(r.qualified).toBe(r.won + r.awaiting + r.noShow + r.cancelled);
    expect(r.total).toBe(r.qualified + r.inWork);
    expect(r.byAd[AD1]).toEqual({ leads: 3, qualified: 2, notQual: 0, inWork: 1, won: 1, revenue: 40000, visits: 2,
      awaiting: 1, noShow: 0, cancelled: 0, bookedSum: 40000, source: 'whatsapp',
      byBranch: {
        [NOVA]: { qualified: 2, won: 1, awaiting: 1, noShow: 0, cancelled: 0, visits: 1, revenue: 25000, bookedSum: 25000 },
        [CENTRAL]: { qualified: 1, won: 1, awaiting: 0, noShow: 0, cancelled: 0, visits: 1, revenue: 15000, bookedSum: 15000 },
      } });
    expect(r.byAd[AD2]).toMatchObject({ leads: 2, qualified: 2, won: 0, noShow: 1, cancelled: 1 });
    expect(r.bySource.whatsapp).toMatchObject({ leads: 5, qualified: 4, won: 1 });
    // когорта: только рекламные переписки, начатые в периоде
    const where = vi.mocked(prisma.conversation.findMany).mock.calls[0][0]!.where as any;
    expect(where).toMatchObject({ tenantId: 't1', sourceAdId: { not: null } });
    expect(where.firstMessageAt.gte).toEqual(new Date('2026-10-01T00:00:00.000+05:00'));
  });
});

// Сумма записей (Luma 28.10: результат рекламы — запись): на какую сумму записались клиенты с рекламы.
describe('countAltegioLeads: bookedSum — сумма записей когорты', () => {
  it('пришедший + ждущий + не пришедший в сумме, удалённая запись нет; byAd и byBranch сходятся с итогом', async () => {
    const convs = [
      { sourceAdId: AD1, firstMessageAt: new Date('2026-10-02T10:00:00+05:00'), altegioRecords: [
        rec(1, { price: 10000 }),                        // пришла — визит и выручка
        rec(0, { price: 5000 }),                         // ждёт визита — сумма считается
        rec(-1, { price: 3000, locationId: CENTRAL }),  // не пришла — сумма всё равно считается
        rec(0, { deleted: true, price: 7000 }),          // запись удалена — в сумму не идёт
      ] },
    ];
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce(convs as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r).toMatchObject({ bookedSum: 18000, revenue: 10000, visits: 1 });
    expect(r.byAd[AD1].bookedSum).toBe(18000);
    // Σ по объявлениям и Σ по филиалам сходятся с итогом
    expect(Object.values(r.byAd).reduce((s, a) => s + a.bookedSum, 0)).toBe(r.bookedSum);
    expect(Object.values(r.byBranch).reduce((s, b) => s + b.bookedSum, 0)).toBe(r.bookedSum);
  });
});

// Данные графика «по дням»: Σ по дням обязана в точности сходиться с итогами периода.
describe('countAltegioLeads: byAdDay/bySourceDay — разбивка по дням когорты', () => {
  const sumDays = (m: Record<string, { leads: number; qualified: number }>) =>
    Object.values(m).reduce((s, d) => ({ leads: s.leads + d.leads, qualified: s.qualified + d.qualified }), { leads: 0, qualified: 0 });

  it('Σ по дням == byAd и bySource; заявка в 23:30 UTC попадает в следующий день Алматы', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce(CONVS as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');

    // инвариант по каждому объявлению и полный охват: у byAd нет строки без дневного разреза
    for (const [ad, days] of Object.entries(r.byAdDay)) {
      expect(sumDays(days)).toEqual({ leads: r.byAd[ad].leads, qualified: r.byAd[ad].qualified });
    }
    expect(Object.keys(r.byAdDay).sort()).toEqual(Object.keys(r.byAd).sort());

    // 2026-10-01T23:30Z = 02.10 04:30 по Алматы → заявка и её «записались» в дне 02.10, не 01.10
    expect(r.byAdDay[AD1]).toEqual({
      '2026-10-02': { leads: 1, qualified: 1 },
      '2026-10-03': { leads: 1, qualified: 0 },
      '2026-10-05': { leads: 1, qualified: 1 },
    });

    // тот же разрез по источнику (у салона все заявки — whatsapp) и по периоду в целом
    expect(sumDays(r.bySourceDay.whatsapp)).toEqual({ leads: r.bySource.whatsapp.leads, qualified: r.bySource.whatsapp.qualified });
    const all = Object.values(r.bySourceDay).reduce((s, m) => { const d = sumDays(m); return { leads: s.leads + d.leads, qualified: s.qualified + d.qualified }; }, { leads: 0, qualified: 0 });
    expect(all).toEqual({ leads: r.total, qualified: r.qualified });
  });
});

describe('countAltegioLeads: сверка с Altegio (recordsSummary)', () => {
  it('записи периода раскладываются: реклама новые / реклама повторные / органика / без чата', async () => {
    // Период 01–15.10. Записи, СОЗДАННЫЕ в периоде (fetchAltegioRecords); все — в филиале 700001:
    vi.mocked(listAppointments).mockImplementation(async (loc: any) => String(loc) === '700001' ? [
      { id: 1, company_id: 700001, create_date: '2026-10-10T12:00:00+05:00' },
      { id: 2, company_id: 700001, create_date: '2026-10-11T12:00:00+05:00' },
      { id: 3, company_id: 700001, create_date: '2026-10-12T12:00:00+05:00' },
      { id: 4, company_id: 700001, create_date: '2026-10-13T12:00:00+05:00' }, // без линка — без чата
    ] as any : [] as any);
    // Линки записей к перепискам: 1→рекламная в периоде, 2→рекламная СТАРАЯ (июль), 3→органика.
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([
      { recordId: '1', conversationId: 'c1' }, { recordId: '2', conversationId: 'c2' }, { recordId: '3', conversationId: 'c3' },
    ] as any);
    // Первый findMany — когорта заявок (пустая), второй — переписки сверки по id.
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any) // когорта
      .mockResolvedValueOnce([
        { id: 'c1', sourceAdId: AD1, firstMessageAt: new Date('2026-10-09T10:00:00+05:00') },
        { id: 'c2', sourceAdId: AD2, firstMessageAt: new Date('2026-07-01T10:00:00+05:00') },
        { id: 'c3', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') },
      ] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.recordsSummary).toEqual({ total: 4, adNew: 1, adRepeat: 1, organic: 1, unmatched: 1 });
  });

  it('без записей за период — нулевая сверка, контракт стабилен', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.recordsSummary).toEqual({ total: 0, adNew: 0, adRepeat: 0, organic: 0, unmatched: 0 });
    expect(r.recordsSummaryByBranch).toEqual({});
  });

  it('recordsSummaryByBranch: классификация по company_id записи, Σ по филиалам = recordsSummary', async () => {
    // Записи периода в обоих филиалах: 700001 — реклама в периоде + без чата; 700002 — органика + реклама СТАРАЯ.
    vi.mocked(listAppointments).mockImplementation(async (loc: any) => String(loc) === '700001' ? [
      { id: 1, company_id: 700001, create_date: '2026-10-10T12:00:00+05:00' },
      { id: 2, company_id: 700001, create_date: '2026-10-11T12:00:00+05:00' },
    ] : [
      { id: 3, company_id: 700002, create_date: '2026-10-12T12:00:00+05:00' },
      { id: 4, company_id: 700002, create_date: '2026-10-13T12:00:00+05:00' },
    ] as any);
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([
      { recordId: '1', conversationId: 'c1' }, { recordId: '3', conversationId: 'c3' }, { recordId: '4', conversationId: 'c4' },
    ] as any);
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any) // когорта
      .mockResolvedValueOnce([
        { id: 'c1', sourceAdId: AD1, firstMessageAt: new Date('2026-10-09T10:00:00+05:00') },
        { id: 'c3', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') },
        { id: 'c4', sourceAdId: AD2, firstMessageAt: new Date('2026-07-01T10:00:00+05:00') },
      ] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.recordsSummary).toEqual({ total: 4, adNew: 1, adRepeat: 1, organic: 1, unmatched: 1 });
    expect(r.recordsSummaryByBranch).toEqual({
      [NOVA]: { total: 2, adNew: 1, adRepeat: 0, organic: 0, unmatched: 1 },
      [CENTRAL]: { total: 2, adNew: 0, adRepeat: 1, organic: 1, unmatched: 0 },
    });
    // инвариант: сумма по филиалам совпадает с общей сверкой по каждому полю
    for (const k of ['total', 'adNew', 'adRepeat', 'organic', 'unmatched'] as const) {
      expect(Object.values(r.recordsSummaryByBranch).reduce((s, b) => s + b[k], 0)).toBe(r.recordsSummary[k]);
    }
  });
});

describe('countAltegioLeads: весь салон (salonSummary) — визиты и выручка ПО ДАТЕ ВИЗИТА', () => {
  const vis = (id: number, company_id: string, opts: { price?: number; attendance?: number; deleted?: boolean } = {}) => {
    const { price = 20000, ...rest } = opts;
    return { id, company_id, attendance: 1, services: [{ first_cost: price }], ...rest };
  };
  // Записи по дате визита (start_date/end_date), в двух филиалах: реклама новая, реклама старая,
  // органика; удалённая и «не пришёл» визитом не считаются.
  const VISITS: Record<string, any[]> = {
    [NOVA]: [
      vis(101, NOVA, { price: 30000 }),                                   // реклама, первое сообщение в периоде
      vis(102, NOVA, { price: 10000 }),                                   // реклама, чат старше периода
      vis(105, NOVA, { attendance: 0, price: 50000 }),                    // записался, не пришёл — не визит
    ],
    [CENTRAL]: [
      vis(103, CENTRAL, { price: 25000 }),                               // органика (WhatsApp без рекламы)
      vis(104, CENTRAL, { price: 90000, deleted: true }),                // удалённая — не визит
    ],
  };
  beforeEach(() => {
    // первый вызов listAppointments — сверка по созданию (пусто), второй — визиты по дате визита
    vi.mocked(listAppointments).mockClear();
    vi.mocked(listAppointments).mockImplementation(async (loc: any, q: any = {}) =>
      (q.start_date != null ? (VISITS[String(loc)] || []) : []) as any);
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([
      { recordId: '101', conversationId: 'ca1' }, { recordId: '102', conversationId: 'ca2' }, { recordId: '103', conversationId: 'ca3' },
    ] as any);
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any) // когорта заявок
      .mockResolvedValueOnce([
        { id: 'ca1', sourceAdId: AD1, firstMessageAt: new Date('2026-10-09T10:00:00+05:00') },
        { id: 'ca2', sourceAdId: AD2, firstMessageAt: new Date('2026-07-01T10:00:00+05:00') },
        { id: 'ca3', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') },
      ] as any);
  });

  it('визиты и выручка раскладываются по четырём источникам; удалённые и «не пришёл» не считаются', async () => {
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.salonSummary).toEqual({
      visits: { total: 3, adNew: 1, adRepeat: 1, organic: 1, unmatched: 0 },
      revenue: { total: 65000, adNew: 30000, adRepeat: 10000, organic: 25000, unmatched: 0 },
    });
    // инвариант: total = сумма четырёх источников
    expect(r.salonSummary.visits.total).toBe(r.salonSummary.visits.adNew + r.salonSummary.visits.adRepeat + r.salonSummary.visits.organic + r.salonSummary.visits.unmatched);
    expect(r.salonSummary.revenue.total).toBe(r.salonSummary.revenue.adNew + r.salonSummary.revenue.adRepeat + r.salonSummary.revenue.organic + r.salonSummary.revenue.unmatched);
  });

  it('Σ по филиалам = общий итог по каждому полю', async () => {
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.salonSummaryByBranch[NOVA]).toEqual({
      visits: { total: 2, adNew: 1, adRepeat: 1, organic: 0, unmatched: 0 },
      revenue: { total: 40000, adNew: 30000, adRepeat: 10000, organic: 0, unmatched: 0 },
    });
    expect(r.salonSummaryByBranch[CENTRAL]).toEqual({
      visits: { total: 1, adNew: 0, adRepeat: 0, organic: 1, unmatched: 0 },
      revenue: { total: 25000, adNew: 0, adRepeat: 0, organic: 25000, unmatched: 0 },
    });
    for (const grp of ['visits', 'revenue'] as const) {
      for (const k of ['total', 'adNew', 'adRepeat', 'organic', 'unmatched'] as const) {
        expect(Object.values(r.salonSummaryByBranch).reduce((s, b) => s + b[grp][k], 0)).toBe(r.salonSummary[grp][k]);
      }
    }
  });

  it('визиты запрашиваются по дате визита (start_date/end_date), не по созданию', async () => {
    await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    const visitCalls = vi.mocked(listAppointments).mock.calls.filter(([, q]) => (q as any)?.start_date != null);
    expect(visitCalls).toHaveLength(2); // по запросу на филиал
    for (const [loc, q] of visitCalls) {
      expect((q as any)).toMatchObject({ start_date: '2026-10-01', end_date: '2026-10-15', with_deleted: 1 });
      expect([NOVA, CENTRAL]).toContain(String(loc));
    }
  });
});

describe('countAltegioLeads: разрез по филиалам', () => {
  const sum = (r: any, k: string) => Object.values<any>(r.byBranch).reduce((s, b) => s + b[k], 0);

  it('byBranch: итоги по филиалу, инвариант, byAd[..].byBranch, branches', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce(CONVS as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.byBranch).toEqual({
      [NOVA]: { qualified: 3, won: 1, awaiting: 1, noShow: 0, cancelled: 1, visits: 1, revenue: 25000, bookedSum: 25000 },
      [CENTRAL]: { qualified: 2, won: 1, awaiting: 0, noShow: 1, cancelled: 0, visits: 1, revenue: 15000, bookedSum: 15000 },
    });
    // инвариант на каждый филиал: записались = пришли + ждут + не пришли + отменили
    for (const b of Object.values(r.byBranch)) expect(b.qualified).toBe(b.won + b.awaiting + b.noShow + b.cancelled);
    for (const ad of Object.values(r.byAd)) {
      for (const b of Object.values(ad.byBranch)) expect(b.qualified).toBe(b.won + b.awaiting + b.noShow + b.cancelled);
    }
    // визиты и выручка принадлежат ровно одному филиалу: по филиалам складываются в общие цифры
    expect(sum(r, 'visits')).toBe(r.visits);
    expect(sum(r, 'revenue')).toBe(r.revenue);
    // а «записались» нет: пришедшая в оба филиала посчитана в каждом (5 против 4 заявок с записью)
    expect(sum(r, 'qualified')).toBe(5);
    expect(r.qualified).toBe(4);
    expect(r.byAd[AD2].byBranch).toEqual({
      [CENTRAL]: { qualified: 1, won: 0, awaiting: 0, noShow: 1, cancelled: 0, visits: 0, revenue: 0, bookedSum: 0 },
      [NOVA]: { qualified: 1, won: 0, awaiting: 0, noShow: 0, cancelled: 1, visits: 0, revenue: 0, bookedSum: 0 },
    });
    expect(r.branches).toEqual(BRANCHES);
  });

  it('разрез не меняет общие цифры; при одном филиале byBranch повторяет общий итог', async () => {
    const strip = (r: any) => { const { byBranch, branches, byAd, ...rest } = r; return { ...rest, byAd: Object.fromEntries(Object.entries<any>(byAd).map(([k, v]) => { const { byBranch: _b, ...a } = v; return [k, a]; })) }; };
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce(CONVS as any);
    const split = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    // та же выборка, но все записи в одном филиале
    const oneBranch = CONVS.map((c) => ({ ...c, altegioRecords: c.altegioRecords.map((x) => ({ ...x, locationId: NOVA })) }));
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce(oneBranch as any);
    const single = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(strip(split)).toEqual(strip(single));
    expect(single.byBranch).toEqual({ [NOVA]: { qualified: single.qualified, won: single.won, awaiting: single.awaiting,
      noShow: single.noShow, cancelled: single.cancelled, visits: single.visits, revenue: single.revenue, bookedSum: single.bookedSum } });
  });
});

describe('altegioBranches: названия филиалов из Altegio', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('название и адрес из GET /company/{id}, порядок как в altegioLocationIds', async () => {
    expect(await altegioBranches('tb-names')).toEqual(BRANCHES);
    expect(getCompany).toHaveBeenCalledWith('700001');
    expect(getCompany).toHaveBeenCalledWith('700002');
  });

  it('кеш: повторный вызов не ходит в Altegio; через 24 ч обновляет', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-19T10:00:00Z'));
    await altegioBranches('tb-ttl'); await altegioBranches('tb-ttl');
    expect(getCompany).toHaveBeenCalledTimes(2); // два филиала, один обход
    vi.setSystemTime(new Date('2026-10-20T09:00:00Z'));
    await altegioBranches('tb-ttl');
    expect(getCompany).toHaveBeenCalledTimes(2); // 23 ч: ещё из кеша
    vi.setSystemTime(new Date('2026-10-20T10:01:00Z'));
    await altegioBranches('tb-ttl');
    expect(getCompany).toHaveBeenCalledTimes(4); // 24 ч прошло
  });

  it('ошибка Altegio по одному филиалу: title = id, второй филиал цел, не падает; сбой кешируется ненадолго', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-19T10:00:00Z'));
    vi.mocked(getCompany).mockImplementation(async (id) => {
      if (String(id) === CENTRAL) throw new Error('HTTP 403');
      return COMPANIES[String(id)] as any;
    });
    expect(await altegioBranches('tb-err')).toEqual([BRANCHES[0], { id: CENTRAL, title: CENTRAL, address: '' }]);
    await altegioBranches('tb-err');
    expect(getCompany).toHaveBeenCalledTimes(2); // 5 минут: из кеша
    vi.setSystemTime(new Date('2026-10-19T10:06:00Z'));
    vi.mocked(getCompany).mockImplementation(async (id) => COMPANIES[String(id)] as any);
    expect(await altegioBranches('tb-err')).toEqual(BRANCHES); // Altegio ожил: через 5 минут названия на месте
  });

  it('нет филиалов у тенанта: пустой список', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValueOnce({ altegioLocationIds: [] } as any);
    expect(await altegioBranches('tb-empty')).toEqual([]);
    expect(getCompany).not.toHaveBeenCalled();
  });
});

// Taplink в шапке профиля (решение владельца 28.10): первое входящее сообщение переписки начинается
// с готового текста кнопки Taplink → человек пришёл из Taplink. Подстрока organic: organic, total
// и остальные корзины не меняются. Префиксов нет — полей taplink в ответе нет вообще.
describe('countAltegioLeads: taplink — подстрока organic по кнопке WhatsApp на Taplink', () => {
  const PREFIX = 'Здравствуйте! Хочу записаться на процедуры в Сатпаева 20';
  const TAP_TENANT = { altegioLocationIds: [700001, 700002], altegioExtra: { taplinkPrefixes: [PREFIX, 'Здравствуйте! Пишу по поводу '] } };

  it('органика с готовым текстом → taplink; рекламная с тем же текстом → нет; регистр и пробелы не важны', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue(TAP_TENANT as any);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);   // wa-воронке переписок не даём
    // Записи периода (700001): 1 — органика с текстом Taplink, 2 — органика с другим текстом,
    // 3 — реклама (первое сообщение тоже с текстом Taplink — корзина не organic, не считаем).
    vi.mocked(listAppointments).mockImplementation(async (loc: any) => String(loc) === '700001' ? [
      { id: 1, company_id: 700001, create_date: '2026-10-10T12:00:00+05:00' },
      { id: 2, company_id: 700001, create_date: '2026-10-11T12:00:00+05:00' },
      { id: 3, company_id: 700001, create_date: '2026-10-12T12:00:00+05:00' },
    ] as any : [] as any);
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([
      { recordId: '1', conversationId: 'c3' }, { recordId: '2', conversationId: 'c5' }, { recordId: '3', conversationId: 'c1' },
    ] as any);
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any) // когорта
      .mockResolvedValueOnce([
        { id: 'c1', sourceAdId: AD1, firstMessageAt: new Date('2026-10-09T10:00:00+05:00') },
        { id: 'c3', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') },
        { id: 'c5', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') },
      ] as any);
    // Первые входящие сообщения переписок: c3 — тот же текст в другом регистре и с пробелами,
    // c5 — мимо, c1 — рекламная (в запрос попадает, но taplink не становится).
    (prisma.$queryRaw as any).mockResolvedValue([
      { conversationId: 'c1', text: PREFIX },
      { conversationId: 'c3', text: '  ЗДРАВСТВУЙТЕ! Хочу записаться на процедуры в Сатпаева 20' },
      { conversationId: 'c5', text: 'Привет, сколько стоит маникюр?' },
    ] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.recordsSummary).toEqual({ total: 3, adNew: 1, adRepeat: 0, organic: 2, unmatched: 0, taplink: 1, taplinkOnline: 0 });
    expect(r.recordsSummaryByBranch[NOVA]).toEqual({ total: 3, adNew: 1, adRepeat: 0, organic: 2, unmatched: 0, taplink: 1, taplinkOnline: 0 });
    // инвариант: taplink ≤ organic
    expect(r.recordsSummary.taplink!).toBeLessThanOrEqual(r.recordsSummary.organic);
    // Мок отдаёт conversationId, а Postgres — имя колонки как в SELECT: без алиаса на проде
    // Taplink был 0 (28.10). Каждый SQL первого сообщения обязан алиасить колонку.
    for (const [parts] of (prisma.$queryRaw as any).mock.calls) {
      expect(parts.join('?')).toContain('AS "conversationId"');
    }
  });

  it('визиты и выручка весь-салона: taplink внутри organic, Σ по филиалам = общий', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue(TAP_TENANT as any);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);   // wa-воронке переписок не даём
    const vis = (id: number, company_id: string, price: number) => ({ id, company_id, attendance: 1, services: [{ first_cost: price }] });
    vi.mocked(listAppointments).mockImplementation(async (loc: any, q: any = {}) => {
      if (q.start_date == null) return [] as any;   // сверка по созданию — пусто
      if (String(loc) === NOVA) return [vis(101, NOVA, 30000)] as any;
      return String(loc) === CENTRAL ? [vis(103, CENTRAL, 25000)] : [] as any;
    });
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([
      { recordId: '101', conversationId: 'ca1' }, { recordId: '103', conversationId: 'ca3' },
    ] as any);
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any) // когорта
      .mockResolvedValueOnce([
        { id: 'ca1', sourceAdId: AD1, firstMessageAt: new Date('2026-10-09T10:00:00+05:00') },
        { id: 'ca3', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') },
      ] as any);
    (prisma.$queryRaw as any).mockResolvedValue([
      { conversationId: 'ca1', text: PREFIX },
      { conversationId: 'ca3', text: PREFIX },
    ] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    // ca1 — рекламная (весь текст совпадает, но taplink только внутри organic); ca3 — Taplink
    expect(r.salonSummary.visits).toEqual({ total: 2, adNew: 1, adRepeat: 0, organic: 1, unmatched: 0, taplink: 1, taplinkOnline: 0 });
    expect(r.salonSummary.revenue).toEqual({ total: 55000, adNew: 30000, adRepeat: 0, organic: 25000, unmatched: 0, taplink: 25000, taplinkOnline: 0 });
    expect(r.salonSummaryByBranch[CENTRAL].visits.taplink).toBe(1);
    expect(r.salonSummaryByBranch[NOVA].visits.taplink).toBe(0);
    for (const grp of ['visits', 'revenue'] as const) {
      expect(Object.values(r.salonSummaryByBranch).reduce((s, b) => s + b[grp].taplink!, 0)).toBe(r.salonSummary[grp].taplink!);
    }
  });

  it('новые клиенты: человек из Taplink — по бакету его первой записи периода', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue(TAP_TENANT as any);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);   // wa-воронке переписок не даём
    const person = (id: number, phone: string, conv: string) =>
      ({ id, company_id: NOVA, create_date: '2026-10-10T12:00:00+05:00', client: { phone } , _conv: conv });
    vi.mocked(listAppointments).mockImplementation(async (loc: any) => String(loc) === '700001' ? [
      person(11, '77010000001', 'c3'),   // первая запись из Taplink
      person(12, '77010000002', 'c5'),   // органика мимо префикса
    ] as any : [] as any);
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([
      { recordId: '11', conversationId: 'c3' }, { recordId: '12', conversationId: 'c5' },
    ] as any);
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any) // когорта
      .mockResolvedValueOnce([
        { id: 'c3', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') },
        { id: 'c5', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') },
      ] as any);
    (prisma.$queryRaw as any).mockResolvedValue([
      { conversationId: 'c3', text: PREFIX },
      { conversationId: 'c5', text: 'Алло?' },
    ] as any);
    vi.mocked(prisma.altegioClientFirstSeen.findMany).mockResolvedValue([] as any); // первое появление — по самой записи
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.newClientsSummary).toEqual({ people: 2, records: 2, byBucket: { adNew: 0, adRepeat: 0, organic: 2, unmatched: 0, taplink: 1, taplinkOnline: 0 } });
    expect(r.newClientsSummaryByBranch[NOVA].byBucket.taplink).toBe(1);
  });

  it('без taplinkPrefixes — полей taplink нет и первый запрос сообщений не делается', async () => {
    vi.mocked(listAppointments).mockImplementation(async (loc: any) => String(loc) === '700001' ? [
      { id: 1, company_id: 700001, create_date: '2026-10-10T12:00:00+05:00' },
    ] as any : [] as any);
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([{ recordId: '1', conversationId: 'c3' }] as any);
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([{ id: 'c3', sourceAdId: null, firstMessageAt: new Date('2026-10-10T10:00:00+05:00') }] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.recordsSummary).toEqual({ total: 1, adNew: 0, adRepeat: 0, organic: 1, unmatched: 0 });
    expect('taplink' in r.recordsSummary).toBe(false);
    expect('taplink' in r.salonSummary.visits).toBe(false);
    expect('taplink' in r.salonSummary.revenue).toBe(false);
    expect('taplink' in r.newClientsSummary.byBucket).toBe(false);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

// Онлайн-запись Altegio с Taplink (решение владельца 28.10, второй путь): запись с online:true и
// from_url на taplink. без переписки (unmatched). taplinkOnline — подмножество unmatched в сверке,
// taplinkFunnel — когортная воронка двух кнопок Taplink (wa — переписки, online — люди онлайн-записи).
describe('countAltegioLeads: taplinkOnline и taplinkFunnel', () => {
  const PREFIX = 'Здравствуйте! Хочу записаться на процедуры в Сатпаева 20';
  const TAP_TENANT = { altegioLocationIds: [700001, 700002], altegioExtra: { taplinkPrefixes: [PREFIX] } };
  const onlineRec = (id: number, over: Record<string, unknown> = {}) => ({
    id, company_id: NOVA, create_date: '2026-10-10T12:00:00+05:00',
    online: true, from_url: 'luma.taplink.ws/',
    attendance: 1, services: [{ first_cost: 10000 }], client: { phone: '77010000001' }, ...over,
  });

  it('taplinkOnline в сверке: unmatched-онлайн с taplink. считается, 2gis и линк в рекламу — нет', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue(TAP_TENANT as any);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);   // когорта и wa-воронка пусты
    vi.mocked(prisma.altegioClientFirstSeen.findMany).mockResolvedValue([] as any);   // первое появление — по самой записи
    vi.mocked(listAppointments).mockImplementation(async (loc: any, q: any = {}) => {
      if (q.start_date != null) return String(loc) === NOVA ? [onlineRec(201, { services: [{ first_cost: 20000 }] })] as any : [] as any;   // визит по дате визита
      return String(loc) === NOVA ? [
        onlineRec(1),                                   // Taplink-онлайн без переписки → taplinkOnline
        onlineRec(2, { from_url: 'link.2gis.ru/', client: { phone: '77010000002' } }),    // онлайн, но не Taplink
        onlineRec(3, { attendance: 0, client: { phone: '77010000003' } }),                // Taplink-онлайн, но связана с рекламной перепиской
      ] as any : [] as any;
    });
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([{ recordId: '3', conversationId: 'c1' }] as any);
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([{ id: 'c1', sourceAdId: AD1, firstMessageAt: new Date('2026-10-09T10:00:00+05:00') }] as any);
    (prisma.$queryRaw as any).mockResolvedValue([] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.recordsSummary).toEqual({ total: 3, adNew: 1, adRepeat: 0, organic: 0, unmatched: 2, taplink: 0, taplinkOnline: 1 });
    expect(r.recordsSummaryByBranch[NOVA]).toEqual({ total: 3, adNew: 1, adRepeat: 0, organic: 0, unmatched: 2, taplink: 0, taplinkOnline: 1 });
    // визит по дате визита: unmatched-онлайн Taplink → визит и выручка в taplinkOnline
    expect(r.salonSummary.visits).toMatchObject({ total: 1, unmatched: 1, taplinkOnline: 1 });
    expect(r.salonSummary.revenue).toMatchObject({ total: 20000, unmatched: 20000, taplinkOnline: 20000 });
    // новые клиенты: человек по первой записи (rec 1 — unmatched Taplink-онлайн)
    expect(r.newClientsSummary.byBucket).toMatchObject({ adNew: 1, unmatched: 2, taplinkOnline: 1 });
    // воронка: online — только rec 1 (rec 2 не Taplink, rec 3 в рекламе)
    expect(r.taplinkFunnel!.online).toMatchObject({ leads: 1, qualified: 1, won: 1, revenue: 10000, bookedSum: 10000 });
    expect(r.taplinkFunnel!.wa).toMatchObject({ leads: 0, qualified: 0 });
    expect(r.taplinkFunnel!.byBranch[NOVA].online).toMatchObject({ qualified: 1, won: 1, revenue: 10000 });
  });

  it('taplinkFunnel.wa: органическая переписка периода с шаблоном; SQL без IN-списка и с фильтром органики', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue(TAP_TENANT as any);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);   // дефолт
    vi.mocked(listAppointments).mockResolvedValue([] as any);
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any)   // когорта
      .mockResolvedValueOnce([            // переписки wa-воронки (по найденным id)
        { sourceAdId: null, firstMessageAt: new Date('2026-10-05T10:00:00+05:00'), altegioRecords: [
          { attendance: 1, deleted: false, won: true, price: 10000, locationId: NOVA },
          { attendance: 0, deleted: false, won: false, price: 5000, locationId: NOVA },
        ] },
      ] as any);
    (prisma.$queryRaw as any).mockResolvedValue([{ conversationId: 'c9', text: '  ' + PREFIX.toUpperCase() }] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    // одна заявка: пришёл (10 000) + ждёт (5 000) — вердикт «пришёл» по приоритету salonStatus
    expect(r.taplinkFunnel!.wa).toMatchObject({ leads: 1, qualified: 1, won: 1, revenue: 10000, bookedSum: 15000, awaiting: 0 });
    expect(r.taplinkFunnel!.byBranch[NOVA].wa).toMatchObject({ qualified: 1, won: 1, revenue: 10000, bookedSum: 15000 });
    // SQL: JOIN вместо IN-списка, только органика периода, первое входящее (from_me = false)
    const qrCalls = (prisma.$queryRaw as any).mock.calls;
    const sql = qrCalls[qrCalls.length - 1][0].join('?');
    expect(sql).toContain('JOIN conversations');
    expect(sql).toContain('c.source_ad_id IS NULL');
    expect(sql).toContain('c.first_message_at >=');
    expect(sql).toContain('from_me = false');
    expect(sql).toContain('DISTINCT ON');
    expect(sql).not.toContain('IN (');
  });

  it('онлайн-запись Taplink у человека с перепиской без шаблона считается; у переписки wa — один раз', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue(TAP_TENANT as any);
    vi.mocked(prisma.altegioClientFirstSeen.findMany).mockResolvedValue([] as any);
    vi.mocked(listAppointments).mockImplementation(async (loc: any, q: any = {}) => {
      if (q.start_date != null || String(loc) !== NOVA) return [] as any;
      return [
        onlineRec(21),                                              // писал без шаблона (c21), записался онлайн из Taplink
        onlineRec(22, { client: { phone: '77010000022' } }),        // переписка c22 с шаблоном — уже в wa
        onlineRec(23, { client: { phone: '77010000023' } }),        // рекламная переписка c23 — не Taplink
      ] as any;
    });
    vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([
      { recordId: '21', conversationId: 'c21' }, { recordId: '22', conversationId: 'c22' }, { recordId: '23', conversationId: 'c23' },
    ] as any);
    const fm = new Date('2026-10-05T10:00:00+05:00');
    vi.mocked(prisma.conversation.findMany)
      .mockResolvedValueOnce([] as any)                             // когорта рекламы
      .mockResolvedValueOnce([                                      // переписки записей сверки
        { id: 'c21', sourceAdId: null, firstMessageAt: fm },
        { id: 'c22', sourceAdId: null, firstMessageAt: fm },
        { id: 'c23', sourceAdId: AD1, firstMessageAt: fm },
      ] as any)
      .mockResolvedValueOnce([                                      // переписки wa-воронки (c22)
        { sourceAdId: null, firstMessageAt: fm, altegioRecords: [{ attendance: 1, deleted: false, won: true, price: 10000, locationId: NOVA }] },
      ] as any);
    (prisma.$queryRaw as any).mockResolvedValue([
      { conversationId: 'c21', text: 'Добрый день, есть окно на завтра?' },
      { conversationId: 'c22', text: PREFIX },
    ] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    // сверка: c21 (онлайн из Taplink) и c22 (шаблон) — оба organic из Taplink; реклама — нет
    expect(r.recordsSummary).toMatchObject({ total: 3, adNew: 1, organic: 2, unmatched: 0, taplink: 2, taplinkOnline: 0 });
    // воронка: c22 один раз в wa, c21 в online, c23 нигде
    expect(r.taplinkFunnel!.wa).toMatchObject({ leads: 1, qualified: 1, won: 1, revenue: 10000 });
    expect(r.taplinkFunnel!.online).toMatchObject({ leads: 1, qualified: 1, won: 1, revenue: 10000 });
  });

  it('taplinkFunnel.online: записи одного телефона — один человек; удалённая запись → отменена', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue(TAP_TENANT as any);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.altegioClientFirstSeen.findMany).mockResolvedValue([] as any);
    vi.mocked(listAppointments).mockImplementation(async (loc: any, q: any = {}) => {
      if (q.start_date != null || String(loc) !== NOVA) return [] as any;
      return [
        onlineRec(10),                                             // пришёл, 10 000 ₸
        onlineRec(11, { deleted: true }),                          // тот же телефон, запись удалена
        onlineRec(12, { client: { phone: '77020000003' }, deleted: true }),   // только удалённая → отменил
      ] as any;
    });
    (prisma.$queryRaw as any).mockResolvedValue([] as any);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    // человек 1: пришёл + удалённая → «пришёл»; человек 2: только удалённая → «отменил» (тоже записался)
    expect(r.taplinkFunnel!.online).toMatchObject({ leads: 2, qualified: 2, won: 1, cancelled: 1, revenue: 10000, bookedSum: 10000 });
    // Σ по филиалам = общий (все записи в одном филиале)
    const bb = Object.values(r.taplinkFunnel!.byBranch).reduce((s, b) => ({
      qualified: s.qualified + b.online.qualified, won: s.won + b.online.won,
      revenue: s.revenue + b.online.revenue, bookedSum: s.bookedSum + b.online.bookedSum,
    }), { qualified: 0, won: 0, revenue: 0, bookedSum: 0 });
    expect(bb).toEqual({ qualified: r.taplinkFunnel!.online.qualified, won: r.taplinkFunnel!.online.won,
      revenue: r.taplinkFunnel!.online.revenue, bookedSum: r.taplinkFunnel!.online.bookedSum });
  });

  it('без префиксов: полей taplinkOnline и taplinkFunnel нет, лишних запросов нет', async () => {
    vi.mocked(listAppointments).mockImplementation(async (loc: any, q: any = {}) => {
      if (q.start_date != null || String(loc) !== NOVA) return [] as any;
      return [onlineRec(1)] as any;
    });
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect('taplinkOnline' in r.recordsSummary).toBe(false);
    expect('taplinkOnline' in r.salonSummary.visits).toBe(false);
    expect('taplinkOnline' in r.newClientsSummary.byBucket).toBe(false);
    expect(r.taplinkFunnel).toBeUndefined();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

// ── Сквозная: ответ сервера → настоящий шим дашборда → строки и итоги на экране ──
const here = dirname(fileURLToPath(import.meta.url));
const CRM_ROWS = readFileSync(resolve(here, '../../../apps_script_dashboard/crm-rows.js'), 'utf8');
const SHIM = readFileSync(resolve(here, '../../scripts/dashboard-shim.js'), 'utf8');

function runDashboard(fixtures: Record<string, any>): Promise<any> {
  const fakeEl = () => ({ textContent: '', innerHTML: '', style: { cssText: '' }, appendChild() {}, focus() {} });
  const match = (url: string) => {
    if (url.includes('/api/tenant/me')) return { tenant: { name: 'Luma', analyticsSince: '2026-10-15' } };
    if (url.includes('open.er-api.com')) return { rates: { KZT: 500 }, time_last_update_utc: '2026-10-16' };
    for (const k of Object.keys(fixtures)) if (url.includes('/api/tenant/' + k)) return fixtures[k];
    return null;
  };
  const sandbox: any = {
    console, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, encodeURIComponent, isFinite,
    location: { pathname: '/d/luma', reload() {} },
    document: { getElementById: () => null, querySelector: () => null, createElement: fakeEl, body: fakeEl() },
    async fetch(url: string) {
      const body = match(url);
      return { status: body === null ? 404 : 200, async json() { return body; }, async text() { return JSON.stringify(body); } };
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(CRM_ROWS, ctx);
  vm.runInContext(SHIM, ctx);
  return new Promise((ok, fail) => sandbox.window.google.script.run.withSuccessHandler(ok).withFailureHandler(fail).getDashboardData('2026-10-01', '2026-10-15'));
}

describe('дашборд Altegio-тенанта', () => {
  it('режим салона: воронка и деньги доходят до строк и итогов, без фантомных строк', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce(CONVS as any);
    const crm = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    const res = await runDashboard({
      'fb/insights': { data: [{ ad_id: AD1, ad_name: 'WA 1', campaign_id: 'c1', campaign_name: 'К1', adset_id: 's1', adset_name: 'Г1', spend: 100, spend_kzt: 50000, impressions: 1000, clicks: 10, actions: [] }] },
      'funnel': { data: [{ ad_id: AD1, conversations: 3, qualified: 2, sales_count: 1, sales_kzt: 25000 }, { ad_id: AD2, conversations: 2 }] },
      'quiz-funnel': { data: {} },
      'tiktok/insights': { data: [] }, 'campaign-classes': { classes: {} }, 'tiktok-funnel': { data: {}, byAd: {} },
      'crm-leads': crm,
      'statuses': { campaigns: {}, adsets: {}, ads: {} }, 'accounts/health': { fb: [], tiktok: null },
    });
    expect(res.ok).toBe(true);
    expect(res.crm.vocab).toBe('salon');
    expect(res.analyticsSince).toBe('2026-10-15'); // «Аналитика с …» доходит до дашборда
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1).toMatchObject({ crm_leads: 3, qualified: 2, sales: 1, revenue: 40000, awaiting: 1, no_show: 0, visits: 2, cluster: 'whatsapp' });
    expect(Math.round(ad1.romi)).toBe(-20); // (40 000 − 50 000) / 50 000
    expect(res.rows.find((r: any) => r.ad_id === AD2)).toMatchObject({ crm_leads: 2, qualified: 2, no_show: 1, cancelled: 1 });
    expect(res.totals).toMatchObject({ qualified: 4, sales: 1, revenue: 40000 });
    // разрез по филиалам доходит до экрана: список филиалов и разрез в crm, разрез по филиалу в строке
    expect(res.crm.branches).toEqual(BRANCHES);
    expect(res.crm.byBranch).toEqual(crm.byBranch);
    expect(res.crm.recordsSummaryByBranch).toEqual(crm.recordsSummaryByBranch); // шим перекладывает и сверку по филиалам
    expect(ad1.by_branch).toEqual(crm.byAd[AD1].byBranch);
    expect(ad1.by_branch[CENTRAL]).toMatchObject({ qualified: 1, won: 1, visits: 1, revenue: 15000 });
    expect(res.rows.find((r: any) => r.ad_id === AD2).by_branch[NOVA]).toMatchObject({ qualified: 1, cancelled: 1 });
    expect(res.rows.some((r: any) => r.campaign_id === 'crm_noattr' || r.ad_name === 'QUIZ_NOIMP')).toBe(false);
  });
});
