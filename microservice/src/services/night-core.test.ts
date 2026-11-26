// Ночной ассистент, чистая логика: окно 21–09, ждём живой ответ 10 мин, замолкаем после живого ответа салона,
// не больше 4 ответов, пауза 20–60 с, только личные чаты и свежие сообщения, запреты в тексте, представление.

import { describe, it, expect } from 'vitest';
import { FALLBACK, INTRO, MAX_REPLIES, NIGHT_DEFAULTS, decide, inNight, nightKey, replyDelayMs, violations, withIntro, type NightMsg } from './night-core.ts';

const at = (d: string, hm: string) => new Date(`2026-11-${d}T${hm}:00+05:00`);
const C = (id: string, d: string, hm: string, text: string | null = 'Сколько стоит тотал блонд?', type = 'conversation'): NightMsg => ({ id, fromMe: false, type, text, timestamp: at(d, hm) });
const S = (id: string, d: string, hm: string, text = 'Здравствуйте! Тотал блонд у топ-мастера 49 990 ₸'): NightMsg => ({ id, fromMe: true, type: 'conversation', text, timestamp: at(d, hm) });
const cfg = { ...NIGHT_DEFAULTS, enabled: true };
const run = (msgs: NightMsg[], now: Date, o: { replies?: number; ours?: string[]; status?: string; isGroup?: boolean } = {}) =>
  decide({ msgs, ourIds: new Set(o.ours ?? []), ourTexts: new Set(), now, cfg, replies: o.replies ?? 0, status: o.status ?? 'active', isGroup: !!o.isGroup });
const PB = 'Сложное окрашивание: мастер 39 990 ₸, топ 49 990 ₸. Последняя запись в 18:00. Администраторы с 09:00. Бесплатная консультация. Окрашивание в один тон (акция).';

describe('окно ночи', () => {
  it('21:00–09:00 Алматы; ключ ночи — дата её начала', () => {
    expect(inNight(at('06', '21:00'), 21, 9)).toBe(true);
    expect(inNight(at('07', '08:59'), 21, 9)).toBe(true);
    expect(inNight(at('07', '09:00'), 21, 9)).toBe(false);
    expect(inNight(at('06', '20:59'), 21, 9)).toBe(false);
    expect(nightKey(at('07', '02:00'), 9)).toBe('2026-11-06');
    expect(nightKey(at('06', '23:00'), 9)).toBe('2026-11-06');
  });
  it('днём не отвечаем', () => {
    expect(run([C('c1', '06', '14:00')], at('06', '14:30'))).toMatchObject({ action: 'skip', reason: 'day' });
  });
});

