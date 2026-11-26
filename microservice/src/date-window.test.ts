// Окна дашборда должны резаться по календарному дню Almaty (UTC+5), а не по UTC — иначе граница
// суток/месяца сдвинута на 5ч и клиент видит «за вчера/за месяц» неверные цифры. Тест фиксирует сдвиг.

import { describe, it, expect } from 'vitest';
import { almatyDayRange, almatyDayString, almatyWindowTs } from './lib/date-window.ts';

describe('almatyDayRange: окно по календарному дню Almaty (UTC+5)', () => {
  it('день Almaty начинается в 19:00 UTC предыдущего дня и кончается в 18:59:59.999 UTC того же дня', () => {
    const { fromD, toD } = almatyDayRange('2026-07-15', '2026-07-15');
    // 15 июля 00:00 Almaty = 14 июля 19:00 UTC
    expect(fromD.toISOString()).toBe('2026-07-14T19:00:00.000Z');
    // 15 июля 23:59:59.999 Almaty = 15 июля 18:59:59.999 UTC
    expect(toD.toISOString()).toBe('2026-07-15T18:59:59.999Z');
  });

  it('событие в 02:00 Almaty 1 июля попадает в июльское окно, а НЕ в июньское (UTC отправил бы в июнь)', () => {
    // 1 июля 02:00 Almaty = 30 июня 21:00 UTC
    const evt = new Date('2026-07-01T02:00:00.000+05:00'); // = 2026-06-30T21:00:00Z
    const july = almatyDayRange('2026-07-01', '2026-07-31');
    const june = almatyDayRange('2026-06-01', '2026-06-30');
    expect(evt.getTime() >= july.fromD.getTime() && evt.getTime() <= july.toD.getTime()).toBe(true);
    expect(evt.getTime() >= june.fromD.getTime() && evt.getTime() <= june.toD.getTime()).toBe(false);
    // При старом UTC-окне (new Date('2026-07-01T00:00:00Z')) это событие (30 июня 21:00 UTC) выпало бы в июнь.
    expect(evt.getTime() < new Date('2026-07-01T00:00:00.000Z').getTime()).toBe(true);
  });
});

describe('almatyDayString: бакетинг воронок по дню Almaty (совпадает с CRM-счётом)', () => {
  it('лид в 02:00 Almaty 1 июля бакетится в 2026-07-01, а UTC отправил бы в 2026-06-30', () => {
    const epochSec = Math.floor(new Date('2026-07-01T02:00:00.000+05:00').getTime() / 1000); // = 2026-06-30T21:00Z
    expect(almatyDayString(epochSec)).toBe('2026-07-01');
    // старое UTC-бакетирование дало бы предыдущий день:
    expect(new Date(epochSec * 1000).toISOString().slice(0, 10)).toBe('2026-06-30');
  });
  it('лид в 04:00 Almaty (23:00 UTC пред. дня) — тот же Almaty-день, что и в 20:00', () => {
    const early = Math.floor(new Date('2026-07-15T04:00:00.000+05:00').getTime() / 1000);
    const late = Math.floor(new Date('2026-07-15T20:00:00.000+05:00').getTime() / 1000);
    expect(almatyDayString(early)).toBe('2026-07-15');
    expect(almatyDayString(late)).toBe('2026-07-15');
  });
});

describe('almatyWindowTs: скан-окно в epoch-сек по дню Almaty (== окну чтения)', () => {
  it('границы окна совпадают с almatyDayRange (в секундах)', () => {
    const { fromTs, toTs } = almatyWindowTs('2026-07-01', '2026-07-15');
    const { fromD, toD } = almatyDayRange('2026-07-01', '2026-07-15');
    expect(fromTs).toBe(Math.floor(fromD.getTime() / 1000));
    expect(toTs).toBe(Math.floor(toD.getTime() / 1000));
    // 1 июля 00:00 Almaty = 30 июня 19:00 UTC
    expect(new Date(fromTs * 1000).toISOString()).toBe('2026-06-30T19:00:00.000Z');
  });
});
