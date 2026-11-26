import { describe, it, expect, vi, beforeEach } from 'vitest';

// prisma мокаем: countCrmLeads тестируем как чистую агрегацию на фикстурах, к БД не ходим.
// fxRate.findMany → [] (нет курсов): getFxRates инжектит KZT→1.0, поэтому KZT-выручка не меняется.
// dailyMetric.findMany → [] по умолчанию: карта ad→account пуста → все лиды в кабинет '' (без кабинета).
vi.mock('../lib/prisma.ts', () => ({ prisma: {
  crmLead: { findMany: vi.fn() },
  fxRate: { findMany: vi.fn(() => Promise.resolve([])) },
  dailyMetric: { findMany: vi.fn(() => Promise.resolve([])) },
  amoPipelineConfig: { findMany: vi.fn(() => Promise.resolve([])) }, // этапов-колонок нет → блок amoStageCols пустой
} }));

// Имена воронок/этапов amo (для byPipeline и lostReasons) — из мока клиента, в сеть не ходим.
// Тенант 't-bad' имитирует недоступный amo.
const h = vi.hoisted(() => ({
  pipelines: [
    { id: 10, name: 'Продажи', statuses: [{ id: 1, name: 'Новая' }, { id: 143, name: 'Закрыто и не реализовано' }, { id: 555, name: 'Спам' }] },
    { id: 20, name: 'Партнёры', statuses: [{ id: 1, name: 'Новая' }, { id: 143, name: 'Закрыто и не реализовано' }] },
  ],
}));
vi.mock('./tenant-amo.ts', () => ({
  getTenantAmoClient: vi.fn(async (tenantId: string) => {
    if (tenantId === 't-bad') throw new Error('amo down');
    return { fetchPipelines: async () => h.pipelines };
  }),
  getAccountCurrency: vi.fn(async () => 'KZT'),
}));

import { deriveSource, countCrmLeads } from './crm-leads.ts';
import { getTenantAmoClient } from './tenant-amo.ts';
import { prisma } from '../lib/prisma.ts';

const NO_MAPS = { triple: {}, pair: {}, single: {} };
const NO_CTWA = new Map<string, string>();
const lead = (id: number) => ({ id });

describe('deriveSource — источник заявки', () => {
  it('tiktok + числовой utm_content → объявление сматчено', () => {
    expect(deriveSource(lead(1), { UTM_SOURCE: 'tiktok', UTM_CONTENT: '1799999' }, NO_MAPS, NO_CTWA))
      .toEqual({ source: 'tiktok', sourceAdId: 'tt_1799999' });
  });

  // РЕГРЕССИЯ (баг 13.07.2026). utm_content у tiktok-лида не числовой → объявления НЕТ,
  // но ИСТОЧНИК есть. Дашборд обязан показать такой лид как TikTok, а не свалить в «Без метки»:
  // из-за этого TikTok показывал 111 заявок вместо 125, а цена заявки была завышена на 12,6%.
  it('tiktok + НЕ числовой utm_content → источник есть, объявления нет', () => {
    expect(deriveSource(lead(2), { UTM_SOURCE: 'tiktok', UTM_CONTENT: 'quiz_shir_stat1' }, NO_MAPS, NO_CTWA))
      .toEqual({ source: 'tiktok', sourceAdId: null });
  });

  it('tiktok_ads (подстрока) — тоже tiktok, а не untagged', () => {
    expect(deriveSource(lead(3), { UTM_SOURCE: 'TikTok_Ads' }, NO_MAPS, NO_CTWA).source).toBe('tiktok');
  });

  it('facebook / fb / ig / instagram / meta → facebook, объявление по карте UTM', () => {
    const maps = { triple: {}, pair: {}, single: { creative_1: '120250' } };
    for (const src of ['facebook', 'fb', 'ig', 'instagram', 'meta']) {
      expect(deriveSource(lead(4), { UTM_SOURCE: src, UTM_CONTENT: 'creative_1' }, maps, NO_CTWA))
        .toEqual({ source: 'facebook', sourceAdId: '120250' });
    }
  });

  it('facebook, но UTM не сматчен → источник есть, объявления нет', () => {
    expect(deriveSource(lead(5), { UTM_SOURCE: 'facebook', UTM_CONTENT: 'нет-такого' }, NO_MAPS, NO_CTWA))
      .toEqual({ source: 'facebook', sourceAdId: null });
  });

  it('нет utm + есть CTWA-переписка → whatsapp с объявлением', () => {
    const ctwa = new Map([['7', '120248347274480113']]);
    expect(deriveSource(lead(7), {}, NO_MAPS, ctwa))
      .toEqual({ source: 'whatsapp', sourceAdId: '120248347274480113' });
  });

  it('utm приоритетнее CTWA: при заполненном utm_source в whatsapp не уходим', () => {
    const ctwa = new Map([['8', '120248']]);
    expect(deriveSource(lead(8), { UTM_SOURCE: 'facebook' }, NO_MAPS, ctwa).source).toBe('facebook');
  });

  it('ни utm, ни CTWA → untagged', () => {
    expect(deriveSource(lead(9), {}, NO_MAPS, NO_CTWA)).toEqual({ source: 'untagged', sourceAdId: null });
  });

  it('регистр и лишние пробелы не ломают определение', () => {
    expect(deriveSource(lead(10), { UTM_SOURCE: '  FaceBook  ' }, NO_MAPS, NO_CTWA).source).toBe('facebook');
  });
});

