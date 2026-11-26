// Курс для сумм CAPI в долларах: сумма в событии нужна ВСЕГДА (решение владельца 02.11.2026).
// Цепочка: курс на сегодня (getFxRates, с carry-forward за 30 дней) → последний сохранённый курс USD
// за любую дату → условные 460 ₸.
import { describe, it, expect, vi, beforeEach } from 'vitest';

let todayRate: number | undefined;
let fxThrows = false;
let lastSaved: { toKzt: number; date: Date } | null = null;

vi.mock('./fx-rate.ts', () => ({
  getFxRates: vi.fn(async (from: string) => {
    if (fxThrows) throw new Error('db down');
    return new Map([[from, new Map(todayRate ? [['USD', todayRate], ['KZT', 1]] : [['KZT', 1]])]]);
  }),
}));
vi.mock('../lib/prisma.ts', () => ({ prisma: { fxRate: { findFirst: vi.fn(async () => lastSaved) } } }));

import { usdRateToday, FALLBACK_KZT_PER_USD, kztToUsd } from './capi-dispatch.ts';

beforeEach(() => { todayRate = undefined; fxThrows = false; lastSaved = null; });

describe('usdRateToday', () => {
  it('есть курс на сегодня — он и берётся', async () => {
    todayRate = 471.3;
    expect(await usdRateToday()).toBe(471.3);
  });

  it('за 30 дней курса нет — последний сохранённый за любую дату', async () => {
    lastSaved = { toKzt: 455, date: new Date('2026-08-01') };
    expect(await usdRateToday()).toBe(455);
  });

  it('курсов нет совсем — условные 460 ₸, сумма всё равно уходит', async () => {
    expect(await usdRateToday()).toBe(FALLBACK_KZT_PER_USD);
    expect(FALLBACK_KZT_PER_USD).toBe(460);
    expect(kztToUsd(46000, await usdRateToday())).toBe(100);
  });

  it('база курсов недоступна — тоже условный курс, а не ошибка отправки', async () => {
    fxThrows = true;
    expect(await usdRateToday()).toBe(FALLBACK_KZT_PER_USD);
  });
});