describe('когда отвечать', () => {
  it('первый ответ — только если живого ответа нет 10 минут', () => {
    expect(run([C('c1', '06', '23:00')], at('06', '23:05'))).toMatchObject({ action: 'wait' });
    expect(run([C('c1', '06', '23:00')], at('06', '23:11'))).toMatchObject({ action: 'reply', first: true, lang: 'ru' });
  });
  it('казахоязычному — по-казахски', () => {
    expect(run([C('c1', '06', '23:00', 'Сәлеметсіз бе, бағасы қанша?')], at('06', '23:11'))).toMatchObject({ action: 'reply', lang: 'kk' });
  });
  it('салон (человек) ответил ночью — молчим до следующей ночи; наш ответ живым ответом не считается', () => {
    expect(run([C('c1', '06', '23:00'), S('s1', '06', '23:04')], at('06', '23:20')).action).toBe('silence');
    const ours = run([C('c1', '06', '23:00'), S('a1', '06', '23:11', 'Ассистент…'), C('c2', '06', '23:15', 'А на завтра можно?')], at('06', '23:16'), { replies: 1, ours: ['a1'] });
    expect(ours.action).toBe('reply');
    const human = run([C('c1', '06', '23:00'), S('a1', '06', '23:11', 'Ассистент…'), S('s2', '06', '23:13', 'Добрый вечер, я администратор'), C('c2', '06', '23:15', 'Ок, жду')], at('06', '23:16'), { replies: 1, ours: ['a1'] });
    expect(human.action).toBe('silence');
  });
  it('автоприветствие салона — не живой ответ', () => {
    expect(run([C('c1', '06', '23:00'), S('s1', '06', '23:00', 'Вас приветствует студия окрашивания LUMA (Люма) 🥰')], at('06', '23:11')).action).toBe('reply');
  });
  it('после нашего ответа — пауза 20–60 с; последним написали мы — ждём клиента', () => {
    const msgs = [C('c1', '06', '23:00'), S('a1', '06', '23:11', 'Ассистент…'), C('c2', '06', '23:15')];
    const d = replyDelayMs('c2');
    expect(d).toBeGreaterThanOrEqual(20_000);
    expect(d).toBeLessThanOrEqual(60_000);
    expect(run(msgs, new Date(at('06', '23:15').getTime() + d - 1000), { replies: 1, ours: ['a1'] }).action).toBe('wait');
    expect(run(msgs, new Date(at('06', '23:15').getTime() + d + 1000), { replies: 1, ours: ['a1'] }).action).toBe('reply');
    expect(run(msgs.slice(0, 2), at('06', '23:30'), { replies: 1, ours: ['a1'] }).action).toBe('skip');
  });
  it('не больше 4 ответов за ночь; передано администратору — молчим; группы и старые сообщения — нет', () => {
    expect(run([C('c1', '06', '23:00')], at('06', '23:30'), { replies: MAX_REPLIES })).toMatchObject({ action: 'skip', reason: 'limit' });
    expect(run([C('c1', '06', '23:00')], at('06', '23:30'), { status: 'handed_off' })).toMatchObject({ action: 'skip' });
    expect(run([C('c1', '06', '23:00')], at('06', '23:30'), { isGroup: true })).toMatchObject({ action: 'skip', reason: 'group' });
    expect(run([C('c1', '06', '15:00')], at('06', '23:30'))).toMatchObject({ action: 'skip', reason: 'old message' });
  });
});

describe('запреты в тексте', () => {
  it('ссылки, оплата, подтверждение записи, окошки, скидки и цены вне плейбука', () => {
    expect(violations('Оплатите по ссылке https://pay.kaspi.kz/pay/x', PB)).toEqual(expect.arrayContaining(['ссылка', 'оплата']));
    expect(violations('Записала вас на завтра', PB)).toContain('подтверждение записи');
    expect(violations('Завтра есть 12:00 и 16:30', PB)).toEqual(['время 12:00', 'время 16:30']);
    expect(violations('Скидка 20% для вас', PB)).toEqual(expect.arrayContaining(['«скидк» вне плейбука', '«%» вне плейбука']));
    expect(violations('Тотал блонд у топ-мастера 55 000 ₸', PB)).toEqual(['цена 55 000 вне плейбука']);
  });
  it('факты из плейбука — можно', () => {
    expect(violations('У топ-мастера 49 990 ₸, последняя запись в 18:00, администраторы с 09:00. Есть бесплатная консультация, в один тон по акции.', PB)).toEqual([]);
  });
});

describe('представление', () => {
  it('первый ответ — с точной фразой, повторное «я ассистент» модели срезается; дальше — без', () => {
    expect(withIntro('Здравствуйте! Я ночной ассистент студии. Пришлите фото 🌷', true, 'ru')).toBe(`Здравствуйте! ${INTRO.ru} Пришлите фото 🌷`);
    expect(withIntro('Фотосын жіберіңіз', true, 'kk')).toBe(`Сәлеметсіз бе! ${INTRO.kk} Фотосын жіберіңіз`);
    expect(withIntro('Пришлите фото', false, 'ru')).toBe('Пришлите фото');
    expect(FALLBACK.ru.startsWith(INTRO.ru)).toBe(true);
  });
});
