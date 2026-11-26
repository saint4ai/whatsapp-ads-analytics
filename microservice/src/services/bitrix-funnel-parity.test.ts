// Bitrix: паритет с Altegio — «Сверка с CRM» (crmSummary), разрез по воронкам, причины провала, плитки
// и выручка в тенге. Фикстуры синтетические: сделки по условным id, без имён и телефонов клиентов.
// Адаптер, карта объявлений и курсы замоканы; вердикт по сделке — настоящий classifyDeal (AGENTS §4).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  const AD = '120250876734530130';      // объявление нашего кабинета
  const FOREIGN = '52544788255115';     // объявление чужого кабинета: в дашборд не попадает
  const st = (id: string, name: string, sort: number, kind: 'open' | 'won' | 'loss' = 'open') => ({ id, name, sort, kind });
  const PIPES = [
    { id: 'C3', name: 'Продажи', statuses: [
      st('C3:NEW', 'Новая', 10), st('C3:QUAL', 'Квал', 50), st('C3:WON', 'Оплачено', 100, 'won'),
      st('C3:LOSE', 'Не вышел на связь', 90, 'loss'), st('C3:LOSE2', 'Ошибочно', 91, 'loss') ] },
    { id: 'C5', name: 'Партнёры', statuses: [
      st('C5:NEW', 'Новая', 10), st('C5:QUAL', 'Квал', 50), st('C5:WON', 'Оплачено', 100, 'won'),
      st('C5:LOSE', 'Передумали', 90, 'loss') ] },
  ];
  const cfg = (pipelineId: string, tracked: string[] = []) => ({
    pipelineId, qualifiedStatusIds: [`${pipelineId}:QUAL`], wonStatusId: null, lossStatusId: null, saleStatusId: null, trackedStageIds: tracked,
  });
  const T = Math.floor(new Date('2026-07-09T10:00:00+05:00').getTime() / 1000);
  const deal = (id: string, pipelineId: string, statusId: string, o: Record<string, any> = {}) => ({
    id, pipelineId, statusId, phone: null, price: 0, createdAt: T, utm: {}, ...o,
  });
  const own = { utm_source: 'fb', utm_campaign: 'сайт', utm_term: AD };
  return {
    AD, PIPES, T, deal, own,
    cfgs: [cfg('C3', ['C3:WON']), cfg('C5')],
    deals: [] as any[],
    FOREIGN,
    fx: new Map([['2026-07-09', new Map([['USD', 470], ['KZT', 1]])]]),
  };
});

vi.mock('../lib/prisma.ts', () => ({ prisma: {
  tenant: { findUnique: vi.fn(async () => ({ bitrixLossReasonField: null })) },
  amoPipelineConfig: { findMany: vi.fn(async () => h.cfgs) },
  // переписка с рекламы: контакт c1 писал в WhatsApp с нашего объявления
  conversation: { findMany: vi.fn(async () => [{ bitrixContactId: 'c1', sourceAdId: h.AD }]) },
} }));
vi.mock('../connectors/bitrix-adapter.ts', () => ({
  createBitrixAdapter: vi.fn(async () => ({ fetchPipelines: async () => h.PIPES, fetchDeals: async () => h.deals })),
}));
vi.mock('./tenant-fb.ts', () => ({
  fetchAdNameMap: vi.fn(async () => ({ ids: new Set([h.AD]), triple: {}, pair: {}, single: {}, byId: {} })),
}));
vi.mock('../jobs/fx-rate.ts', () => ({ getFxRates: vi.fn(async () => h.fx) }));

import { countBitrixLeads, runBitrixSiteFunnel, runBitrixTiktokFunnel } from './bitrix-funnel.ts';
import { getFxRates } from '../jobs/fx-rate.ts';

const { deal, own, AD, FOREIGN } = h;
const FROM = '2026-07-08', TO = '2026-07-10';

