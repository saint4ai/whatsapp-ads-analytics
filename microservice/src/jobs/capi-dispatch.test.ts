// Ядро CAPI-диспетчера: какие события уходят по сделке в зависимости от её этапа. Это то, что
// определяет, ЧТО реально улетит в пиксель — покрываем поведенчески, чтобы владелец тестил фронт
// на зелёных тестах, а не на ручных прогонах.

import { describe, it, expect } from 'vitest';
import { stagesReachedFor, altegioCapiItems } from './capi-dispatch.ts';
import { ALTEGIO_DEFAULT_STAGE_CONFIG } from '../connectors/altegio-adapter.ts';

// Воронка «Новая 2023» (как у Карго): sort по порядку, отказ сортируется ПОСЛЕ денег.
const META = new Map<string, { pipelineId: string; sort: number; kind: string }>([
  ['C10:NEW',        { pipelineId: '10', sort: 0,  kind: 'open' }],
  ['C10:PREPARATION',{ pipelineId: '10', sort: 10, kind: 'open' }],  // Взято в работу
  ['C10:UC_22PSVZ',  { pipelineId: '10', sort: 20, kind: 'open' }],  // Качественные лиды (квал)
  ['C10:UC_HP23P4',  { pipelineId: '10', sort: 60, kind: 'open' }],  // Договор подписан
  ['C10:WON',        { pipelineId: '10', sort: 80, kind: 'won'  }],  // Полная оплата (продажа)
  ['C10:UC_8M92E6',  { pipelineId: '10', sort: 90, kind: 'loss' }],  // Не вышел на связь (отказ)
]);
const MAP = {
  'C10:PREPARATION': 'StageUpdate_vzyato_v_rabotu',
  'C10:UC_22PSVZ':   'StageUpdate_kachestvennye_lidy',
  'C10:UC_HP23P4':   'StageUpdate_dogovor_podpisan',
  'C10:WON':         'StageUpdate_polnaya_oplata',
  'C10:UC_8M92E6':   'LoseDeal',
};
const SALE = new Set(['C10:WON']);
const deal = (statusId: string, price = 0, pipelineId = '10') => ({ statusId, pipelineId, price });
const names = (r: ReturnType<typeof stagesReachedFor>) => r.map(x => x.stageId).sort();

describe('stagesReachedFor — какие этапы «достигнуты»', () => {
  it('форвардный этап: сделка на «Договор» → все пройденные форвардные, но НЕ продажа/отказ', () => {
    const r = stagesReachedFor(deal('C10:UC_HP23P4'), META, MAP, SALE);
    expect(names(r)).toEqual(['C10:PREPARATION', 'C10:UC_22PSVZ', 'C10:UC_HP23P4']);
  });

  it('сделка на «Взято в работу» → только этот этап (не дошла до квала)', () => {
    const r = stagesReachedFor(deal('C10:PREPARATION'), META, MAP, SALE);
    expect(names(r)).toEqual(['C10:PREPARATION']);
  });

  it('продажа: сделка на WON → форвардные + продажа с value=price', () => {
    const r = stagesReachedFor(deal('C10:WON', 105000), META, MAP, SALE);
    expect(names(r)).toEqual(['C10:PREPARATION', 'C10:UC_22PSVZ', 'C10:UC_HP23P4', 'C10:WON']);
    expect(r.find(x => x.stageId === 'C10:WON')!.value).toBe(105000);
    expect(r.find(x => x.stageId === 'C10:UC_22PSVZ')!.value).toBeNull(); // не продажа → без суммы
  });

  it('ОТКАЗ: сделка на «Не вышел на связь» → ТОЛЬКО отказ-событие, форвардные НЕ шлём', () => {
    const r = stagesReachedFor(deal('C10:UC_8M92E6'), META, MAP, SALE);
    expect(names(r)).toEqual(['C10:UC_8M92E6']); // не квал/договор, хотя по sort он «после» них
    expect(r[0].eventName).toBe('LoseDeal');
  });

  it('отказ засчитывается только на СВОём этапе (сделка на «Договор» не шлёт LoseDeal)', () => {
    const r = stagesReachedFor(deal('C10:UC_HP23P4'), META, MAP, SALE);
    expect(names(r)).not.toContain('C10:UC_8M92E6');
  });

  it('кросс-воронка: сделка из другой воронки → ничего (этапы карты не из её воронки)', () => {
    const r = stagesReachedFor(deal('C3:SOMETHING', 0, '3'), META, MAP, SALE);
    expect(r).toEqual([]);
  });

  it('неизвестный этап сделки → пусто', () => {
    expect(stagesReachedFor(deal('C10:GHOST'), META, MAP, SALE)).toEqual([]);
  });

  it('этап не в карте (тумблер выкл) не шлётся: «Новая заявка» не размечена', () => {
    const r = stagesReachedFor(deal('C10:UC_22PSVZ'), META, MAP, SALE);
    expect(names(r)).not.toContain('C10:NEW'); // NEW нет в MAP
  });
});

// ── Altegio: что уходит в пиксель (решение владельца 16.10.2026) ──

describe('altegioCapiItems — только записи рекламных переписок', () => {
  const ad = [
    { contactPhone: '+77011112233', firstMessageAt: new Date('2026-10-10T06:00:00Z'), ctwaClid: 'clid-1' },
  ];
  const rec = (id: number, phone: string, created: string, over: Record<string, unknown> = {}) => ({
    id, company_id: 700001, attendance: 1, create_date: created,
    client: { id: id, phone }, services: [{ cost: 20000 }], ...over,
  });

  // РЕГРЕССИЯ (ревью 16.10.2026): уходили ВСЕ записи салона с телефоном.
  it('запись постоянного клиента без рекламной переписки не уходит', () => {
    expect(altegioCapiItems([rec(1, '+77059998877', '2026-10-11T10:00:00+05:00')] as any, ad, ALTEGIO_DEFAULT_STAGE_CONFIG, null)).toEqual([]);
  });

  it('запись, созданная до первого сообщения, не уходит', () => {
    expect(altegioCapiItems([rec(2, '87011112233', '2026-10-09T10:00:00+05:00')] as any, ad, ALTEGIO_DEFAULT_STAGE_CONFIG, null)).toEqual([]);
  });

  it('запись после рекламного сообщения уходит с ctwa_clid', () => {
    const r = altegioCapiItems([rec(3, '87011112233', '2026-10-11T10:00:00+05:00')] as any, ad, ALTEGIO_DEFAULT_STAGE_CONFIG, null);
    expect(r).toMatchObject([{ id: '3', statusId: '1', ctwaClid: 'clid-1', saleBlocked: false }]);
  });

  it('критерий «требовать оплату» снимает продажу и в CAPI', () => {
    const r = altegioCapiItems([rec(4, '87011112233', '2026-10-11T10:00:00+05:00', { paid_full: 0 })] as any, ad, ALTEGIO_DEFAULT_STAGE_CONFIG, { saleRequiresPayment: true });
    expect(r[0].saleBlocked).toBe(true);
  });
});
