// Квал = «отмеченный этап И ВСЁ ДАЛЬШЕ по воронке», а не точное совпадение со списком.
// Реальный кейс Радара: в админке отмечен ОДИН этап «Назначена встреча», а сделки, ушедшие
// дальше («Отправлено КП», «Договор подписан», «Оплачено»), молча выпадали из квала — 8 квалов
// при 405 заявках, 330 в «не квал». Правило заказчика (amo-qual.ts:2-4) и дословный текст админки
// (tenants.html:715: «начиная с которых») требуют порога по sort.

import { describe, it, expect } from 'vitest';
import { classifyDeal, suggestMapping } from './stage-suggest.ts';
import type { CrmPipeline, SavedStageConfig } from './types.ts';

// Воронка «Теплые продажи» Радара (Bitrix). sort — РЕАЛЬНЫЕ значения, снятые с портала
// (crm.status.list?filter[ENTITY_ID]=DEAL_STAGE_3), а не выдуманные: весь порог висит на них.
// Ключевое, ради чего фикстура точная: ПРОВАЛ ЛЕЖИТ ПОЗЖЕ ДЕНЕГ — «Оплачено» 200, WON 220,
// «Сделка провалена» 230, «Обработано (Артур)» 240 (тоже loss). Порог «Оплачено и дальше» без
// guard'а !isLoss засчитал бы провал продажей.
const pipe: CrmPipeline = {
  id: '3',
  name: 'Теплые продажи',
  statuses: [
    { id: 'C3:NEW', name: 'Необработанные', sort: 10, kind: 'open' },
    { id: 'C3:UC_G68LPX', name: 'Недозвон', sort: 60, kind: 'open' },
    { id: 'C3:UC_28OJZJ', name: 'Назначена встреча/ видео - созвон', sort: 90, kind: 'open' },
    { id: 'C3:PREPAYMENT_INVOICE', name: 'Встреча проведена', sort: 100, kind: 'open' },
    { id: 'C3:EXECUTING', name: 'Отправлено КП', sort: 120, kind: 'open' },
    { id: 'C3:UC_HKNV2N', name: 'Договор подписан', sort: 180, kind: 'open' },
    { id: 'C3:UC_LMG43W', name: 'Счет отправлен', sort: 190, kind: 'open' },
    { id: 'C3:UC_H3LQUN', name: 'Оплачено', sort: 200, kind: 'open' },
    { id: 'C3:UC_KGE9YN', name: 'Составление заявки  проджектам', sort: 210, kind: 'open' },
    { id: 'C3:WON', name: 'Сделка успешна/Сопровождение', sort: 220, kind: 'won' },
    { id: 'C3:LOSE', name: 'Сделка провалена', sort: 230, kind: 'loss' },
    { id: 'C3:UC_2MN730', name: 'Обработано (Артур)', sort: 240, kind: 'loss' },
  ],
} as CrmPipeline;

// Ровно то, что владелец отметил галочкой в админке: ОДИН этап.
const cfg: SavedStageConfig = {
  pipelineId: '3',
  qualifiedStatusIds: ['C3:UC_28OJZJ'],
  wonStatusId: null,
  lossStatusId: null,
};

const qual = (statusId: string) => classifyDeal(pipe, cfg, statusId).qualified;

