// Этап 2 ночного ассистента — окошки из Altegio (только GET): таблица соответствия Luma, категории мастеров по
// специализации, запросы с service_ids, первый день не раньше 11:00, нужный день первым, кеш ≤5 мин, бюджет
// запросов, отбор 2 времён на мастера, проверка «время только из списка», тексты выбора, «окошко ещё свободно».

import { describe, it, expect, beforeEach } from 'vitest';
import {
  categoryOf, choiceReply, mentionedOffers, dayLabel, findSlots, pickOffers, resetSlotsCache, setSlotsIo, slotsMapFor, slotsTool, stillFree, strayTimes, toolResultText,
  type Offer,
} from './night-slots.ts';

const map = slotsMapFor('luma')!;
const NOW = new Date('2026-11-06T23:20:00+05:00');   // ночь 6→7, утро — 7-е (сб)
const calls: Array<{ path: string; query: any }> = [];
let times: Record<string, string[]> = {};
let fail = false;
const STAFF: Record<number, any[]> = {
  700001: [
    { id: 1, name: 'Жанар Ж', specialization: 'ТОП Мастер', bookable: true },
    { id: 2, name: 'Гаухар', specialization: 'ВИП Мастер', bookable: true },
    { id: 3, name: 'Нурия', specialization: 'Мастер', bookable: true },
    { id: 4, name: 'Мадина', specialization: 'Nail Master', bookable: true },
    { id: 5, name: 'Тореби', specialization: 'ВИП Мастер', bookable: false },
  ],
  700002: [{ id: 11, name: 'Томирис', specialization: 'Топ Мастер', bookable: true }],
};
beforeEach(() => {
  resetSlotsCache(); calls.length = 0; fail = false;
  times = {
    '1|2026-11-07': ['10:00', '10:30', '11:00', '11:30', '15:00'],
    '1|2026-11-08': ['12:00'],
    '2|2026-11-07': ['16:00'],
    '3|2026-11-07': ['11:00', '17:30'],
    '11|2026-11-07': ['15:30', '18:30'],
  };
  setSlotsIo({
    get: async (path: string, query: any) => {
      calls.push({ path, query });
      if (fail) throw new Error('Altegio 503');
      const m = path.match(/^\/book_staff\/(\d+)$/);
      if (m) return STAFF[Number(m[1])] as any;
      const t = path.match(/^\/book_times\/\d+\/(\d+)\/(\d{4}-\d{2}-\d{2})$/);
      if (t) return (times[`${t[1]}|${t[2]}`] ?? []).map((x) => ({ time: x, seance_length: 19800, datetime: `${t[2]}T${x}:00+05:00` })) as any;
      throw new Error('unexpected ' + path);
    },
  });
});

describe('таблица соответствия Luma', () => {
  it('два филиала, три категории, услуги плейбука с id Altegio', () => {
    expect(map.locations.map((l) => l.id)).toEqual([700001, 700002]);
    expect(map.services.find((s) => s.key === 'complex')!.ids).toEqual([11885647]);
    expect(categoryOf(map, 'ТОП Мастер')).toBe('top');
    expect(categoryOf(map, 'Топ  Мастер')).toBe('top');
    expect(categoryOf(map, 'ВИП Мастер')).toBe('vip');
    expect(categoryOf(map, 'Начинающий мастер')).toBe('master');
    expect(categoryOf(map, 'Nail Master')).toBeNull();
  });
  it('инструмент: строгая схема с перечислениями из таблицы', () => {
    const t = slotsTool(map);
    expect(t.strict).toBe(true);
    expect(t.input_schema.properties.service.enum).toContain('complex');
    expect(t.input_schema.properties.location.enum).toEqual(['nova', 'satpaeva', 'any']);
  });
});

