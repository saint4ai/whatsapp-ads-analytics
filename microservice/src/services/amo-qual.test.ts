// judgeLead — вердикт «квал/продажа» по сделке. Правило заказчика: «был квал — значит квал навсегда»
// (даже если потом закрыт как отказ). Регрессия молча мис-считает квалы/продажи всех amo-кластеров.
// prisma мокаем пустышкой: judgeLead — чистая функция, БД не трогает (мок нужен лишь чтобы импорт
// модуля не поднимал реальный PrismaClient/конфиг).

import { describe, it, expect, vi } from 'vitest';
vi.mock('../lib/prisma.ts', () => ({ prisma: {} }));

import { judgeLead, type QualCtx } from './amo-qual.ts';

// Воронка 1: won=142, loss=143, порог квала qualSort=20. Статусы по sort: 100→10, 110→20, 120→30.
const ctx = (everQual: number[] = []): QualCtx => ({
  pcfg: { 1: { won: 142, loss: 143, qualSort: 20 } },
  sortById: { 100: 10, 110: 20, 120: 30, 142: 40, 143: 50 },
  everQual: new Set(everQual),
});
const lead = (statusId: number, id = 1, pipeline = 1) => ({ id, pipeline_id: pipeline, status_id: statusId });

describe('judgeLead', () => {
  it('won-статус → isWon и isQual', () => {
    expect(judgeLead(lead(142), ctx())).toEqual({ isQual: true, isWon: true });
  });

  it('текущий этап ≥ порога квала (sort>=qualSort) → квал, не продажа', () => {
    expect(judgeLead(lead(120), ctx())).toEqual({ isQual: true, isWon: false }); // sort 30 ≥ 20
    expect(judgeLead(lead(110), ctx())).toEqual({ isQual: true, isWon: false }); // sort 20 == порог
  });

  it('этап НИЖЕ порога → не квал', () => {
    expect(judgeLead(lead(100), ctx())).toEqual({ isQual: false, isWon: false }); // sort 10 < 20
  });

  it('отказ (loss) сам по себе не квал', () => {
    expect(judgeLead(lead(143), ctx())).toEqual({ isQual: false, isWon: false });
  });

  it('«был квал = квал навсегда»: everQual перекрывает текущий низкий/отказный статус', () => {
    expect(judgeLead(lead(100, 7), ctx([7]))).toEqual({ isQual: true, isWon: false }); // низкий статус, но был квал
    expect(judgeLead(lead(143, 7), ctx([7]))).toEqual({ isQual: true, isWon: false }); // сейчас отказ, но был квал
  });

  it('неизвестная воронка (нет pcfg) → не квал, не продажа', () => {
    expect(judgeLead(lead(120, 1, 999), ctx())).toEqual({ isQual: false, isWon: false });
  });
});
