// normalizePhone — ключ матчинга WhatsApp-переписок с сделками amo (E.164). Регрессия здесь
// молча ломает связку телефон↔лид → WhatsApp-квалы «исчезают». Пиним поведение.

import { describe, it, expect } from 'vitest';
import { normalizePhone, jidToPhone, isGroupJid, maskPhone } from './phone.ts';

describe('normalizePhone → E.164', () => {
  it('KZ/RU: 8XXXXXXXXXX (11 цифр) → +7XXXXXXXXXX', () => {
    expect(normalizePhone('87001234567')).toBe('+77001234567');
    expect(normalizePhone('8 (700) 123-45-67')).toBe('+77001234567'); // мусорные разделители
  });

  it('KZ: 10 цифр без кода и без + → +7XXXXXXXXXX', () => {
    expect(normalizePhone('7001234567')).toBe('+77001234567');
  });

  it('уже E.164 с + не трогаем (кроме чистки разделителей)', () => {
    expect(normalizePhone('+7 700 123 45 67')).toBe('+77001234567');
    expect(normalizePhone('+996555112233')).toBe('+996555112233'); // KG 12 цифр — не ломаем в +7
  });

  it('пусто/мусор/слишком коротко → null', () => {
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone('')).toBeNull();
    expect(normalizePhone('   ')).toBeNull();
    expect(normalizePhone('abc')).toBeNull();
    expect(normalizePhone('12345')).toBeNull();        // <10 цифр
    expect(normalizePhone('1'.repeat(16))).toBeNull(); // >15 цифр
  });

  it('одинаковый номер в разных записях → один и тот же ключ (стабильность матчинга)', () => {
    const a = normalizePhone('8 700 123 45 67');
    const b = normalizePhone('+7 (700) 123-4567');
    const c = normalizePhone('7001234567');
    expect(a).toBe('+77001234567');
    expect(a).toBe(b);
    expect(a).toBe(c);
  });
});

describe('jidToPhone / isGroupJid', () => {
  it('извлекает и нормализует телефон из WhatsApp JID', () => {
    expect(jidToPhone('77771234567@s.whatsapp.net')).toBe('+77771234567');
    expect(jidToPhone('201234567890123@lid')).toBeNull();   // LID — не номер (регресс 23.10)
    // вебхук и реконсил берут номер из remoteJidAlt, когда основной JID — LID
    expect(jidToPhone('201234567890123@lid') ?? jidToPhone('77771234567@s.whatsapp.net')).toBe('+77771234567');
    expect(jidToPhone('not-a-jid')).toBeNull();
    expect(jidToPhone(null)).toBeNull();
  });

  it('групповые/broadcast/newsletter JID распознаются (их игнорируем)', () => {
    expect(isGroupJid('12345@g.us')).toBe(true);
    expect(isGroupJid('status@broadcast')).toBe(true);
    expect(isGroupJid('99@newsletter')).toBe(true);
    expect(isGroupJid('77771234567@s.whatsapp.net')).toBe(false);
    expect(isGroupJid(null)).toBe(false);
  });
});

describe('maskPhone — PII в логах', () => {
  it('оставляет только последние 4 цифры', () => {
    expect(maskPhone('+77001234567')).toBe('***4567');
    expect(maskPhone('123')).toBe('***');
    expect(maskPhone(null)).toBeNull();
  });
});