describe('поиск окошек (только GET)', () => {
  it('услуга передаётся service_ids; только нужная категория; первый день не раньше 11:00; ранние первыми', async () => {
    const o = await findSlots(map, { service: 'complex', location: 'nova', category: 'top', day: 'any', part: 'any' }, NOW);
    expect(calls.every((c) => c.query['service_ids[]'] === 11885647)).toBe(true);
    expect(calls.every((c) => /^\/book_(staff|times)\//.test(c.path))).toBe(true);
    expect(o.every((x) => x.staff === 'Жанар Ж' && x.category === 'top' && x.location === "ЖК Nova")).toBe(true);
    expect(o.map((x) => `${x.date} ${x.time}`)).toEqual(['2026-11-07 11:00', '2026-11-07 15:00', '2026-11-08 12:00']);
    expect(o[0].minutes).toBe(330);
  });
  it('категория any: мастера всех категорий, кроме не своей специализации и неактивных', async () => {
    const o = await findSlots(map, { service: 'complex', location: 'nova', category: 'any', day: 'tomorrow', part: 'any' }, NOW);
    const staff = new Set(o.map((x) => x.staff));
    expect(staff).toEqual(new Set(['Жанар Ж', 'Гаухар', 'Нурия']));
    expect(calls.some((c) => c.path.includes('/4/') || c.path.includes('/5/'))).toBe(false);
  });
  it('время суток и филиал any', async () => {
    const o = await findSlots(map, { service: 'complex', location: 'any', category: 'top', day: 'tomorrow', part: 'evening' }, NOW);
    expect(o.map((x) => `${x.staff} ${x.time}`)).toEqual(['Томирис 18:30']);
  });
  it('кеш ≤5 мин: повтор без запросов; через 6 мин — снова в Altegio', async () => {
    const req = { service: 'complex', location: 'nova', category: 'top', day: 'any', part: 'any' } as const;
    await findSlots(map, req, NOW);
    const n = calls.length;
    await findSlots(map, req, new Date(NOW.getTime() + 4 * 60_000));
    expect(calls.length).toBe(n);
    await findSlots(map, req, new Date(NOW.getTime() + 6 * 60_000));
    expect(calls.length).toBe(2 * n);
  });
  it('бюджет запросов на вызов соблюдается (лимит Altegio)', async () => {
    await findSlots(map, { service: 'complex', location: 'any', category: 'any', day: 'any', part: 'any' }, NOW, { maxCalls: 5 });
    expect(calls.length).toBeLessThanOrEqual(5);
  });
  it('Altegio недоступен — ошибка наверх (ассистент ответит как в этапе 1)', async () => {
    fail = true;
    await expect(findSlots(map, { service: 'complex', location: 'nova', category: 'top', day: 'any', part: 'any' }, NOW)).rejects.toThrow('503');
  });
  it('по 2 времени на мастера, разнесённые ≥3 ч, не больше 6', () => {
    const mk = (staffId: number, time: string): Offer => ({ date: '2026-11-07', time, staffId, staff: `S${staffId}`, category: 'top', locId: 1, location: 'L', service: 'x', serviceId: 1, minutes: 60 });
    const all = [1, 2, 3, 4].flatMap((s) => ['11:00', '11:30', '12:00', '15:00', '16:00'].map((t) => mk(s, t)));
    const p = pickOffers(all, ['2026-11-07']);
    expect(p).toHaveLength(6);
    expect(p.slice(0, 2).map((x) => x.time)).toEqual(['11:00', '15:00']);
  });
});

describe('тексты и проверки', () => {
  const offer: Offer = { date: '2026-11-07', time: '11:00', staffId: 1, staff: 'Жанар Ж', category: 'top', locId: 700001, location: "ЖК Nova", service: 'Сложное окрашивание', serviceId: 11885647, minutes: 330 };
  it('подпись дня: завтра / сегодня (после полуночи) / послезавтра', () => {
    expect(dayLabel('2026-11-07', NOW)).toBe('завтра, сб 07.11');
    expect(dayLabel('2026-11-07', new Date('2026-11-07T01:00:00+05:00'))).toBe('сегодня, сб 07.11');
    expect(dayLabel('2026-11-08', NOW, 'kk')).toBe('бүрсігүні, жс 08.11');
  });
  it('ответ инструмента — список с временем как писать клиенту; пусто — «не называй время»', () => {
    expect(toolResultText([offer], NOW)).toContain("завтра, сб 07.11 11:00 · Жанар Ж (топ-мастер) · ЖК Nova");
    expect(toolResultText([], NOW)).toContain('Не называй время');
  });
  it('время не из списка ловится; из списка и из плейбука («с 09:00») — нет', () => {
    expect(strayTimes('Завтра в 11:00 у Жанар или в 14:00?', [offer], 'Администраторы с 09:00')).toEqual(['14:00']);
    expect(strayTimes('Завтра в 11.00 у Жанар, администраторы с 09:00', [offer], 'Администраторы с 09:00')).toEqual([]);
  });
  it('выбор: текст кода (ru/kk), без «вы записаны»', () => {
    const ru = choiceReply(offer, NOW, 'ru');
    expect(ru).toBe("Записала ваше пожелание: завтра, сб 07.11 11:00, топ-мастер Жанар Ж, ЖК Nova. Утром администратор подтвердит запись и пришлёт ссылку на предоплату 🌷");
    expect(ru).not.toMatch(/вы записаны|записала вас/i);
    expect(choiceReply(offer, NOW, 'kk')).toContain('ертең');
  });
  it('названные в ответе окошки: время + имя мастера в любом падеже, без повторов', () => {
    const mk = (staffId: number, staff: string, time: string): Offer => ({ ...offer, staffId, staff, time });
    const found = [mk(1, 'Дана', '11:00'), mk(2, 'Томирис', '11:00'), mk(3, 'Нурия', '14:00'), mk(3, 'Нурия', '14:00'), mk(1, 'Дана', '14:00')];
    const m = mentionedOffers('Завтра в 11:00 у мастера Даны или в 14:00 у Нурии — какое удобнее?', found);
    expect(m.map((o) => `${o.staff} ${o.time}`)).toEqual(['Дана 11:00', 'Нурия 14:00', 'Дана 14:00']);
  });
  it('«окошко ещё свободно» — свежий GET мимо кеша; Altegio молчит — null', async () => {
    expect(await stillFree(offer, NOW)).toBe(true);
    times['1|2026-11-07'] = ['15:00'];
    expect(await stillFree(offer, NOW)).toBe(false);
    fail = true;
    expect(await stillFree(offer, NOW)).toBeNull();
  });
});
