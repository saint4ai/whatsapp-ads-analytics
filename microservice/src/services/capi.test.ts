// Транслит имени этапа → имя события пикселя. Критично: дефолт ДОЛЖЕН совпадать с уже настроенными
// у Карго событиями (StageUpdate_novaya_2023_*), иначе к их живым кампаниям не подцепится.

import { describe, it, expect } from 'vitest';
import { slugRu, suggestEvent, buildEvent, hashPhone } from './capi.ts';

describe('slugRu — русский → латиница для имени события', () => {
  it('этапы Карго транслитятся 1-в-1 с их живыми событиями', () => {
    expect(suggestEvent('Новая 2023', 'Качественные лиды')).toBe('StageUpdate_novaya_2023_kachestvennye_lidy');
    expect(suggestEvent('Новая 2023', 'Взято в работу')).toBe('StageUpdate_novaya_2023_vzyato_v_rabotu');
  });
  it('спецбуквы и мусор чистятся', () => {
    expect(slugRu('Оферта/договор отправлен')).toBe('oferta_dogovor_otpravlen');
    expect(slugRu('  Ёж — щука ')).toBe('ezh_schuka');
  });
});

describe('suggestEvent — имя события не длиннее 50 (предел Meta)', () => {
  it('короткое имя без изменений', () => {
    expect(suggestEvent('Новая 2023', 'Качественные лиды')).toBe('StageUpdate_novaya_2023_kachestvennye_lidy');
  });
  it('воронка+этап длиннее 50 → без воронки (кейс Luma 27.10: было 65 символов)', () => {
    expect(suggestEvent('Записи/визиты Altegio', 'Пришел, услуга оказана (продажа)'))
      .toBe('StageUpdate_prishel_usluga_okazana_prodazha');
  });
  it('очень длинный этап → ровно ≤ 50 без хвостового "_"', () => {
    const name = suggestEvent('Новая 2023', 'Отмена клиентом: не смог прийти в выбранное время, перезапись не планируется');
    expect(name.length).toBeLessThanOrEqual(50);
    expect(name).not.toMatch(/_$/);
  });
});

describe('buildEvent — website-режим + ctwa_clid', () => {
  it('кастомное имя, action_source=website, ctwa_clid в user_data', () => {
    const ev = buildEvent({ eventName: 'QualifiedLead', phone: '+7 (778) 009-24-44', ctwaClid: 'abc123' });
    expect(ev.event_name).toBe('QualifiedLead');
    expect(ev.action_source).toBe('website');
    expect(ev.user_data.ctwa_clid).toBe('abc123');
    expect(ev.user_data.ph[0]).toMatch(/^[0-9a-f]{64}$/); // хеш телефона
  });
  it('продажа несёт value+currency', () => {
    const ev = buildEvent({ eventName: 'Purchase', value: 105000, currency: 'KZT' });
    expect(ev.custom_data).toEqual({ value: 105000, currency: 'KZT' });
  });
  it('phone-путь (сайтовый клиент): только ph, без ctwa_clid', () => {
    // Radar: нет ctwa_clid/fbclid — матч только по хешу телефона. ctwa_clid НЕ должен появиться.
    const ev = buildEvent({ eventName: 'StageUpdate_teplye_prodazhi_oplacheno', phone: '+7 701 234 56 78', ctwaClid: null });
    expect(ev.action_source).toBe('website');
    expect(ev.user_data.ph[0]).toMatch(/^[0-9a-f]{64}$/);
    expect('ctwa_clid' in ev.user_data).toBe(false);
  });
});

describe('hashPhone', () => {
  it('нормализует до цифр и хеширует; короткий → null', () => {
    expect(hashPhone('+7 778 009 24 44')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPhone('123')).toBeNull();
  });
  it('KZ-префикс 8→7 и 10-значный → тот же E.164-хеш (иначе Meta-матч = 0)', () => {
    // Три записи одного номера должны дать ОДИН хеш — тот, что хранит Meta (+7 707 234 56 78).
    const canon = hashPhone('+7 707 234 56 78');
    expect(canon).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPhone('8 (707) 234-56-78')).toBe(canon); // 8→7
    expect(hashPhone('7072345678')).toBe(canon);        // 10-значный → +7
  });
});
