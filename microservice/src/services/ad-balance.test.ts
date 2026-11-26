// Остаток депозита рекламного кабинета и решение об алерте. Фикстуры — реальный журнал Luma ADS
// (act_1171218315159664) вокруг остановки 31.10: Ads Manager показал «650,00 $ средства внесены»,
// «360,43 $ оплачено с предоплаченного баланса», задолженность 0,75 $ → остаток 288,82 $.
import { describe, it, expect } from 'vitest';
import { computeRemaining, decideAlert, formatLow, formatStop, inSendWindow, forecastCross, almatyWhen, formatIntro, REPEAT_MS, type FbActivity } from './ad-balance.ts';

const status = (event_time: string, from: string, to: string): FbActivity =>
  ({ event_type: 'ad_account_update_status', event_time, extra_data: JSON.stringify({ old_value: from, new_value: to }) });
const charge = (event_time: string, cents: number): FbActivity =>
  ({ event_type: 'ad_account_billing_charge', event_time, extra_data: JSON.stringify({ currency: 'USD', new_value: cents, type: 'payment_amount' }) });
const funding = (event_time: string, cents: number): FbActivity =>
  ({ event_type: 'funding_event_successful', event_time, extra_data: JSON.stringify({ amount: cents, currency: 'USD' }) });

// Журнал API отдаёт события от новых к старым — так и подаём.
const LUMA_NOV1: FbActivity[] = [
  status('2026-11-01T06:28:23+0000', 'Требуется оплата', 'Действующий'),
  charge('2026-11-01T06:28:22+0000', 36043),
  funding('2026-11-01T06:28:18+0000', 65000),
  status('2026-10-31T19:48:10+0000', 'Действующий', 'Требуется оплата'),
  charge('2026-10-30T04:20:00+0000', 1711),   // до обнуления — в расчёт не идут
  charge('2026-10-28T04:20:00+0000', 5578),
  funding('2026-10-27T09:29:00+0000', 65000),
  { event_type: 'first_delivery_event', event_time: '2026-10-30T17:57:35+0000', extra_data: '{}' },
];

describe('computeRemaining', () => {
  it('Luma 01.11: 650 внесено − 360,43 списано − 0,75 задолженность = 288,82 $', () => {
    const r = computeRemaining(LUMA_NOV1, 75);
    expect(r.remainingCents).toBe(28882);
    expect(r.anchorAt).toBe('2026-10-31T19:48:10+0000');
    expect(r.addedCents).toBe(65000);
    expect(r.chargedCents).toBe(36043);
  });

  it('порядок событий не важен (журнал можно отдать и от старых к новым)', () => {
    expect(computeRemaining(LUMA_NOV1.slice().reverse(), 75).remainingCents).toBe(28882);
  });

  it('берётся ПОСЛЕДНЕЕ обнуление; «Отсрочка платежей» — тоже обнуление', () => {
    const ev = [
      status('2026-09-02T08:15:00+0000', 'Действующий', 'В состоянии отсрочки платежей'),
      funding('2026-09-03T07:21:00+0000', 40000),
      charge('2026-09-03T07:21:01+0000', 19019),
      ...LUMA_NOV1,
    ];
    expect(computeRemaining(ev, 75).anchorAt).toBe('2026-10-31T19:48:10+0000');
    const sep = computeRemaining(ev.slice(0, 3), 0);
    expect(sep.anchorAt).toBe('2026-09-02T08:15:00+0000');
    expect(sep.remainingCents).toBe(40000 - 19019);
  });

  it('английские подписи статуса (язык токена) тоже распознаются', () => {
    const r = computeRemaining([status('2026-10-31T19:48:10+0000', 'Active', 'Unsettled'), funding('2026-11-01T06:00:00+0000', 10000)], 0);
    expect(r.remainingCents).toBe(10000);
  });

  it('обнуления в журнале нет → остаток неизвестен (null), а не выдуманный ноль', () => {
    const r = computeRemaining([funding('2026-10-27T09:29:00+0000', 65000), charge('2026-10-28T04:20:00+0000', 5578)], 0);
    expect(r.remainingCents).toBeNull();
    expect(r.anchorAt).toBeNull();
  });

  it('статус не про деньги (например, «Отключён») обнулением не считается', () => {
    const r = computeRemaining([status('2026-10-31T19:48:10+0000', 'Действующий', 'Отключен'), funding('2026-11-01T06:00:00+0000', 10000)], 0);
    expect(r.remainingCents).toBeNull();
  });
});

