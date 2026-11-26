// TikTok отдаёт code=40002 «max time span is 30 days», если в dimensions есть stat_time_day.
// Прогрев кеша просит 90 дней (FULL_DAYS) → запрос падал целиком, tiktok-траты не попадали в кеш.
// Тест фиксирует нарезку окна на куски ≤30 дней БЕЗ дыр и БЕЗ нахлёстов: дыра = недосчёт расхода,
// нахлёст = двойной учёт (обе ошибки молчаливые, видны только по кривому ROI).

import { describe, it, expect } from 'vitest';
import { tiktokDateChunks } from './tenant-tiktok.ts';

const days = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;

describe('tiktokDateChunks: нарезка окна под лимит TikTok', () => {
  it('боевой кейс — 90-дневное окно прогрева режется, каждый кусок ≤30 дней', () => {
    const chunks = tiktokDateChunks('2026-04-18', '2026-07-17'); // ровно то окно, что падало в проде
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(days(c.from, c.to)).toBeLessThanOrEqual(30);
  });

  it('куски покрывают окно целиком, встык — без дыр и без нахлёстов', () => {
    const chunks = tiktokDateChunks('2026-04-18', '2026-07-17');
    expect(chunks[0].from).toBe('2026-04-18');
    expect(chunks[chunks.length - 1].to).toBe('2026-07-17');
    for (let i = 1; i < chunks.length; i++) {
      // следующий кусок начинается ровно на следующий день после конца предыдущего
      expect(days(chunks[i - 1].to, chunks[i].from)).toBe(2);
    }
    // сумма длин кусков === длина окна (ни один день не потерян и не посчитан дважды)
    const total = chunks.reduce((s, c) => s + days(c.from, c.to), 0);
    expect(total).toBe(days('2026-04-18', '2026-07-17'));
  });

  it('окно ≤30 дней не режется — лишних запросов к API не делаем', () => {
    expect(tiktokDateChunks('2026-07-01', '2026-07-30')).toEqual([{ from: '2026-07-01', to: '2026-07-30' }]);
  });

  it('граница: ровно 31 день даёт два куска (30 + 1)', () => {
    const chunks = tiktokDateChunks('2026-07-01', '2026-07-31');
    expect(chunks).toEqual([
      { from: '2026-07-01', to: '2026-07-30' },
      { from: '2026-07-31', to: '2026-07-31' },
    ]);
  });

  it('один день', () => {
    expect(tiktokDateChunks('2026-07-17', '2026-07-17')).toEqual([{ from: '2026-07-17', to: '2026-07-17' }]);
  });

  it('переход через границу месяца и года не ломает арифметику', () => {
    const chunks = tiktokDateChunks('2025-12-15', '2026-02-20');
    expect(chunks[0].from).toBe('2025-12-15');
    expect(chunks[chunks.length - 1].to).toBe('2026-02-20');
    const total = chunks.reduce((s, c) => s + days(c.from, c.to), 0);
    expect(total).toBe(days('2025-12-15', '2026-02-20'));
  });
});

// «Источник не подключён» ≠ «источник сломался». Дашборд на ошибку пишет «⚠ Часть источников
// недоступна — метрики могут быть неполными». Для клиента без TikTok это ЛОЖНАЯ ТРЕВОГА: канала
// у него нет, метрики полные. Поэтому «не подключён» помечается типизированной ошибкой, а прокси
// отдаёт по ней 200 с пустым набором вместо 502.
describe('NotConfiguredError — не подключён это не сбой', () => {
  it('несёт признак notConfigured, по которому прокси отличает её от сбоя', async () => {
    const { NotConfiguredError } = await import('./tenant-tiktok.ts');
    const e = new NotConfiguredError('TikTok не подключён');
    expect((e as any).notConfigured).toBe(true);
    expect(e).toBeInstanceOf(Error);   // остаётся обычной ошибкой для catch-веток выше
    expect(e.message).toMatch(/не подключён/);
  });

  it('обычная ошибка признака НЕ несёт — сбой остаётся сбоем', () => {
    expect((new Error('tiktok report error: code=40002') as any).notConfigured).toBeUndefined();
  });
});
