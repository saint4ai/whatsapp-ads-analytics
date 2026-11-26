import { describe, it, expect } from 'vitest';
import { renderReport } from './report-render.ts';
import type { ReportData, ReportWindow } from './report-data.ts';

const win: ReportWindow = {
  kind: 'daily',
  fromStr: '2026-07-08',
  toStr: '2026-07-08',
  start: new Date('2026-07-07T19:00:00Z'),
  end: new Date('2026-07-08T19:00:00Z'),
};

const base: ReportData = {
  total: 130, qualified: 19, qualPct: 15, sales: 0, inWork: 58, notReachedQual: 53,
  channels: [
    { key: 'whatsapp', label: 'WhatsApp-реклама', leads: 49, quals: 10, pct: 20 },
    { key: 'facebook', label: 'Facebook-сайт', leads: 29, quals: 4, pct: 14 },
    { key: 'untagged', label: 'Прочие (без метки)', leads: 49, quals: 5, pct: 10 },
    { key: 'tiktok', label: 'TikTok', leads: 3, quals: 0, pct: 0 },
  ],
  topAds: [{ name: 'стат1', quals: 4, url: 'https://facebook.com/x/posts/1' }],
  trend: { leadsDeltaPct: 11, qualPctPrev: 9, qualPctCur: 15 },
  spendKzt: 277377, cplLead: 2134, cplQual: 14599, crmStale: false,
};

describe('renderReport — шаблон отчёта (фиксированный текст + подстановка)', () => {
  it('собирает все блоки с подставленными цифрами', () => {
    const s = renderReport('Orb Academy', win, base);
    expect(s).toContain('Лиды за 8 июля');
    expect(s).toContain('Пришло 130 · квал 19 (15%) · продаж 0');
    expect(s).toContain('В работе 58 · не дошли до квала 53');
    expect(s).toContain('• WhatsApp-реклама: 49 → 10 → 20%');
    expect(s).toContain('Заявки увеличились на 11%');
    expect(s).toContain('квалы ↑ с 9% до 15%');
    // деньги форматируются через toLocaleString('ru-RU') — там НЕРАЗРЫВНЫЙ пробел, не обычный
    expect(s).toContain(`расход ${(277377).toLocaleString('ru-RU')} ₸`);
    expect(s).toContain(`заявка ${(2134).toLocaleString('ru-RU')} ₸`);
    expect(s).toContain(`квал ${(14599).toLocaleString('ru-RU')} ₸`);
  });

  it('имя объявления кликабельно — ссылка вшита в adName', () => {
    const s = renderReport('Orb Academy', win, base);
    expect(s).toContain('<a href="https://facebook.com/x/posts/1">стат1</a> — 4 квал');
  });

  it('падение заявок пишем «снизились», а не отрицательным процентом', () => {
    const s = renderReport('Orb Academy', win, { ...base, trend: { leadsDeltaPct: -12, qualPctPrev: 15, qualPctCur: 9 } });
    expect(s).toContain('Заявки снизились на 12%');
    expect(s).toContain('квалы ↓ с 15% до 9%');
    expect(s).not.toContain('-12');
  });

  // РЕГРЕССИЯ: при 403-бане amoCRM квалы не обновляются. Показывать «Квалы: 0» нельзя —
  // клиент прочитает это как провал рекламы. Нужен честный баннер.
  it('amoCRM недоступна → баннер вместо мнимых нулей', () => {
    const s = renderReport('Orb Academy', win, { ...base, crmStale: true });
    expect(s).toContain('Синхронизация с amoCRM временно недоступна');
  });

  it('нет топ-объявлений (0 квалов) → блок не рендерится пустым', () => {
    const s = renderReport('Orb Academy', win, { ...base, topAds: [] });
    expect(s).not.toContain('Объявления, что дают квал');
  });

  it('нет данных за прошлый период → блок тренда не рендерится', () => {
    const s = renderReport('Orb Academy', win, { ...base, trend: null });
    expect(s).not.toContain('По сравнению с');
  });

  it('спецсимволы в имени объявления экранируются (не ломают HTML Telegram)', () => {
    const s = renderReport('Orb Academy', win, {
      ...base, topAds: [{ name: 'стат <b>&1</b>', quals: 2, url: null }],
    });
    expect(s).toContain('стат &lt;b&gt;&amp;1&lt;/b&gt;');
  });
});