describe('decideAlert', () => {
  const now = new Date('2026-11-02T10:00:00Z');
  const base = { status: 1, thresholdCents: 20000, state: {}, now };

  it('остаток ниже порога → low, отметка времени в состоянии', () => {
    const r = decideAlert({ ...base, remainingCents: 18000 });
    expect(r.kind).toBe('low');
    expect(r.state.lowAt).toBe(now.toISOString());
  });

  it('повтор low не раньше чем через сутки', () => {
    const lowAt = new Date(now.getTime() - REPEAT_MS + 60_000).toISOString();
    expect(decideAlert({ ...base, remainingCents: 15000, state: { lowAt } }).kind).toBeNull();
    const old = new Date(now.getTime() - REPEAT_MS).toISOString();
    expect(decideAlert({ ...base, remainingCents: 15000, state: { lowAt: old } }).kind).toBe('low');
  });

  it('пополнили (остаток ≥ порога) → состояние сброшено, следующий спад сразу даст алерт', () => {
    const r = decideAlert({ ...base, remainingCents: 28882, state: { lowAt: now.toISOString() } });
    expect(r.kind).toBeNull();
    expect(r.state.lowAt).toBeUndefined();
  });

  it('статус «требуется оплата» (3) → stop; повтор раз в сутки', () => {
    const r = decideAlert({ ...base, status: 3, remainingCents: null });
    expect(r.kind).toBe('stop');
    expect(decideAlert({ ...base, status: 3, remainingCents: null, state: r.state }).kind).toBeNull();
  });

  it('снова активен → эпизод остановки закрыт', () => {
    const r = decideAlert({ ...base, remainingCents: 28882, state: { stopAt: now.toISOString() } });
    expect(r.kind).toBeNull();
    expect(r.state.stopAt).toBeUndefined();
  });

  it('остаток неизвестен → low не шлём (лучше промолчать, чем соврать клиенту)', () => {
    expect(decideAlert({ ...base, remainingCents: null }).kind).toBeNull();
  });

  it('кабинет заблокирован (2) — не про деньги: ни stop, ни low', () => {
    expect(decideAlert({ ...base, status: 2, remainingCents: 100 }).kind).toBeNull();
  });
});

describe('тихие часы (Алматы, UTC+5)', () => {
  it('09:00–20:59 по Алматы — можно слать; 21:00–08:59 — нет', () => {
    expect(inSendWindow(new Date('2026-11-02T04:00:00Z'))).toBe(true);   // 09:00 Алматы
    expect(inSendWindow(new Date('2026-11-02T15:59:00Z'))).toBe(true);   // 20:59
    expect(inSendWindow(new Date('2026-11-02T16:00:00Z'))).toBe(false);  // 21:00
    expect(inSendWindow(new Date('2026-11-01T23:30:00Z'))).toBe(false);  // 04:30 — прогноз порога Luma
    expect(inSendWindow(new Date('2026-11-02T03:59:00Z'))).toBe(false);  // 08:59
  });
});