describe('classifyDeal — квал по порогу «этап и дальше»', () => {
  it('сам отмеченный этап — квал', () => {
    expect(qual('C3:UC_28OJZJ')).toBe(true);
  });

  it('этапы ДАЛЬШЕ отмеченного — квал (главный баг: были «не квал»)', () => {
    expect(qual('C3:PREPAYMENT_INVOICE')).toBe(true); // Встреча проведена
    expect(qual('C3:EXECUTING')).toBe(true);          // Отправлено КП — 7 сделок на 6.2 млн ₸
    expect(qual('C3:UC_HKNV2N')).toBe(true);          // Договор подписан
    expect(qual('C3:UC_H3LQUN')).toBe(true);          // Оплачено
  });

  it('этапы ДО отмеченного — не квал', () => {
    expect(qual('C3:NEW')).toBe(false);
    expect(qual('C3:UC_G68LPX')).toBe(false); // Недозвон
  });

  it('продажа — всегда квал (продал → прошёл квал)', () => {
    expect(classifyDeal(pipe, cfg, 'C3:WON')).toEqual({ qualified: true, won: true, loss: false });
  });

  it('провал — не квал, хотя по sort он «дальше» порога', () => {
    expect(classifyDeal(pipe, cfg, 'C3:LOSE')).toEqual({ qualified: false, won: false, loss: true });
  });

  it('ничего не отмечено — квала нет (не считаем всё подряд)', () => {
    const empty: SavedStageConfig = { pipelineId: '3', qualifiedStatusIds: [], wonStatusId: null, lossStatusId: null };
    expect(classifyDeal(pipe, empty, 'C3:EXECUTING').qualified).toBe(false);
    expect(classifyDeal(pipe, empty, 'C3:WON').qualified).toBe(true); // продажа — по семантике
  });

  it('отмечен этап, которого больше нет в воронке — квала нет, а не «всё подряд»', () => {
    const stale: SavedStageConfig = { pipelineId: '3', qualifiedStatusIds: ['C3:УДАЛЁННЫЙ'], wonStatusId: null, lossStatusId: null };
    expect(classifyDeal(pipe, stale, 'C3:EXECUTING').qualified).toBe(false);
  });

  it('незнакомая сделка (этапа нет в воронке) — не квал', () => {
    expect(qual('C3:ЧУЖОЙ_ЭТАП')).toBe(false);
  });
});

// Владелец выбирает этап, с которого сделка считается продажей. Причина: семантика CRM ловит только
// финальный C3:WON, куда сделки почти не переводят — за 1–17 июля у Радара 233 заявки и РОВНО
// 0 продаж, при живых деньгах на «Оплачено» (200) и «Отправлено КП» (7 сделок на 6.2 млн ₸).
describe('classifyDeal — порог ПРОДАЖИ «этап и дальше»', () => {
  const sale = (saleStatusId: string | null, statusId: string) =>
    classifyDeal(pipe, { ...cfg, saleStatusId }, statusId);

  it('«Оплачено» как порог — продажа (главный кейс, ради него всё)', () => {
    expect(sale('C3:UC_H3LQUN', 'C3:UC_H3LQUN').won).toBe(true);
  });

  it('этапы ДАЛЬШЕ порога — тоже продажа', () => {
    expect(sale('C3:UC_H3LQUN', 'C3:UC_KGE9YN').won).toBe(true); // Составление заявки (210)
    expect(sale('C3:UC_H3LQUN', 'C3:WON').won).toBe(true);       // Сделка успешна (220)
  });

  it('ПРОВАЛ не продажа, хотя по sort он ДАЛЬШЕ порога — главная ловушка', () => {
    // C3:LOSE sort=230 > «Оплачено» 200. Без !isLoss порог сделал бы провал продажей И квалом.
    expect(sale('C3:UC_H3LQUN', 'C3:LOSE')).toEqual({ qualified: false, won: false, loss: true });
    expect(sale('C3:UC_H3LQUN', 'C3:UC_2MN730')).toEqual({ qualified: false, won: false, loss: true });
  });

  it('этапы ДО порога — не продажа, но квал (он ниже по воронке)', () => {
    const v = sale('C3:UC_H3LQUN', 'C3:EXECUTING'); // Отправлено КП (120)
    expect(v.won).toBe(false);
    expect(v.qualified).toBe(true);
  });

  it('продажа ⊂ квал — даже если порог продажи задан РАНЬШЕ квала (кривой конфиг)', () => {
    const v = classifyDeal(pipe, { ...cfg, saleStatusId: 'C3:NEW' }, 'C3:UC_G68LPX'); // Недозвон (60)
    expect(v.won).toBe(true);
    expect(v.qualified).toBe(true); // won ⊂ qualified держится конструкцией
  });

  it('порог НЕ задан — падаем на семантику CRM, поведение как раньше', () => {
    expect(sale(null, 'C3:WON').won).toBe(true);          // семантика
    expect(sale(null, 'C3:UC_H3LQUN').won).toBe(false);   // «Оплачено» продажей не считается
  });

  it('порог указывает на пропавший этап — падаем на семантику, а не «всё продажа»', () => {
    expect(sale('C3:УДАЛЁННЫЙ', 'C3:UC_H3LQUN').won).toBe(false);
    expect(sale('C3:УДАЛЁННЫЙ', 'C3:WON').won).toBe(true);
  });
});