// Салон (Altegio, решение владельца 18.10.2026): отчёт говорит «записались / пришли», без amo.
// РЕГРЕССИЯ: бот прислал бы Luma «Пришло 0 · квал 0 · продаж 0» при расходе 47 997 ₸.
describe('renderReport — салон (Altegio)', () => {
  const salon: ReportData = {
    ...base, total: 25, qualified: 2, qualPct: 8, sales: 1, inWork: 23, notReachedQual: 0,
    topAds: [{ name: 'Маникюр 7 990', quals: 2, url: null }],
    trend: { leadsDeltaPct: 12, qualPctPrev: 5, qualPctCur: 8 },
    spendKzt: 47997, cplLead: 1920, cplQual: 23999,
    salon: { awaiting: 1, noShow: 0, cancelled: 0, visits: 1, revenue: 49990 },
  };
  const plain = (t: string) => t.replace(/<[^>]+>/g, '').replace(/[\u00a0\u202f]/g, ' '); // неразрывные пробелы toLocaleString → обычные
  const weekWin: ReportWindow = { ...win, kind: 'weekly', fromStr: '2026-07-01', toStr: '2026-07-07' };

  it('воронка и деньги: точные строки; ни квалов, ни amoCRM, ни каналов', () => {
    const s = plain(renderReport('Luma', win, salon));
    const lines = s.split('\n');
    expect(lines[0]).toBe('📊 Luma · 8 июля');
    expect(lines[1]).toBe('💸 47 997 ₸ → 25 заявок → 2 записались → 1 пришёл');
    expect(lines[2]).toBe('💰 Выручка 49 990 ₸ · заявка 1 920 ₸ · запись 23 999 ₸');
    expect(lines[3]).toBe('⏳ Ждут визита 1');
    expect(s).not.toMatch(/квал|amoCRM|По каналам/i);
    expect(s).not.toContain('Аналитика с'); // окно 08.07 — оговорки нет, даты начала нет
  });

  it('склонения: заявка/заявки/заявок и записался/записались, пришёл/пришли', () => {
    const line = (n: number, q: number, v: number) =>
      plain(renderReport('Luma', win, { ...salon, total: n, qualified: q, sales: v })).split('\n')[1];
    expect(line(1, 1, 1)).toMatch(/→ 1 заявка → 1 записался → 1 пришёл$/);
    expect(line(2, 2, 2)).toMatch(/→ 2 заявки → 2 записались → 2 пришли$/);
    expect(line(5, 5, 5)).toMatch(/→ 5 заявок → 5 записались → 5 пришли$/);
    expect(line(11, 11, 11)).toMatch(/→ 11 заявок → 11 записались → 11 пришли$/);
    expect(line(21, 21, 21)).toMatch(/→ 21 заявка → 21 записался → 21 пришёл$/);
  });

  it('нет записей → часть «запись …» не печатается', () => {
    const s = plain(renderReport('Luma', win, { ...salon, qualified: 0, cplQual: 0 }));
    expect(s).toContain('💰 Выручка 49 990 ₸ · заявка 1 920 ₸\n');
    expect(s).not.toContain('запись 0');
  });

  it('строка ⏳: только ненулевые части; при нулях строки нет', () => {
    const w = (salonPart: Partial<NonNullable<ReportData['salon']>>) =>
      plain(renderReport('Luma', win, { ...salon, salon: { ...salon.salon!, ...salonPart } }));
    expect(w({ awaiting: 3, noShow: 2, cancelled: 1 })).toContain('⏳ Ждут визита 3 · не пришли 2 · отменили 1');
    expect(w({ awaiting: 0, noShow: 2, cancelled: 0 })).toContain('⏳ Не пришли 2');
    expect(w({ awaiting: 0 })).not.toContain('⏳');
  });

  it('daily: одно лучшее объявление без заголовка; блоки разделены одной пустой строкой', () => {
    const s = plain(renderReport('Luma', win, { ...salon, topAds: [
      { name: 'Маникюр 7 990', quals: 2, url: null }, { name: 'Брови', quals: 1, url: null },
    ] }));
    expect(s).toContain('\n\n🏆 Маникюр 7 990 — 2 записи\n\n📈 ');
    expect(s).not.toContain('Лучшие объявления');
    expect(s).not.toContain('Брови');
    expect(s).not.toMatch(/\n\n\n/);
  });

  it('weekly: заголовок «Лучшие объявления», нумерация, склонение, ссылка и экранирование', () => {
    const s = renderReport('Luma', weekWin, { ...salon, topAds: [
      { name: 'Маникюр', quals: 5, url: 'https://facebook.com/x/posts/1' },
      { name: 'Брови <i>', quals: 1, url: null },
      { name: 'Ресницы', quals: 2, url: null },
      { name: 'Четвёртое', quals: 1, url: null },
    ] });
    // «Лучшие» = по числу записей (после склейки одинаковых названий список пересортирован)
    expect(s).toContain('🏆 <b>Лучшие объявления</b>\n1. <a href="https://facebook.com/x/posts/1">Маникюр</a> — 5 записей\n2. Ресницы — 2 записи\n3. Брови &lt;i&gt; — 1 запись');
    expect(s).not.toContain('Четвёртое');
  });

  it('тенант экранируется в шапке', () => {
    expect(renderReport('A<b>&Co', win, salon)).toContain('📊 <b>A&lt;b&gt;&amp;Co · 8 июля</b>');
  });

  it('тренд со знаком: +12%, −19% (U+2212), 0% без знака; нет тренда — нет строки', () => {
    const t = (leadsDeltaPct: number, w = weekWin) =>
      plain(renderReport('Luma', w, { ...salon, trend: { leadsDeltaPct, qualPctPrev: 4, qualPctCur: 9 } }));
    expect(t(12)).toContain('📈 К прошлой неделе: заявки +12% · запись 4% → 9%');
    expect(t(-19)).toContain('заявки \u221219%');
    expect(t(0)).toContain('заявки 0% ·');
    expect(t(5, { ...weekWin, kind: 'monthly' })).toContain('📈 К прошлому месяцу:');
    expect(renderReport('Luma', win, { ...salon, trend: null })).not.toContain('📈');
  });

  it('окно раньше начала аналитики — оговорка в шапке', () => {
    const s = renderReport('Luma', { ...win, kind: 'weekly', fromStr: '2026-10-12', toStr: '2026-10-18' }, { ...salon, analyticsSince: '2026-10-15' });
    expect(s).toContain('Аналитика с 15.10.2026: данные до этой даты неполные.');
  });
});

describe('renderReport — салон: топ объявлений', () => {
  // РЕГРЕССИЯ (превью Luma 19.10): две копии «Окрашивание 39 тыс 3» стояли в топе двумя строками.
  it('одинаковые названия склеиваются, записи суммируются', () => {
    const d: ReportData = { ...base, total: 10, qualified: 6, qualPct: 60, sales: 1, inWork: 4, notReachedQual: 0, trend: null,
      topAds: [{ name: 'Story', quals: 3, url: null }, { name: 'Окрашивание 39 тыс 3', quals: 3, url: null }, { name: 'Окрашивание 39 тыс 3', quals: 2, url: null }],
      salon: { awaiting: 0, noShow: 0, cancelled: 0, visits: 1, revenue: 1000 } };
    const s = renderReport('Luma', { ...win, kind: 'weekly' }, d);
    expect(s).toContain('1. Окрашивание 39 тыс 3 — 5 записей');
    expect(s).toContain('2. Story — 3 записи');
    expect(s.match(/Окрашивание 39 тыс 3/g)).toHaveLength(1);
  });
});
