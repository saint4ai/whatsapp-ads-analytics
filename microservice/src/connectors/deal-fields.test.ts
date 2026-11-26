// Отбор enum-полей для дропдауна «причина отказа» в админке.
import { describe, it, expect } from 'vitest';
import { pickEnumDealFields } from './deal-fields.ts';

const raw = {
  ID: { title: 'ID', type: 'integer' },
  OPPORTUNITY: { title: 'Сумма', type: 'double' },
  // как реально отдаёт Bitrix userfield: title = сам id, человекочитаемое — в listLabel/formLabel
  UF_CRM_REASON: { title: 'UF_CRM_REASON', listLabel: 'Причина отказа', formLabel: 'Причина отказа', type: 'enumeration', items: [{ ID: '1', VALUE: 'Дорого' }, { ID: '2', VALUE: 'Спам' }] },
  UF_CRM_SOURCE: { title: 'Источник', type: 'enumeration', items: [{ ID: '9', VALUE: 'Сайт' }] },
  UF_CRM_EMPTY: { title: 'Пустой список', type: 'enumeration', items: [] },
  UF_CRM_TEXT: { title: 'Комментарий', type: 'string' },
  // НЕ-enum поле, но С массивом items (напр. crm_status/привязка) — items-проверки мало, нужна
  // именно проверка type==='enumeration', иначе такое поле просочится в дропдаун причин.
  UF_CRM_STATUS: { title: 'Стадия', type: 'crm_status', items: [{ ID: 'NEW', VALUE: 'Новая' }] },
};

describe('pickEnumDealFields — только enum-поля со значениями', () => {
  const out = pickEnumDealFields(raw as any);

  it('берёт только enumeration с непустым items', () => {
    const ids = out.map((f) => f.id);
    expect(ids).toContain('UF_CRM_REASON');
    expect(ids).toContain('UF_CRM_SOURCE');
    expect(ids).not.toContain('UF_CRM_EMPTY'); // items пуст
    expect(ids).not.toContain('OPPORTUNITY');  // не enum
    expect(ids).not.toContain('UF_CRM_TEXT');  // строка
    expect(ids).not.toContain('ID');
    expect(ids).not.toContain('UF_CRM_STATUS'); // items есть, но type не enumeration → отсечь
  });

  it('кандидат в причину отказа (по названию) поднят вверх', () => {
    expect(out[0].id).toBe('UF_CRM_REASON'); // «Причина отказа» раньше «Источник»
  });

  it('название берёт из listLabel/formLabel, а не сырой id из title', () => {
    const r = out.find((f) => f.id === 'UF_CRM_REASON')!;
    expect(r.itemsCount).toBe(2);
    expect(r.title).toBe('Причина отказа'); // человекочитаемо, не 'UF_CRM_REASON'
  });

  it('нет ни label, ни осмысленного title — показываем id, не пусто', () => {
    const o = pickEnumDealFields({ UF_X: { title: 'UF_X', type: 'enumeration', items: [{ ID: '1', VALUE: 'a' }] } } as any);
    expect(o[0].title).toBe('UF_X');
  });

  it('пустой/битый вход — пустой список, без падения', () => {
    expect(pickEnumDealFields({} as any)).toEqual([]);
    expect(pickEnumDealFields(null as any)).toEqual([]);
  });
});
