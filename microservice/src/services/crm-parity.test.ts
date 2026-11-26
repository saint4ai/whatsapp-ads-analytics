// Чистые куски «паритета CRM с Altegio»: доли, причины провала, разрез по воронкам, плитки, курс.
import { describe, it, expect } from 'vitest';
import { emptySummary, finishSummary, kztRate, lostReasonsOf, pipelineCutOf, sharesOf, tilesOf } from './crm-parity.ts';

describe('sharesOf — доли методом наибольших остатков', () => {
  it('Σ долей ровно 1, даже когда независимое округление дало бы 0.9999', () => {
    const shares = sharesOf([1, 1, 1]); // по 0.3333 → 0.9999 без поправки
    expect(shares.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 10);
    expect([...shares].sort()).toEqual([0.3333, 0.3333, 0.3334]);
  });

  it('остаток уходит туда, где дробная часть больше', () => {
    expect(sharesOf([2, 1])).toEqual([0.6667, 0.3333]);
  });

  it('нулевая сумма → нули, без NaN', () => {
    expect(sharesOf([0, 0])).toEqual([0, 0]);
    expect(sharesOf([])).toEqual([]);
  });
});

describe('lostReasonsOf — единый формат причин', () => {
  it('имя, количество, доля; по убыванию; Σ share = 1', () => {
    const r = lostReasonsOf({ 'Не вышел на связь': 6, 'Ошибочно': 3, 'Передумали': 1 });
    expect(r).toEqual([
      { name: 'Не вышел на связь', count: 6, share: 0.6 },
      { name: 'Ошибочно', count: 3, share: 0.3 },
      { name: 'Передумали', count: 1, share: 0.1 },
    ]);
    expect(r.reduce((s, x) => s + x.share, 0)).toBeCloseTo(1, 10);
  });

  it('провалов нет → пустой список', () => {
    expect(lostReasonsOf({})).toEqual([]);
  });
});

describe('pipelineCutOf — разрез по воронкам', () => {
  const agg = (leads: number, won = 0, revenue = 0) => ({ leads, qualified: 0, won, revenue });

  it('одна воронка с данными → пусто (повторяет глобальные цифры)', () => {
    expect(pipelineCutOf({ '1': agg(5), '2': agg(0) }, () => undefined)).toEqual([]);
  });

  it('две воронки: имена, сортировка по заявкам; пустая воронка не попадает', () => {
    const cut = pipelineCutOf({ '1': agg(2, 1, 1000), '2': agg(7), '3': agg(0) }, (id) => ({ '1': 'Продажи', '2': 'Партнёры' } as Record<string, string>)[id]);
    expect(cut.map((c) => [c.id, c.name, c.leads])).toEqual([['2', 'Партнёры', 7], ['1', 'Продажи', 2]]);
  });

  it('воронка только с продажами (заявки пришли раньше периода) считается воронкой с данными', () => {
    const cut = pipelineCutOf({ '1': agg(4), '2': agg(0, 1, 500) }, () => undefined);
    expect(cut).toHaveLength(2);
    expect(cut[1]).toMatchObject({ id: '2', name: '2', won: 1, revenue: 500 }); // нет имени → id, не пустая подпись
  });
});

describe('crmSummary — total = Σ источников', () => {
  it('finishSummary складывает источники, а не считает второй раз', () => {
    const s = emptySummary();
    s.sources.whatsapp = { deals: 3, qualified: 1, won: 1, revenue: 100 };
    s.sources.site = { deals: 4, qualified: 2, won: 0, revenue: 0 };
    s.sources.untagged = { deals: 2, qualified: 0, won: 0, revenue: 0 };
    finishSummary(s);
    expect(s.total).toEqual({ deals: 9, qualified: 3, won: 1, revenue: 100 });
  });
});

describe('tilesOf — числа плиток', () => {
  const summary = () => {
    const s = emptySummary();
    s.sources.whatsapp.deals = 2; s.sources.site.deals = 6; s.sources.untagged.deals = 2;
    return finishSummary(s);
  };

  it('средний чек, конверсия в квал, доля рекламы', () => {
    const t = tilesOf({ total: 8, qualified: 2, won: 2, revenue: 90000, inWork: 5, notReachedQual: 1 }, summary());
    expect(t).toEqual({ avgCheck: 45000, qualRate: 0.25, inWork: 5, lost: 1, adDeals: 8, allDeals: 10, adShare: 0.8 });
  });

  it('нет продаж / заявок / сделок → null, а не NaN и не Infinity', () => {
    const t = tilesOf({ total: 0, qualified: 0, won: 0, revenue: 0, inWork: 0, notReachedQual: 0 }, emptySummary());
    expect([t.avgCheck, t.qualRate, t.adShare]).toEqual([null, null, null]);
  });

  it('adDealsOverride — своё число рекламных сделок вместо total − untagged', () => {
    // Корзина «site» сверки — не реклама: bitrix-путь считает рекламные сам и передаёт сюда.
    const t = tilesOf({ total: 8, qualified: 2, won: 2, revenue: 90000, inWork: 5, notReachedQual: 1 }, summary(), 5);
    expect(t.adDeals).toBe(5);
    expect(t.allDeals).toBe(10);
    expect(t.adShare).toBe(0.5);
  });
});

describe('kztRate', () => {
  const fx = new Map([['2026-07-09', new Map([['USD', 470], ['KZT', 1]])]]);

  it('KZT и пустая валюта → 1 без обращения к ленте', () => {
    expect(kztRate(new Map(), '2026-07-09', 'KZT')).toBe(1);
    expect(kztRate(new Map(), '2026-07-09', undefined)).toBe(1);
  });

  it('USD в любом регистре → курс дня; нет курса → null (решает вызывающий)', () => {
    expect(kztRate(fx, '2026-07-09', 'usd')).toBe(470);
    expect(kztRate(fx, '2026-07-09', 'GBP')).toBeNull();
    expect(kztRate(fx, '2026-07-10', 'USD')).toBeNull();
  });
});
