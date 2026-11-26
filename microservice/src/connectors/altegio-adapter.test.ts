// Altegio-маппинг: запись (appointment) → CrmDeal. Чистые функции — без API.
// Проверяем канонические случаи: attendance-статусы, отменённая запись → loss, цена по
// cost (после скидки) с fallback на first_cost, нормализация телефона клиента, дефолтный маппинг воронки.

import { describe, it, expect } from 'vitest';
import { ALTEGIO_STATUSES, altegioPipeline, appointmentToDeal, appointmentPrice, ALTEGIO_DEFAULT_STAGE_CONFIG, classifyAltegioRecord } from './altegio-adapter.ts';
import { classifyDeal } from './stage-suggest.ts';
import type { AltegioAppointment } from '../services/altegio-client.ts';

const rec = (over: Partial<AltegioAppointment> = {}): AltegioAppointment => ({
  id: 12345,
  company_id: 4564,
  attendance: 0,
  create_date: '2026-10-15T09:00:00+03:00',
  client: { id: 777, name: 'Асель', phone: '+7 (777) 123-45-67' },
  services: [
    { id: 1, title: 'Стрижка', cost: 7000, first_cost: 8000 },
    { id: 2, title: 'Борода', cost: 5000 },
  ],
  ...over,
});

describe('appointmentToDeal', () => {
  it('клиент Altegio строго read-only: не-GET невозможен на уровне типов', async () => {
    // altegioFetch не принимает method/body вовсе — импортируем и убеждаемся, что
    // write-функций в модуле нет (контракт read-only протокола, docs/altegio-readonly-protocol.md).
    const mod = await import('../services/altegio-client.ts');
    expect(typeof mod.altegioFetch).toBe('function');
    expect('ensureHooks' in mod).toBe(false); // write-путь удалён навсегда
    expect(mod.altegioFetch.length).toBeLessThanOrEqual(2); // (path, {query}) — без method/body
  });

  it('статус attendance переносится как statusId', () => {
    expect(appointmentToDeal(rec({ attendance: 2 })).statusId).toBe('2');
    expect(appointmentToDeal(rec({ attendance: 1 })).statusId).toBe('1');
    expect(appointmentToDeal(rec({ attendance: -1 })).statusId).toBe('-1');
  });

  it('отсутствующий attendance → 0 (ожидает)', () => {
    expect(appointmentToDeal(rec({ attendance: undefined })).statusId).toBe('0');
  });

  it('отменённая (deleted) запись → loss независимо от attendance', () => {
    expect(appointmentToDeal(rec({ attendance: 1, deleted: true })).statusId).toBe('-1');
    expect(appointmentToDeal(rec({ attendance: 2, deleted: 1 })).statusId).toBe('-1');
  });

  it('цена: cost (после скидки) приоритетнее first_cost, слагаем по услугам', () => {
    expect(appointmentPrice(rec())).toBe(12000); // 7000 (cost со скидкой) + 5000 (cost)
  });

  it('телефон клиента нормализуется в E.164', () => {
    expect(appointmentToDeal(rec()).phone).toMatch(/^\+?7\d{10}$/);
    expect(appointmentToDeal(rec({ client: { id: 1, name: 'x', phone: '87771234567' } })).phone).toBe('+77771234567');
  });

  it('запись без клиента → phone null, contactId undefined', () => {
    const d = appointmentToDeal(rec({ client: null }));
    expect(d.phone).toBeNull();
    expect(d.contactId).toBeUndefined();
  });

  it('create_date → unix seconds', () => {
    const d = appointmentToDeal(rec());
    expect(d.createdAt).toBe(Math.floor(Date.parse('2026-10-15T09:00:00+03:00') / 1000));
  });
});

describe('дефолтный маппинг воронки Altegio', () => {
  const pipe = altegioPipeline();

  it('канонический дефолт: квал = «Записался», продажа — «Пришёл»', () => {
    expect(ALTEGIO_DEFAULT_STAGE_CONFIG.qualifiedStatusIds).toEqual(['0']);
    expect(ALTEGIO_DEFAULT_STAGE_CONFIG.wonStatusId).toBe('1');
    expect(ALTEGIO_DEFAULT_STAGE_CONFIG.lossStatusId).toBe('-1');
    expect(ALTEGIO_DEFAULT_STAGE_CONFIG.saleStatusId).toBe('1');
  });

  it('вердикты по attendance', () => {
    const cfg = ALTEGIO_DEFAULT_STAGE_CONFIG;
    expect(classifyDeal(pipe, cfg, '0')).toEqual({ qualified: true, won: false, loss: false });
    expect(classifyDeal(pipe, cfg, '2')).toEqual({ qualified: true, won: false, loss: false });
    expect(classifyDeal(pipe, cfg, '1')).toEqual({ qualified: true, won: true, loss: false });
    expect(classifyDeal(pipe, cfg, '-1')).toEqual({ qualified: false, won: false, loss: true });
  });

  it('статусы упорядочены: ожидание → квал → продажа → провал', () => {
    const sorts = ALTEGIO_STATUSES.map((s) => s.sort);
    expect([...sorts].sort((a, b) => a - b)).toEqual(sorts);
    expect(ALTEGIO_STATUSES.find((s) => s.id === '1')?.kind).toBe('won');
    expect(ALTEGIO_STATUSES.find((s) => s.id === '-1')?.kind).toBe('loss');
  });
});

describe('classifyAltegioRecord: доп. критерии продажи (конструктор)', () => {
  const cfg = ALTEGIO_DEFAULT_STAGE_CONFIG;
  const came = rec({ attendance: 1, paid_full: 0, finance_transactions: [] });

  it('без доп. критериев: пришёл = продажа', () => {
    expect(classifyAltegioRecord(came, cfg, null)).toEqual({ qualified: true, won: true, loss: false });
  });

  it('saleRequiresPayment: пришёл без оплаты → квал есть, продажи нет', () => {
    const v = classifyAltegioRecord(came, cfg, { saleRequiresPayment: true });
    expect(v.qualified).toBe(true);
    expect(v.won).toBe(false);
  });

  it('saleRequiresPayment: paid_full → продажа', () => {
    const v = classifyAltegioRecord(rec({ attendance: 1, paid_full: 1 }), cfg, { saleRequiresPayment: true });
    expect(v.won).toBe(true);
  });

  it('saleRequiresPayment: finance_transactions без paid_full → продажа', () => {
    const v = classifyAltegioRecord(rec({ attendance: 1, paid_full: 0, finance_transactions: [{ id: 1 }] as any }), cfg, { saleRequiresPayment: true });
    expect(v.won).toBe(true);
  });

  it('minSaleAmount: сумма ниже порога → не продажа; выше — продажа', () => {
    const cheap = rec({ attendance: 1, services: [{ cost: 5000 }] });
    expect(classifyAltegioRecord(cheap, cfg, { minSaleAmount: 10000 }).won).toBe(false);
    const rich = rec({ attendance: 1, services: [{ cost: 15000 }] });
    expect(classifyAltegioRecord(rich, cfg, { minSaleAmount: 10000 }).won).toBe(true);
  });

  it('критерии не добавляют продажу без статуса: подтверждённая запись с оплатой — не продажа', () => {
    const v = classifyAltegioRecord(rec({ attendance: 2, paid_full: 1 }), cfg, { saleRequiresPayment: true });
    expect(v.won).toBe(false);
    expect(v.qualified).toBe(true);
  });
});