// Что в фикстуре (дашборд = рекламные сделки своего кабинета; сверка = всё в считаемых воронках):
//  d1  Продажи, оплачено, fb наша реклама, 100 USD  → 47 000 ₸
//  d2  Продажи, оплачено, fb наша реклама, 25 000 ₸
//  d3  Партнёры, отказ «Передумали», tiktok
//  d4  Продажи, квал, БЕЗ метки, но контакт c1 писал в WhatsApp с рекламы → привязан по телефону
//  d5  Партнёры, оплачено, без метки, 50 000 ₸ → только в сверке («без метки»)
//  d6  Продажи, отказ, fb реклама ЧУЖОГО кабинета → только в сверке («сайт»)
//  d7  Продажи, отказ «Ошибочно», fb наша реклама
//  d8  d9  Продажи, отказ «Не вышел на связь», fb наша реклама
const FIXTURE = () => [
  deal('d1', 'C3', 'C3:WON', { utm: own, price: 100, currency: 'USD' }),
  deal('d2', 'C3', 'C3:WON', { utm: own, price: 25000, currency: 'KZT' }),
  deal('d3', 'C5', 'C5:LOSE', { utm: { utm_source: 'tiktok', utm_campaign: 'камп' } }),
  deal('d4', 'C3', 'C3:QUAL', { contactId: 'c1' }),
  deal('d5', 'C5', 'C5:WON', { price: 50000, currency: 'KZT' }),
  deal('d6', 'C3', 'C3:LOSE', { utm: { utm_source: 'fb', utm_term: FOREIGN } }),
  deal('d7', 'C3', 'C3:LOSE2', { utm: own }),
  deal('d8', 'C3', 'C3:LOSE', { utm: own }),
  deal('d9', 'C3', 'C3:LOSE', { utm: own }),
];

describe('countBitrixLeads: паритет с Altegio', () => {
  beforeEach(() => { vi.mocked(getFxRates).mockClear(); });

  it('crmSummary: все сделки считаемых воронок по источникам; Σ источников = всего; WhatsApp = привязка по телефону', async () => {
    h.deals = FIXTURE();
    const r = await countBitrixLeads('bx-parity', FROM, TO); // первый вызов: контекст грузится, не из кеша

    expect(vi.mocked(getFxRates)).toHaveBeenCalledWith(FROM, TO); // есть сделка в USD → курсы нужны
    expect(r.crmSummary.sources).toEqual({
      whatsapp: { deals: 1, qualified: 1, won: 0, revenue: 0 },          // d4
      site: { deals: 6, qualified: 2, won: 2, revenue: 72000 },          // d1 d2 d6 d7 d8 d9
      tiktok: { deals: 1, qualified: 0, won: 0, revenue: 0 },            // d3
      untagged: { deals: 1, qualified: 1, won: 1, revenue: 50000 },      // d5
    });
    expect(r.crmSummary.total).toEqual({ deals: 9, qualified: 4, won: 3, revenue: 122000 });
    const sum = Object.values(r.crmSummary.sources).reduce((s, v) => s + v.deals, 0);
    expect(sum).toBe(r.crmSummary.total.deals);
    // KPI дашборда — только реклама своего кабинета (решение владельца), «Сверка» шире и показывает остаток
    expect(r.total).toBe(7);
    expect(r.crmSummary.total.deals).toBeGreaterThan(r.total);
  });

  it('выручка в тенге: сделка в USD по курсу дня создания + сделка в KZT как есть', async () => {
    h.deals = FIXTURE();
    const r = await countBitrixLeads('bx-parity', FROM, TO);

    expect(r.won).toBe(2);
    expect(r.revenue).toBe(100 * 470 + 25000);
    expect(r.bySource.facebook.revenue).toBe(72000);
    expect(r.byAd[AD].revenue).toBe(72000);
    expect(r.stages.find((s) => s.id === 'C3:WON')).toMatchObject({ total: 2, revenue: 72000 });
  });

  it('byPipeline: две воронки с именами, Σ заявок/продаж/выручки = итоги дашборда', async () => {
    h.deals = FIXTURE();
    const r = await countBitrixLeads('bx-parity', FROM, TO);

    expect(r.byPipeline).toEqual([
      { id: 'C3', name: 'Продажи', leads: 6, qualified: 3, won: 2, revenue: 72000 },
      { id: 'C5', name: 'Партнёры', leads: 1, qualified: 0, won: 0, revenue: 0 },
    ]);
    expect(r.byPipeline.reduce((s, p) => s + p.leads, 0)).toBe(r.total);
    expect(r.byPipeline.reduce((s, p) => s + p.qualified, 0)).toBe(r.qualified);
    expect(r.byPipeline.reduce((s, p) => s + p.revenue, 0)).toBe(r.revenue);
  });

  it('lostReasons: причина = имя этапа-отказа (поля причины у тенанта нет), количество, доля; Σ = «не квал»', async () => {
    h.deals = FIXTURE();
    const r = await countBitrixLeads('bx-parity', FROM, TO);

    expect(r.lostReasons).toEqual([
      { name: 'Не вышел на связь', count: 2, share: 0.5 },
      { name: 'Передумали', count: 1, share: 0.25 },
      { name: 'Ошибочно', count: 1, share: 0.25 },
    ]);
    expect(r.lostReasons.reduce((s, x) => s + x.count, 0)).toBe(r.notReachedQual);
  });

  it('tiles: средний чек, конверсия в квал, в работе, провалены, доля рекламы (по всей сверке)', async () => {
    h.deals = FIXTURE();
    const r = await countBitrixLeads('bx-parity', FROM, TO);

    expect(r.tiles).toEqual({
      avgCheck: 36000,       // 72 000 ÷ 2 продажи
      qualRate: 3 / 7,       // 3 квала ÷ 7 заявок дашборда
      inWork: 0,
      lost: 4,
      adDeals: 8,            // из 9 сделок CRM без метки одна (d5)
      allDeals: 9,
      adShare: 8 / 9,
    });
  });

  it('воронки site/tiktok тоже считают выручку в тенге', async () => {
    h.deals = FIXTURE();
    const site = await runBitrixSiteFunnel('bx-parity', FROM, TO);
    expect(site[AD]).toMatchObject({ sales: 2, revenue: 72000 });
    const tt = await runBitrixTiktokFunnel('bx-parity', FROM, TO);
    expect(tt['камп']).toMatchObject({ leads: 1, sales: 0, revenue: 0 });
  });
});