describe('тексты', () => {
  it('low: сумма, расход в день и «на сколько хватит»', () => {
    expect(formatLow('Luma', 18000, 12000, 'USD'))
      .toBe('⚠️ На рекламном кабинете Luma осталось ~180 $. При текущем расходе (~120 $/день) хватит примерно на 1,5 дня. Пожалуйста, пополните баланс, чтобы реклама не остановилась.\n\n— ИИ-помощник Радара');
  });

  it('low: склонение дней и «меньше чем на сутки»', () => {
    expect(formatLow('Luma', 30000, 10000, 'USD')).toContain('хватит примерно на 3 дня');
    expect(formatLow('Luma', 50000, 10000, 'USD')).toContain('хватит примерно на 5 дней');
    expect(formatLow('Luma', 5000, 10000, 'USD')).toContain('хватит меньше чем на сутки');
  });

  it('остаток ниже нуля (порог −200: «уже в долг») → текст про задолженность, без «осталось −…»', () => {
    const t = formatLow('Luma', -21050, 12832, 'USD');
    expect(t).toBe('⚠️ Депозит на рекламном кабинете Luma закончился, реклама уже крутится в долг: задолженность ~211 $ (расход ~128 $/день). Meta может остановить показы в любой момент — пожалуйста, пополните баланс.\n\n— ИИ-помощник Радара');
    expect(t).not.toContain('осталось');
  });

  it('отрицательный порог: −210 $ < −200 $ → low; после пополнения сброс', () => {
    const now = new Date('2026-11-02T10:00:00Z');
    const r = decideAlert({ status: 1, remainingCents: -21000, thresholdCents: -20000, state: {}, now });
    expect(r.kind).toBe('low');
    expect(decideAlert({ status: 1, remainingCents: -15000, thresholdCents: -20000, state: {}, now }).kind).toBeNull();
    expect(decideAlert({ status: 1, remainingCents: 30000, thresholdCents: -20000, state: r.state, now }).state.lowAt).toBeUndefined();
  });

  it('low без расхода за неделю — без прогноза', () => {
    expect(formatLow('Luma', 18000, 0, 'USD')).not.toContain('хватит');
  });

  it('stop', () => {
    expect(formatStop('Luma')).toContain('Реклама Luma остановлена');
  });
});

describe('прогноз и приветствие', () => {
  const now = new Date('2026-11-01T07:20:00Z'); // 12:20 Алматы — момент сообщения о корректировке Luma

  it('forecastCross: 289,06 $ при 128,32 $/день до −100 $ ≈ 3,03 суток', () => {
    const at = forecastCross(28906, -10000, 12832, now)!;
    expect((at.getTime() - now.getTime()) / 86_400_000).toBeCloseTo(3.03, 2);
    expect(almatyWhen(at)).toBe('4 ноября, в середине дня');
  });

  it('forecastCross: уже ниже порога → сейчас; нет расхода или остатка → null', () => {
    expect(forecastCross(-15000, -10000, 12832, now)).toEqual(now);
    expect(forecastCross(28906, -10000, 0, now)).toBeNull();
    expect(forecastCross(null, -10000, 12832, now)).toBeNull();
  });

  it('almatyWhen: части дня по Алматы (UTC+5)', () => {
    expect(almatyWhen(new Date('2026-11-03T22:30:00Z'))).toBe('4 ноября, ночью');                // 03:30
    expect(almatyWhen(new Date('2026-11-04T03:00:00Z'))).toBe('4 ноября, утром');                // 08:00
    expect(almatyWhen(new Date('2026-11-04T11:00:00Z'))).toBe('4 ноября, во второй половине дня'); // 16:00
    expect(almatyWhen(new Date('2026-11-04T14:00:00Z'))).toBe('4 ноября, вечером');              // 19:00
  });

  it('приветствие с отрицательным порогом — как сообщение, ушедшее Luma 01.11', () => {
    const t = formatIntro({ name: 'Luma', remainingCents: 28906, perDayCents: 12832, currency: 'USD', thresholdCents: -10000, now });
    expect(t).toContain('писать сюда, когда депозит закончится и реклама уйдёт в долг на 100 $');
    expect(t).toContain('Сейчас на балансе ~289 $.');
    expect(t).toContain('(~128 $ в день) это произойдёт примерно 4 ноября, в середине дня');
    expect(t.endsWith('— ИИ-помощник Радара')).toBe(true);
  });

  it('приветствие: положительный порог; остаток неизвестен — без цифр; уже ниже порога — просьба пополнить', () => {
    expect(formatIntro({ name: 'X', remainingCents: 50000, perDayCents: 10000, currency: 'USD', thresholdCents: 20000, now }))
      .toContain('когда на балансе останется меньше 200 $');
    const unknown = formatIntro({ name: 'X', remainingCents: null, perDayCents: 10000, currency: 'USD', thresholdCents: 20000, now });
    expect(unknown).not.toContain('Сейчас');
    expect(formatIntro({ name: 'X', remainingCents: -5000, perDayCents: 10000, currency: 'USD', thresholdCents: 20000, now }))
      .toContain('Сейчас депозит уже закончился, задолженность ~50 $. Это уже произошло');
  });
});
