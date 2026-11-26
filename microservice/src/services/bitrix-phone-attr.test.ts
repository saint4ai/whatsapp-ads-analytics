// Привязка Bitrix-сделки к FB-объявлению через сохранённую связь (телефон→контакт).
import { describe, it, expect } from 'vitest';
import { phoneDigits, contactAdMapFromConversations, attachAdByPhone } from './bitrix-phone-attr.ts';

describe('phoneDigits — только цифры, минимум 10', () => {
  it('снимает +/пробелы/скобки', () => {
    expect(phoneDigits('+7 708 802 34 24')).toBe('77088023424');
    expect(phoneDigits('(770) 111-22-33')).toBe('7701112233');
  });
  it('мусор/короткое → null', () => {
    expect(phoneDigits('123')).toBeNull();
    expect(phoneDigits('')).toBeNull();
    expect(phoneDigits(null)).toBeNull();
  });
});

describe('contactAdMapFromConversations — контакт → объявление из сохранённой связи', () => {
  it('строит карту, пропускает переписки без контакта/объявления', () => {
    const m = contactAdMapFromConversations([
      { bitrixContactId: '501', sourceAdId: 'AD1' },
      { bitrixContactId: null, sourceAdId: 'AD2' },   // не резолвлена
      { bitrixContactId: '777', sourceAdId: null },    // нет объявления
    ]);
    expect(m.get('501')).toBe('AD1');
    expect(m.size).toBe(1);
  });
  it('один контакт, две переписки — берём ПЕРВУЮ (свежую; вход отсортирован по убыв.)', () => {
    const m = contactAdMapFromConversations([
      { bitrixContactId: '501', sourceAdId: 'НОВОЕ' },
      { bitrixContactId: '501', sourceAdId: 'старое' },
    ]);
    expect(m.get('501')).toBe('НОВОЕ');
  });
});

describe('attachAdByPhone — обогащение без-меточных сделок по контакту', () => {
  const contactAdMap = new Map([['501', 'AD1'], ['777', 'AD2']]);

  it('сделка без метки + контакт в карте → facebook + adId', () => {
    const deals = [{ utm: {} as Record<string, any>, contactId: '501' }];
    const matched = attachAdByPhone(deals, contactAdMap);
    expect(deals[0].utm.utm_source).toBe('facebook');
    expect(deals[0].utm.utm_content).toBe('AD1');
    expect([...matched]).toEqual(['AD1']);
  });

  it('сделка С МЕТКОЙ не трогается — UTM-атрибуцию не ломаем', () => {
    const deals = [{ utm: { utm_source: 'google', utm_term: 'курсы' } as Record<string, any>, contactId: '501' }];
    expect(attachAdByPhone(deals, contactAdMap).size).toBe(0);
    expect(deals[0].utm.utm_source).toBe('google');
  });

  it('контакт не в карте → сделка не трогается (остаток)', () => {
    const deals = [{ utm: {} as Record<string, any>, contactId: '999' }];
    expect(attachAdByPhone(deals, contactAdMap).size).toBe(0);
    expect(deals[0].utm.utm_source).toBeUndefined();
  });

  it('сделка без contactId — пропускаем', () => {
    expect(attachAdByPhone([{ utm: {} as Record<string, any> }], contactAdMap).size).toBe(0);
  });

  it('несколько сделок, разные объявления — все проставлены', () => {
    const deals = [
      { utm: {} as Record<string, any>, contactId: '501' },
      { utm: {} as Record<string, any>, contactId: '777' },
    ];
    const matched = attachAdByPhone(deals, contactAdMap);
    expect(deals.map((d) => d.utm.utm_content)).toEqual(['AD1', 'AD2']);
    expect(matched).toEqual(new Set(['AD1', 'AD2']));
  });
});