describe('Bitrix: курсы читаем только когда есть не-тенговая сделка', () => {
  beforeEach(() => { vi.mocked(getFxRates).mockClear(); });

  it('все сделки в KZT или без валюты → getFxRates не вызывается, цифры как раньше', async () => {
    h.deals = [
      deal('k1', 'C3', 'C3:WON', { utm: own, price: 30000, currency: 'KZT' }),
      deal('k2', 'C3', 'C3:WON', { utm: own, price: 10000 }), // старый адаптер/ответ без CURRENCY_ID
    ];
    const r = await countBitrixLeads('bx-kzt', FROM, TO);
    expect(vi.mocked(getFxRates)).not.toHaveBeenCalled();
    expect(r.revenue).toBe(40000);
  });

  it('есть USD → курсы читаются один раз за окно периода', async () => {
    h.deals = [deal('u1', 'C3', 'C3:WON', { utm: own, price: 10, currency: 'USD' })];
    const r = await countBitrixLeads('bx-usd', FROM, TO);
    expect(vi.mocked(getFxRates)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(getFxRates)).toHaveBeenCalledWith(FROM, TO);
    expect(r.revenue).toBe(4700);
  });

  it('валюты нет в ленте курсов → считаем 1:1 и не падаем (в лог уходит предупреждение)', async () => {
    h.deals = [deal('g1', 'C3', 'C3:WON', { utm: own, price: 700, currency: 'GBP' })];
    const r = await countBitrixLeads('bx-gbp', FROM, TO);
    expect(r.revenue).toBe(700);
  });

  it('одна воронка с данными → byPipeline пуст; нет сделок → нули и null, без NaN', async () => {
    h.deals = [deal('o1', 'C3', 'C3:NEW', { utm: own })];
    const one = await countBitrixLeads('bx-one', FROM, TO);
    expect(one.byPipeline).toEqual([]);

    h.deals = [];
    const none = await countBitrixLeads('bx-none', FROM, TO);
    expect(none.crmSummary.total).toEqual({ deals: 0, qualified: 0, won: 0, revenue: 0 });
    expect([none.tiles.avgCheck, none.tiles.qualRate, none.tiles.adShare]).toEqual([null, null, null]);
    expect(none.lostReasons).toEqual([]);
  });
});
