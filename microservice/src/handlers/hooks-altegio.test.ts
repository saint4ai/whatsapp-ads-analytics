// Разбор Altegio-вебхука. Формы — с боя (event_log 16.10.2026), значения обезличены.
import { describe, it, expect } from 'vitest';
import { altegioHookRecordRef } from './hooks.ts';

const hook = (resource: string, resourceId: number, data: Record<string, unknown>) =>
  ({ company_id: 700001, resource, resource_id: resourceId, status: 'update', data });

describe('altegioHookRecordRef', () => {
  it('запись → resource_id + филиал', () => {
    expect(altegioHookRecordRef(hook('record', 677411021, { id: 677411021, attendance: 1 })))
      .toEqual({ recordId: '677411021', locationId: '700001' });
  });

  // РЕГРЕССИЯ: id операции/сотрудника принимался за id записи.
  it('оплата по записи → data.record_id, а не id операции', () => {
    expect(altegioHookRecordRef(hook('finances_operation', 55501, { id: 55501, record_id: 677411021, amount: 15000 })))
      .toEqual({ recordId: '677411021', locationId: '700001' });
  });

  it('сотрудник / расписание / клиент / оплата без записи → игнор', () => {
    expect(altegioHookRecordRef(hook('staff', 2911, { id: 2911, name: 'x' }))).toBeNull();
    expect(altegioHookRecordRef(hook('schedule', 2911, { id: 2911 }))).toBeNull();
    expect(altegioHookRecordRef(hook('client', 201234, { id: 201234, phone: '+7700' }))).toBeNull();
    expect(altegioHookRecordRef(hook('finances_operation', 55502, { id: 55502, record_id: 0 }))).toBeNull();
  });

  it('без company_id или тестовый пинг → игнор', () => {
    expect(altegioHookRecordRef({ resource: 'record', resource_id: 1 })).toBeNull();
    expect(altegioHookRecordRef({ test: true })).toBeNull();
    expect(altegioHookRecordRef(null)).toBeNull();
  });
});
