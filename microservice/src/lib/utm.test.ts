// extractUtmMap / normName — ключи матчинга UTM↔объявление. Регрессия молча роняет атрибуцию
// (лиды уходят в «Без метки»). normName должен симметрично нормализовать обе стороны сравнения.

import { describe, it, expect } from 'vitest';
import { extractUtmMap, normName } from './utm.ts';

const lead = (fields: any[]) => ({ custom_fields_values: fields });
const field = (code: string | null, values: string[], name?: string) =>
  ({ field_code: code, field_name: name ?? null, values: values.map((v) => ({ value: v })) });

describe('normName — симметричная нормализация имён', () => {
  it('схлопывает пробелы, NBSP, zero-width; NFC; lower', () => {
    expect(normName('Ad  1')).toBe('ad 1');
    expect(normName('Ad 1')).toBe('ad 1');       // NBSP
    expect(normName('Ad​1')).toBe('ad 1');       // zero-width → пробел (потом схлопывается)
    expect(normName('  КАМПАНИЯ  ')).toBe('кампания');
    expect(normName(null)).toBe('');
  });

  it('две записи одного имени сравниваются равными', () => {
    expect(normName('Lead  Mirai')).toBe(normName('lead mirai'));
    expect(normName('Lead Mirai')).toBe(normName('Lead Mirai'));
  });
});

describe('extractUtmMap — приоритет источников UTM', () => {
  it('field_code UTM_* (primary)', () => {
    const cf = extractUtmMap(lead([field('UTM_SOURCE', ['facebook']), field('UTM_CONTENT', ['120250'])]));
    expect(cf).toMatchObject({ UTM_SOURCE: 'facebook', UTM_CONTENT: '120250' });
  });

  it('field_name utm_* без стандартного кода — тоже подхватывается', () => {
    const cf = extractUtmMap(lead([field(null, ['tiktok'], 'utm_source'), field(null, ['camp1'], 'UTM Campaign')]));
    expect(cf.UTM_SOURCE).toBe('tiktok');
    expect(cf.UTM_CAMPAIGN).toBe('camp1');
  });

  it('URL-транзит: utm_* внутри значения form_page', () => {
    const cf = extractUtmMap(lead([field('FORM_PAGE', ['https://site.kz/land?utm_source=fb&utm_content=99'])]));
    expect(cf.UTM_SOURCE).toBe('fb');
    expect(cf.UTM_CONTENT).toBe('99');
  });

  it('first non-empty wins: field_code важнее URL-транзита', () => {
    const cf = extractUtmMap(lead([
      field('UTM_SOURCE', ['facebook']),
      field('FORM_PAGE', ['https://s.kz/?utm_source=tiktok']),
    ]));
    expect(cf.UTM_SOURCE).toBe('facebook'); // код победил URL
  });

  it('нет UTM → пустая карта, не падает', () => {
    expect(extractUtmMap(lead([]))).toEqual({});
    expect(extractUtmMap({})).toEqual({});
    expect(extractUtmMap(null)).toEqual({});
  });
});
