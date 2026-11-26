import { describe, it, expect } from 'vitest';
import { maskPhoneDisplay, maskPhonesInText } from './phone-mask.ts';

describe('maskPhoneDisplay', () => {
  it('E.164 Казахстан/Россия: +7 *** *** 45 67', () => {
    expect(maskPhoneDisplay('+77000000145')).toBe('+7 *** *** 01 45');
    expect(maskPhoneDisplay('+77001234567')).toBe('+7 *** *** 45 67');
  });
  it('набор с 8 и без кода страны даёт тот же вид', () => {
    expect(maskPhoneDisplay('87001234567')).toBe('+7 *** *** 45 67');
    expect(maskPhoneDisplay('7001234567')).toBe('+7 *** *** 45 67');
  });
  it('другая страна: код сохраняется, середина скрыта', () => {
    expect(maskPhoneDisplay('+996555123456')).toBe('+996 *** *** 34 56');
  });
  it('пусто и мусор', () => {
    expect(maskPhoneDisplay(null)).toBeNull();
    expect(maskPhoneDisplay('')).toBeNull();
    expect(maskPhoneDisplay('123')).toBe('***');
  });
});

describe('maskPhonesInText', () => {
  it.each([
    ['пишите на +77001234567 или звоните', 'пишите на +7 *** *** 45 67 или звоните'],
    ['мой 8 700 123 45 67, жду', 'мой +7 *** *** 45 67, жду'],
    ['87001234567', '+7 *** *** 45 67'],
    ['+7 (700) 123-45-67', '+7 *** *** 45 67'],
    ['7001234567', '+7 *** *** 45 67'],
    ['+996 555 123 456', '+996 *** *** 34 56'],
  ])('%s', (src, out) => expect(maskPhonesInText(src)).toBe(out));

  it('даты, суммы и время остаются как есть', () => {
    for (const s of ['запись на 20.10.2026 14:30', 'стоит 1 500 000 тг', 'заказ 12345', 'в 2026-10-20 10:00', 'ИИН 990101300123']) {
      expect(maskPhonesInText(s), s).toBe(s);
    }
  });
  it('null остаётся null', () => expect(maskPhonesInText(null)).toBeNull());
});