// --- countCrmLeads: инварианты агрегации ---
interface Row { source: string; sourceAdId: string | null; isQualified: boolean; isLost: boolean; createdAtAmo?: Date }
const feed = (created: Row[], closed: any[] = []) => {
  (prisma.crmLead.findMany as any).mockResolvedValueOnce(created).mockResolvedValueOnce(closed);
};

describe('countCrmLeads — инварианты', () => {
  beforeEach(() => { (prisma.crmLead.findMany as any).mockReset(); });

  it('Σ bySource == total, и квал + в работе + не дошли == total', async () => {
    feed([
      { source: 'whatsapp', sourceAdId: 'a1', isQualified: true, isLost: false },
      { source: 'whatsapp', sourceAdId: 'a1', isQualified: false, isLost: false },
      { source: 'tiktok', sourceAdId: null, isQualified: false, isLost: true },
      { source: 'untagged', sourceAdId: null, isQualified: false, isLost: false },
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');

    const sumBySource = Object.values(c.bySource).reduce((s, v) => s + v.leads, 0);
    expect(sumBySource).toBe(c.total);
    expect(c.qualified + c.inWork + c.notReachedQual).toBe(c.total);

    expect(c.total).toBe(4);
    expect(c.qualified).toBe(1);
    expect(c.notReachedQual).toBe(1); // tiktok — закрыт как «не реализовано»
    expect(c.inWork).toBe(2);
  });

  // bySource заполнял только leads/qualified, и дашборд достраивал «не квал»/«в работе» глобальной
  // пропорцией: под одной подписью на экране жили 72, 26, 65 и 91 — верны были два числа из четырёх.
  it('bySource несёт «не квал» и «в работе», а не только заявки с квалами', async () => {
    feed([
      { source: 'facebook', sourceAdId: 'a1', isQualified: true, isLost: false },
      { source: 'facebook', sourceAdId: 'a1', isQualified: false, isLost: true },  // оценён, отказ
      { source: 'facebook', sourceAdId: null, isQualified: false, isLost: false }, // ещё не оценён
      { source: 'untagged', sourceAdId: null, isQualified: false, isLost: true },
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');

    expect(c.bySource.facebook).toMatchObject({ leads: 3, qualified: 1, notQual: 1, inWork: 1 });
    expect(c.bySource.untagged).toMatchObject({ leads: 1, qualified: 0, notQual: 1, inWork: 0 });

    // Каждый источник закрывает свою сумму — иначе «% квала» источника поедет.
    for (const [name, b] of Object.entries(c.bySource)) {
      expect(b.qualified + b.notQual + b.inWork, `источник ${name} не закрывает сумму`).toBe(b.leads);
    }
    // И разрез сходится с глобальными счётчиками, которые считаются отдельным кодом рядом.
    const sum = (k: 'notQual' | 'inWork') => Object.values(c.bySource).reduce((s, v) => s + v[k], 0);
    expect(sum('notQual')).toBe(c.notReachedQual);
    expect(sum('inWork')).toBe(c.inWork);
  });

  // РЕГРЕССИЯ (баг 13.07.2026). Лид с источником, но без объявления, попадает в bySource,
  // но НЕ в byAd. Любой потребитель byAd обязан добирать этот остаток — иначе источник
  // занижается, а «Без метки» завышается (на дашборде это давало два разных числа под одной меткой).
  it('источник есть, объявления нет: лид в bySource, но не в byAd — остаток нельзя терять', async () => {
    feed([
      { source: 'tiktok', sourceAdId: 'tt_123', isQualified: false, isLost: false },
      { source: 'tiktok', sourceAdId: null, isQualified: false, isLost: false },
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');

    const byAdLeads = Object.values(c.byAd).reduce((s, v) => s + v.leads, 0);
    expect(c.bySource.tiktok.leads).toBe(2); // источник знает про оба лида
    expect(byAdLeads).toBe(1);               // объявление — только про один
    expect(c.bySource.tiktok.leads - byAdLeads).toBe(1); // ← остаток, который дашборд обязан показать
  });

  it('byAd несёт источник объявления (для source-фильтра на дашборде)', async () => {
    feed([{ source: 'whatsapp', sourceAdId: 'a9', isQualified: true, isLost: false }]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect(c.byAd.a9).toMatchObject({ leads: 1, qualified: 1, source: 'whatsapp' });
  });

  it('пустой период: нули, без NaN и без падения', async () => {
    feed([]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect([c.total, c.qualified, c.inWork, c.notReachedQual, c.won]).toEqual([0, 0, 0, 0, 0]);
    expect(Object.keys(c.byAd)).toHaveLength(0);
  });

  it('won считается по дате ЗАКРЫТИЯ (отдельная выборка), а не по приходу лида', async () => {
    feed(
      [{ source: 'whatsapp', sourceAdId: 'a1', isQualified: true, isLost: false }], // пришёл в период
      [{ source: 'facebook', sourceAdId: 'b2', price: 0 }],                          // а закрылся — другой лид
    );
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect(c.total).toBe(1);                 // заявка — одна (по приходу)
    expect(c.won).toBe(1);                   // продажа — одна (по закрытию), это РАЗНЫЕ сделки
    expect(c.bySource.facebook.won).toBe(1);
    expect(c.bySource.whatsapp.won).toBe(0);
  });

  // F6: выручка не-KZT сделки конвертируется в KZT по курсу дня закрытия (KZT-сделки → ×1.0, без изменений).
  it('F6: выручка USD-сделки → KZT по курсу дня закрытия', async () => {
    feed(
      [], // заявок по приходу нет
      [{ source: 'facebook', sourceAdId: 'b2', price: 100, priceCurrency: 'USD', closedAtAmo: new Date('2026-07-08T10:00:00+05:00') }],
    );
    (prisma.fxRate.findMany as any)
      .mockResolvedValueOnce([{ currency: 'USD', date: new Date('2026-07-08T00:00:00Z'), toKzt: 470 }]) // окно
      .mockResolvedValueOnce([]);                                                                        // до окна
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect(c.won).toBe(1);
    expect(c.revenue).toBe(47000);               // 100 USD × 470
    expect(c.bySource.facebook.revenue).toBe(47000);
  });

  // F7: разрез CRM по рекламному кабинету через ad→account карту из daily_metrics. Инвариант:
  // Σ byAccount (включая '' = без кабинета) === total.
  it('F7: byAccount разрезает лиды по кабинету; Σ по кабинетам + без-кабинета === total', async () => {
    feed([
      { source: 'facebook', sourceAdId: 'fb1', isQualified: true, isLost: false },  // → act_9
      { source: 'tiktok', sourceAdId: 'tt_77', isQualified: false, isLost: false },  // → tt_55
      { source: 'facebook', sourceAdId: 'fbX', isQualified: false, isLost: false },  // ad без spend-строки → ''
      { source: 'untagged', sourceAdId: null, isQualified: false, isLost: false },   // без метки → ''
    ]);
    (prisma.dailyMetric.findMany as any).mockResolvedValueOnce([
      { source: 'fb', adId: 'fb1', metricsJson: { account_id: 'act_9' } },
      { source: 'tiktok', adId: '77', metricsJson: { account_id: '55' } },
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect(c.byAccount['act_9'].leads).toBe(1);
    expect(c.byAccount['act_9'].qualified).toBe(1);
    expect(c.byAccount['tt_55'].leads).toBe(1);   // tt_ префикс как на дашборде
    expect(c.byAccount[''].leads).toBe(2);        // fbX (нет spend-строки) + untagged
    const sum = Object.values(c.byAccount).reduce((s, v) => s + v.leads, 0);
    expect(sum).toBe(c.total);                    // инвариант: Σ по кабинетам + '' === total
  });
});

// Данные графика «по дням»: день когорты = createdAtAmo (та же дата, по которой лид попал в окно).
// Инвариант: Σ по дням == byAd / bySource — иначе график «по дням» расходится с итогами периода.
describe('countCrmLeads: byAdDay/bySourceDay — разбивка по дням когорты', () => {
  const sumDays = (m: Record<string, { leads: number; qualified: number }>) =>
    Object.values(m).reduce((s, d) => ({ leads: s.leads + d.leads, qualified: s.qualified + d.qualified }), { leads: 0, qualified: 0 });

  it('Σ по дням == byAd и bySource; лид в 23:30 UTC попадает в следующий день Алматы', async () => {
    feed([
      { source: 'facebook', sourceAdId: 'a1', isQualified: true, isLost: false, createdAtAmo: new Date('2026-07-08T23:30:00Z') },  // 04:30 Алматы 09.07
      { source: 'facebook', sourceAdId: 'a1', isQualified: false, isLost: false, createdAtAmo: new Date('2026-07-09T05:00:00+05:00') },
      { source: 'tiktok', sourceAdId: null, isQualified: false, isLost: true, createdAtAmo: new Date('2026-07-09T10:00:00+05:00') },
      { source: 'untagged', sourceAdId: null, isQualified: false, isLost: false, createdAtAmo: new Date('2026-07-08T12:00:00Z') },
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-10');

    // 2026-07-08T23:30Z = 09.07 04:30 по Алматы → оба лида a1 в дне 09.07, не 08.07
    expect(c.byAdDay.a1).toEqual({ '2026-07-09': { leads: 2, qualified: 1 } });
    expect(c.bySourceDay.facebook).toEqual({ '2026-07-09': { leads: 2, qualified: 1 } });
    expect(c.bySourceDay.tiktok).toEqual({ '2026-07-09': { leads: 1, qualified: 0 } });
    expect(c.bySourceDay.untagged).toEqual({ '2026-07-08': { leads: 1, qualified: 0 } });

    // инвариант: Σ по дням каждого объявления и источника == его итогу за период
    for (const [ad, days] of Object.entries(c.byAdDay)) {
      expect(sumDays(days)).toEqual({ leads: c.byAd[ad].leads, qualified: c.byAd[ad].qualified });
    }
    for (const [src, days] of Object.entries(c.bySourceDay) as [string, any][]) {
      const b = (c.bySource as any)[src];
      if (b.leads || b.qualified) expect(sumDays(days)).toEqual({ leads: b.leads, qualified: b.qualified });
    }
  });
});

// ── Паритет с Altegio: «Сверка с CRM», воронки, причины провала, плитки ──────────────────────────
describe('countCrmLeads: crmSummary / byPipeline / lostReasons / tiles', () => {
  beforeEach(() => { (prisma.crmLead.findMany as any).mockReset(); });

  const row = (o: Record<string, unknown>) => ({
    source: 'untagged', sourceAdId: null, isQualified: false, isLost: false, statusId: 1, pipelineId: 10, ...o,
  });
  const closed = (o: Record<string, unknown>) => ({
    source: 'untagged', sourceAdId: null, price: 0, priceCurrency: 'KZT', pipelineId: 10,
    closedAtAmo: new Date('2026-07-08T10:00:00+05:00'), ...o,
  });
  const sumDeals = (c: Awaited<ReturnType<typeof countCrmLeads>>) =>
    Object.values(c.crmSummary.sources).reduce((s, v) => s + v.deals, 0);

  it('crmSummary: источники сходятся с total, facebook → «site»; у каждого сделки, квалы, продажи, выручка', async () => {
    feed([
      row({ source: 'whatsapp', sourceAdId: 'a1', isQualified: true }),
      row({ source: 'whatsapp', sourceAdId: 'a1' }),
      row({ source: 'facebook', isLost: true, statusId: 143 }),
      row({ source: 'tiktok' }),
      row({ source: 'untagged' }),
    ], [
      closed({ source: 'whatsapp', sourceAdId: 'a1', price: 30000 }),
      closed({ source: 'facebook', price: 20000 }),
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');

    expect(c.crmSummary.sources.whatsapp).toEqual({ deals: 2, qualified: 1, won: 1, revenue: 30000 });
    expect(c.crmSummary.sources.site).toEqual({ deals: 1, qualified: 0, won: 1, revenue: 20000 });
    expect(c.crmSummary.sources.tiktok).toEqual({ deals: 1, qualified: 0, won: 0, revenue: 0 });
    expect(c.crmSummary.sources.untagged).toEqual({ deals: 1, qualified: 0, won: 0, revenue: 0 });
    // главный инвариант «Сверки»: Σ источников = всего = KPI дашборда
    expect(sumDeals(c)).toBe(c.total);
    expect(c.crmSummary.total).toEqual({ deals: c.total, qualified: c.qualified, won: c.won, revenue: c.revenue });
  });

  it('byPipeline: две воронки — имена, заявки/квалы/продажи/выручка; Σ сходится с итогами', async () => {
    feed([
      row({ pipelineId: 10, isQualified: true }),
      row({ pipelineId: 10 }),
      row({ pipelineId: 10 }),
      row({ pipelineId: 20, isQualified: true }),
    ], [
      closed({ pipelineId: 10, price: 40000 }),
      closed({ pipelineId: 20, price: 10000 }),
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');

    expect(c.byPipeline).toEqual([
      { id: '10', name: 'Продажи', leads: 3, qualified: 1, won: 1, revenue: 40000 },
      { id: '20', name: 'Партнёры', leads: 1, qualified: 1, won: 1, revenue: 10000 },
    ]);
    expect(c.byPipeline.reduce((s, p) => s + p.leads, 0)).toBe(c.total);
    expect(c.byPipeline.reduce((s, p) => s + p.won, 0)).toBe(c.won);
    expect(c.byPipeline.reduce((s, p) => s + p.revenue, 0)).toBe(c.revenue);
  });

  it('byPipeline: одна воронка с данными → пусто', async () => {
    feed([row({ pipelineId: 10 }), row({ pipelineId: 10, isQualified: true })]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect(c.byPipeline).toEqual([]);
  });

  it('lostReasons: причина = имя этапа провала; одноимённые этапы разных воронок складываются; Σ = «не дошли до квала»', async () => {
    feed([
      row({ pipelineId: 10, isLost: true, statusId: 143 }),
      row({ pipelineId: 20, isLost: true, statusId: 143 }),
      row({ pipelineId: 10, isLost: true, statusId: 143 }),
      row({ pipelineId: 10, isLost: true, statusId: 555 }),
      row({ pipelineId: 10, isQualified: true, isLost: true, statusId: 143 }), // квал важнее отказа — в провалы не идёт
      row({ pipelineId: 10 }),
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');

    expect(c.lostReasons).toEqual([
      { name: 'Закрыто и не реализовано', count: 3, share: 0.75 },
      { name: 'Спам', count: 1, share: 0.25 },
    ]);
    expect(c.lostReasons.reduce((s, r) => s + r.count, 0)).toBe(c.notReachedQual);
  });

  it('amo недоступен: подписи из id, цифры те же, падения нет', async () => {
    feed([row({ pipelineId: 10, isLost: true, statusId: 143 }), row({ pipelineId: 20 })]);
    const c = await countCrmLeads('t-bad', '2026-07-08', '2026-07-08');
    expect(c.byPipeline.map((p) => p.name).sort()).toEqual(['10', '20']);
    expect(c.lostReasons).toEqual([{ name: '143', count: 1, share: 1 }]);
    expect(c.total).toBe(2);
  });

  it('имена воронок кешируются: второй рендер не ходит в amo', async () => {
    const calls = () => (getTenantAmoClient as any).mock.calls.filter((a: string[]) => a[0] === 't-cache').length;
    for (let i = 0; i < 2; i++) {
      feed([row({ pipelineId: 10, isLost: true, statusId: 143 }), row({ pipelineId: 20 })]);
      await countCrmLeads('t-cache', '2026-07-08', '2026-07-08');
    }
    expect(calls()).toBe(1);
  });

  it('tiles: средний чек, конверсия в квал, в работе, провалены, доля рекламы', async () => {
    feed([
      row({ source: 'whatsapp', sourceAdId: 'a1', isQualified: true }),
      row({ source: 'facebook', isLost: true, statusId: 143 }),
      row({ source: 'tiktok' }),
      row({ source: 'untagged' }),
    ], [
      closed({ source: 'whatsapp', sourceAdId: 'a1', price: 30000 }),
      closed({ source: 'facebook', price: 60000 }),
    ]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect(c.tiles).toEqual({
      avgCheck: 45000,   // 90 000 ÷ 2 продажи
      qualRate: 0.25,    // 1 квал ÷ 4 заявки
      inWork: 2,         // tiktok + untagged
      lost: 1,
      adDeals: 3,        // все, кроме «без метки»
      allDeals: 4,
      adShare: 0.75,
    });
  });

  it('пустой период: плитки null, сверка нулевая, без NaN', async () => {
    feed([]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect([c.tiles.avgCheck, c.tiles.qualRate, c.tiles.adShare]).toEqual([null, null, null]);
    expect(c.crmSummary.total).toEqual({ deals: 0, qualified: 0, won: 0, revenue: 0 });
    expect(c.byPipeline).toEqual([]);
    expect(c.lostReasons).toEqual([]);
  });

  // ТЗ п.5: сделка в USD и в KZT дают верную сумму в тенге — и в итоге, и в сверке, и в воронке.
  it('валюта: USD по курсу дня закрытия + KZT как есть, везде одна и та же сумма в тенге', async () => {
    feed([], [
      closed({ source: 'facebook', price: 100, priceCurrency: 'USD' }),   // 100 × 470 = 47 000
      closed({ source: 'facebook', price: 25000, priceCurrency: 'KZT' }), // как есть
    ]);
    (prisma.fxRate.findMany as any)
      .mockResolvedValueOnce([{ currency: 'USD', date: new Date('2026-07-08T00:00:00Z'), toKzt: 470 }])
      .mockResolvedValueOnce([]);
    const c = await countCrmLeads('t', '2026-07-08', '2026-07-08');
    expect(c.revenue).toBe(72000);
    expect(c.crmSummary.sources.site.revenue).toBe(72000);
    expect(c.crmSummary.total.revenue).toBe(72000);
    expect(c.tiles.avgCheck).toBe(36000);
  });
});