// «Был квал — значит квал» (правило заказчика, amo-qual.ts:2-4). Реклама привела качественный лид;
// то, что менеджер потом закрыл сделку отказом, качества лида не отменяет. У Bitrix этого правила
// не было: замер по Радару — из 330 отказов 14 доходили до встречи, то есть 20 квалов на экране
// против 34 фактических.
describe('classifyDeal — исторический квал (everQual)', () => {
  it('сделка в ОТКАЗЕ, но доходившая до квала — квал', () => {
    const v = classifyDeal(pipe, cfg, 'C3:LOSE', true);
    expect(v.qualified).toBe(true);
    expect(v.loss).toBe(true);   // отказ остаётся отказом
    expect(v.won).toBe(false);   // но продажей не становится
  });

  it('сделка в отказе, НЕ доходившая до квала — не квал', () => {
    expect(classifyDeal(pipe, cfg, 'C3:LOSE', false).qualified).toBe(false);
  });

  it('сделка в начале воронки, но уже побывавшая на встрече (вернули назад) — квал', () => {
    // Реальный сценарий: встречу назначили, потом откатили на «Недозвон». Лид был качественным.
    expect(classifyDeal(pipe, cfg, 'C3:UC_G68LPX', true).qualified).toBe(true);
  });

  it('без истории поведение прежнее — флаг по умолчанию false', () => {
    expect(classifyDeal(pipe, cfg, 'C3:LOSE').qualified).toBe(false);
    expect(classifyDeal(pipe, cfg, 'C3:NEW').qualified).toBe(false);
    expect(classifyDeal(pipe, cfg, 'C3:EXECUTING').qualified).toBe(true); // по текущему этапу
  });
});

describe('совместимость со старыми развёрнутыми списками', () => {
  // Автоподсказка (suggestMapping) писала в конфиг СРАЗУ все этапы от порога и дальше.
  // Порог по минимальному sort обязан давать на таком списке тот же ответ, что и раньше.
  it('развёрнутый список даёт тот же вердикт, что и одна галочка на пороге', () => {
    const expanded: SavedStageConfig = {
      pipelineId: '3',
      qualifiedStatusIds: ['C3:UC_28OJZJ', 'C3:PREPAYMENT_INVOICE', 'C3:EXECUTING', 'C3:UC_HKNV2N', 'C3:UC_H3LQUN'],
      wonStatusId: null,
      lossStatusId: null,
    };
    for (const s of pipe.statuses) {
      expect(classifyDeal(pipe, expanded, s.id)).toEqual(classifyDeal(pipe, cfg, s.id));
    }
  });

  it('автоподсказка находит «встречу» порогом и разворачивает до конца', () => {
    const m = suggestMapping(pipe);
    expect(m.qualifiedStatusIds).toContain('C3:UC_28OJZJ');
    expect(m.qualifiedStatusIds).toContain('C3:UC_H3LQUN'); // «Оплачено» — дальше порога
    expect(m.qualifiedStatusIds).not.toContain('C3:NEW');
    expect(m.wonStatusId).toBe('C3:WON');
    expect(m.lossStatusId).toBe('C3:LOSE');
  });
});
