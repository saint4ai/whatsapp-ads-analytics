// Страница «Продажи» дашборда: скорость первого ответа, качество переписок, источники, список и переписка.
//   - рисуется на фикстуре салона (Altegio) и CRM (amoCRM), ru и kk, без «undefined» / «NaN»;
//   - слова этапов из словаря: у салона «запись / визит», у CRM «квал / продажа», «сделок» у салона нет;
//   - касание группы скорости и флага зовёт getSalesConversations с нужным фильтром; «Требуют внимания»
//     открывает список; строка открывает переписку; Esc закрывает панель;
//   - номер целиком и ссылка tel:, кнопка «Открыть в amoCRM / Bitrix24» только при https-ссылке;
//   - шим вернул null на первом запросе: пункта меню нет, страница скрыта; после успеха — ошибка и «Повторить».
// Каркас (vm-песочница, fetch-фейк, минимальный DOM) — из dashboard-crm-render.test.ts.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(resolve(here, '../public/dashboard.html'), 'utf8');

const STAGE_SALON = { qualified: 'Записались', closed: 'Пришли' };
const STAGE_CRM = { qualified: 'Квалифицированы', closed: 'Продажи' };
const conv = (conversations: number, qualified: number, closed: number) => ({
  conversations, qualified, closed,
  qualifiedRate: conversations ? Math.round(qualified / conversations * 1000) / 1000 : null,
  closedRate: conversations ? Math.round(closed / conversations * 1000) / 1000 : null,
  lowData: conversations < 10,
});
const block = (total: number, median: number | null) => ({
  total, answered: total - 1, unanswered: 1, unansweredShare: 0.1, pending: 0, medianMin: median, p90Min: 90, over15MinShare: 0.4, over60MinShare: 0.2,
});
const pair = (total: number, median: number | null) => ({ calendar: block(total, median), workHours: block(total, median) });

/** Сводка в формате salesSummary() сервера. over60 — сколько переписок в группе «позже часа» (меньше 10 — мало данных). */
function summary(crmType: string, over60 = 11, total = 40, organicLow = false, site = 12) {
  return {
    period: { from: '2026-09-23', to: '2026-10-23', timezone: 'Asia/Almaty (UTC+5)' }, clock: 'work', workHours: { start: '09:00', end: '21:00' },
    crmType, stageLabels: crmType === 'altegio' ? STAGE_SALON : STAGE_CRM, truncated: false,
    totals: { conversations: total, withIncoming: total, qualified: 17, outcomes: { closed: 10, open: 27, lost: 3 }, revenue: { KZT: 306000 }, pending: 1 },
    sources: [
      { source: 'ad', share: 0.6, ...conv(24, 9, 4), revenue: { KZT: 92500 } },
      { source: 'site', share: site ? Math.round(site / total * 1000) / 1000 : 0, ...conv(site, site > 9 ? 2 : 0, 1), revenue: { KZT: 24000 } },
      { source: 'organic', share: 0.3, ...(organicLow ? conv(4, 1, 1) : conv(12, 5, 4)), revenue: { KZT: 118500 } },
      { source: 'other', share: 0.1, ...conv(4, 1, 1), revenue: { KZT: 41000 } },
    ],
    speed: {
      period: {}, workHours: { start: '09:00', end: '21:00' }, truncated: false, excluded: { managerInitiated: 2, noIncoming: 0 },
      overall: pair(37, 12), bySource: { ad: pair(22, 15), site: pair(12, 9), organic: pair(11, 11), other: pair(4, 20) }, byDay: [],
    },
    bySpeed: [
      { bucket: 'under5', label: 'До 5 мин', ...conv(11, 6, 5) },
      { bucket: 'min5to15', label: 'От 5 до 15 мин', ...conv(7, 2, 2) },
      { bucket: 'min15to60', label: 'От 15 до 60 мин', ...conv(4, 1, 1) },
      { bucket: 'over60', label: 'Позже часа', ...conv(over60, 3, 1) },
      { bucket: 'no_reply', label: 'Без ответа', ...conv(4, 0, 0) },
    ],
    flags: ['no_reply', 'slow_15', 'slow_60', 'waiting', 'no_followup', 'no_result'].map((flag, i) => ({ flag, label: flag, conversations: i === 3 ? 0 : 4 + i, base: 37, share: i === 3 ? 0 : (4 + i) / 37 })),
  };
}

const ROW = (id: string, over: Record<string, any> = {}) => ({
  id, phone: '+77011234567', firstMessageAt: '2026-10-20T14:05:12+05:00', lastMessageAt: '2026-10-20T16:00:00+05:00', messagesCount: 6,
  source: 'ad', attributionType: 'ctwa', campaign: { id: 'c1', name: 'Маникюр 7 990' }, ad: { id: 'ad1', name: 'Видео' },
  crmUrl: 'https://demo.amocrm.ru/leads/detail/1001', status: 'new', qualified: false, outcome: 'open', speed: 'over60',
  firstResponseMin: 95, waitingMin: null, flags: ['slow_15', 'slow_60'], ...over,
});
const LIST = [
  ROW('cv1'),
  ROW('cv2', { phone: '87001112233', crmUrl: null, source: 'organic', campaign: null, ad: null, outcome: 'closed', status: 'came', flags: [] }),
  ROW('cv3', { phone: '+996555123456', crmUrl: 'http://evil.example/x', speed: 'no_reply', firstResponseMin: null, waitingMin: 300, flags: ['no_reply', 'waiting'] }),
  // Сайтовая переписка: кампании из рекламы нет (id=null), подпись — из UTM заявки; объявления нет.
  ROW('cv4', { crmUrl: null, source: 'site', campaign: { id: null, name: 'Поиск Google' }, ad: null, flags: [] }),
];
const CONVERSATION = {
  crmType: 'amocrm', clock: 'work', conversation: ROW('cv1'), flagLabels: {}, nextCursor: null,
  messages: [
    { id: 'm1', at: '2026-10-20T14:05:12+05:00', from: 'client', mediaType: 'text', text: 'Здравствуйте, мой номер +7 701 123 45 67' },
    { id: 'm2', at: '2026-10-20T15:40:00+05:00', from: 'manager', mediaType: 'text', text: 'Добрый день!' },
    { id: 'm3', at: '2026-10-20T15:41:00+05:00', from: 'client', mediaType: 'image', text: null },
  ],
};

interface Opts { crmType?: string; lang?: 'ru' | 'kk'; sales?: 'ok' | 'missing' | 'fail-after-first' | 'empty' | 'low' | 'low-organic'; site?: number; }

function json(status: number, body: any) {
  return { status, ok: status === 200, async json() { return body; }, async text() { return JSON.stringify(body); } };
}

function makeEl(id: string): any {
  const attrs: Record<string, string> = {};
  const handlers: Record<string, any[]> = {};
  const el: any = {
    id, style: {}, dataset: {}, options: [], selectedIndex: -1,
    value: '', textContent: '', title: '', hidden: false, disabled: false, checked: false,
    offsetWidth: 0, offsetHeight: 0, scrollWidth: 0, clientWidth: 0, scrollTop: 0, scrollLeft: 0,
    offsetParent: null, _html: '', _on: handlers, className: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute(k: string, v: any) { attrs[k] = String(v); },
    getAttribute(k: string) { return attrs[k] != null ? attrs[k] : null; },
    removeAttribute(k: string) { delete attrs[k]; },
    hasAttribute(k: string) { return attrs[k] != null; },
    appendChild() {}, removeChild() {}, focus() {}, blur() {},
    addEventListener(type: string, fn: any) { (handlers[type] = handlers[type] || []).push(fn); },
    removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, contains() { return false; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    scrollIntoView() {}, click() {},
  };
  Object.defineProperty(el, 'innerHTML', { get() { return el._html; }, set(v: any) { el._html = String(v); } });
  return el;
}

function runDashboard(o: Opts = {}) {
  const crmType = o.crmType || 'altegio';
  const mode = o.sales || 'ok';
  const calls: string[] = [];
  let summaryCalls = 0;
  async function stubFetch(url: string) {
    if (url.includes('/api/tenant/me')) return json(200, { tenant: { name: 'Тест', crmType, analyticsSince: '2026-10-01' } });
    if (url.includes('open.er-api.com')) return json(200, { rates: { KZT: 480 }, time_last_update_utc: 'x' });
    if (url.includes('/api/tenant/sales/')) {
      calls.push(url);
      if (mode === 'missing') return json(404, { error: 'not found' });
      if (url.includes('/sales/summary')) {
        summaryCalls++;
        if (mode === 'fail-after-first' && summaryCalls > 1) return json(500, { error: 'boom' });
        if (mode === 'empty') return json(200, summary(crmType, 11, 0));
        return json(200, summary(crmType, mode === 'low' ? 6 : 11, 40, mode === 'low-organic', o.site ?? 12));
      }
      if (url.includes('/sales/attention')) return json(200, { crmType, total: 16, items: LIST.map((r) => ({ ...r, reasons: r.flags, waitMin: 120 })) });
      if (url.includes('/sales/conversations')) return json(200, { crmType, total: LIST.length, items: LIST, nextCursor: null });
      if (url.includes('/sales/conversation/')) {
        const id = decodeURIComponent(url.split('/sales/conversation/')[1] || '').split('?')[0];
        return json(200, id === 'cv4'
          ? { ...CONVERSATION, conversation: ROW('cv4', { crmUrl: null, source: 'site', campaign: { id: null, name: 'Поиск Google' }, ad: null, flags: [] }) }
          : CONVERSATION);
      }
    }
    return { status: 404, async json() { return null; }, async text() { return ''; } };
  }
  const els: Record<string, any> = {};
  const state = { errors: [] as string[] };
  const documentStub: any = {
    documentElement: makeEl('html'), body: makeEl('body'), title: '', activeElement: null,
    getElementById(id: string) { if (!els[id]) els[id] = makeEl(id); return els[id]; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    createElement() { return makeEl('dyn'); },
    addEventListener() {}, removeEventListener() {},
  };
  const store = new Map<string, string>([['lang', o.lang || 'ru']]);
  const sandbox: any = {
    console, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, RegExp, Error,
    encodeURIComponent, decodeURIComponent, isFinite, isNaN, parseInt, parseFloat, Set, Map, Symbol,
    setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams,
    document: documentStub,
    location: { pathname: '/d/test', hash: '', search: '', reload() {} },
    history: { replaceState() {}, pushState() {} },
    navigator: { userAgent: 'vitest' },
    localStorage: { getItem: (k: string) => (store.has(k) ? store.get(k) : null), setItem: (k: string, v: string) => { store.set(k, String(v)); }, removeItem: (k: string) => { store.delete(k); } },
    MutationObserver: function () { (this as any).observe = () => {}; (this as any).disconnect = () => {}; },
    Event: function (type: string) { (this as any).type = type; },
    fetch: stubFetch,
    addEventListener() {}, removeEventListener() {}, scrollTo() {},
    matchMedia: () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  const scripts = [...PAGE.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  scripts.forEach((s, i) => {
    try { vm.runInContext(s, ctx, { filename: 'dashboard-script-' + (i + 1) }); }
    catch (e: any) { state.errors.push('script #' + (i + 1) + ': ' + ((e && e.message) || e)); }
  });
  const run = (code: string) => vm.runInContext(code, ctx);
  return { state, els, ctx, calls, run };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Клик через делегат контейнера: target.closest отвечает только переданным селекторам. */
function clickIn(els: Record<string, any>, id: string, matches: Record<string, any>) {
  const handlers = els[id]._on.click || [];
  expect(handlers.length, `делегат #${id} не зарегистрирован`).toBeGreaterThan(0);
  const target = { closest: (sel: string) => (sel in matches ? matches[sel] : null) };
  handlers.forEach((fn: any) => fn({ target }));
}
const elWith = (attrs: Record<string, string>) => ({ getAttribute: (k: string) => (attrs[k] != null ? attrs[k] : null) });
const allHtml = (els: Record<string, any>) => Object.values(els).map((e: any) => String(e._html || '') + ' ' + String(e.textContent || '')).join(' ');

async function openSales(o: Opts = {}) {
  const t = runDashboard(o);
  await sleep(150);
  t.run('showPage("sales")');
  await sleep(150);
  return t;
}

describe('страница «Продажи»: рисуется на салоне и CRM, ru и kk', () => {
  const cases: Array<[string, string, 'ru' | 'kk']> = [
    ['салон', 'altegio', 'ru'], ['салон', 'altegio', 'kk'], ['CRM (amo)', 'amocrm', 'ru'], ['CRM (amo)', 'amocrm', 'kk'], ['CRM (Bitrix)', 'bitrix24', 'ru'],
  ];
  it.each(cases)('%s, %s, %s: все пять блоков, без «undefined» и «NaN»', async (_n, crmType, lang) => {
    const { state, els } = await openSales({ crmType, lang });
    expect(state.errors, state.errors.join(' | ')).toEqual([]);
    expect(els.slBody.hidden).toBe(false);
    for (const id of ['slHero', 'slSpeed', 'slAttn', 'slFlags', 'slSrc']) expect(els[id]._html.length, id).toBeGreaterThan(50);
    const text = allHtml(els);
    for (const bad of ['undefined', 'NaN', 'Infinity', 'null']) expect(text, `«${bad}» на экране`).not.toContain(bad);
  });

  it('главный вывод: «до 5 минут → 55%, позже часа → 9,1%», столбики идут по порядку скорости', async () => {
    const { els } = await openSales({ crmType: 'altegio' });
    const hero = els.slHero._html;
    expect(hero).toContain('Ответили за 5 минут:');
    expect(hero).toContain('дошли до визита');
    expect(hero).toContain('Ответили позже часа:');
    expect(hero).toContain('<b class="sl-n">46%</b>');   // 5 из 11 = 45,5%
    expect(hero).toContain('<b class="sl-n">9,1%</b>');  // 1 из 11
    const order = [...hero.matchAll(/data-speed="(\w+)"/g)].map((m: any) => m[1]);
    expect(order).toEqual(['under5', 'min5to15', 'min15to60', 'over60', 'no_reply']);
    expect(hero).toContain('Чем быстрее первый ответ, тем чаще клиент доходит до визита');
    // группы с мало данных (7, 4, 4 переписок): подпись есть, у «Позже часа» (11) её нет
    expect((hero.match(/мало данных/g) || []).length).toBe(3);
  });

  it('мало данных в группе «позже часа»: вывода нет, вместо него объяснение; столбики на месте', async () => {
    const { els } = await openSales({ crmType: 'altegio', sales: 'low' });
    expect(els.slHero._html).not.toContain('sl-n');
    expect(els.slHero._html).toContain('мало переписок');
    expect(els.slHero._html).toContain('data-speed="under5"');
  });

  it('слова словаря: у салона «запись / визит», у CRM «квал / продажа», «сделок» у салона нет', async () => {
    const salon = await openSales({ crmType: 'altegio' });
    const s = allHtml({ a: salon.els.slHero, b: salon.els.slFlags, c: salon.els.slSrc });
    expect(s).toContain('Записались');
    expect(s).toContain('Пришли');
    expect(s).toContain('до визита');
    expect(s).toContain('без записи и визита');
    expect(s.toLowerCase()).not.toContain('сделк');
    expect(s).not.toContain('Квалы');
    const crm = await openSales({ crmType: 'amocrm' });
    const c = allHtml({ a: crm.els.slHero, b: crm.els.slFlags, c: crm.els.slSrc });
    expect(c).toContain('Квалы');
    expect(c).toContain('Продажи');
    expect(c).toContain('до продажи');
    expect(c).toContain('без квала и продажи');
    expect(c).not.toContain('Записались');
    expect(c).not.toContain('визит');
    expect(c.toLowerCase()).not.toContain('сделк');
  });

  it('kk: подпись вывода и слова словаря на казахском', async () => {
    const salon = await openSales({ crmType: 'altegio', lang: 'kk' });
    expect(salon.els.slHero._html).toContain('келуге жетті');
    expect(salon.els.slSrc._html).toContain('Жазылды');
    expect(salon.els.slSrc._html).toContain('Келді');
    const crm = await openSales({ crmType: 'amocrm', lang: 'kk' });
    expect(crm.els.slHero._html).toContain('сатып алуға жетті');
    expect(crm.els.slSrc._html).toContain('Квалдар');
    expect(crm.els.slSrc._html).toContain('Сатылымдар');
  });

  it('скорость ответа: все / реклама / органика; рабочие часы по умолчанию, запрос идёт с clock=work', async () => {
    const { els, calls } = await openSales({ crmType: 'altegio' });
    const sp = els.slSpeed._html;
    expect(sp).toContain('Типичное время ответа');
    expect(sp).not.toContain('Медиана');   // жаргон: слово владельца
    expect(sp).toContain('Реклама');
    expect(sp).toContain('Органика');
    expect(sp).toContain('12<span class="sl-u">мин</span>');
    expect(sp).not.toContain('sl-lowc');   // в фикстуре у рекламы и органики ≥ 10 переписок: колонки не бледные
    expect(calls.find((u) => u.includes('/sales/summary'))).toContain('clock=work');
  });

  it('источник с малой выборкой: колонка бледная и подписана «мало данных»', async () => {
    const { els } = await openSales({ crmType: 'altegio', sales: 'low-organic' });
    expect(els.slSpeed._html).toContain('sl-lowc');
    expect(els.slSpeed._html).toContain('sl-lowt');
    expect((els.slSrc._html.match(/sl-low/g) || []).length).toBeGreaterThan(0);
  });

  it('источник «Сайт»: строка в сводке с меткой и точкой, ru и kk', async () => {
    const ru = await openSales({ crmType: 'amocrm' });
    expect(ru.els.slSrc._html).toContain('sl-src-site');
    expect(ru.els.slSrc._html).toContain('>Сайт</span>');
    const kk = await openSales({ crmType: 'amocrm', lang: 'kk' });
    expect(kk.els.slSrc._html).toContain('sl-src-site');
    expect(kk.els.slSrc._html).toContain('>Сайт</span>');
  });

  it('сайтовых переписок нет — строки «Сайт» в сводке источников нет', async () => {
    const { els } = await openSales({ crmType: 'amocrm', site: 0 });
    expect(els.slSrc._html).not.toContain('sl-src-site');
    expect(els.slSrc._html).toContain('sl-src-ad');   // остальные источники на месте
  });

  it('переключатель времени: «Календарные» перезапрашивает сводку и «требуют внимания» с clock=calendar', async () => {
    const { els, calls, run } = await openSales({ crmType: 'altegio' });
    const before = calls.length;
    clickIn(els, 'slSec', { '.js-sl-clock': elWith({ 'data-clock': 'calendar' }) });
    await sleep(150);
    const fresh = calls.slice(before);
    expect(fresh.some((u) => u.includes('/sales/summary') && u.includes('clock=calendar'))).toBe(true);
    expect(fresh.some((u) => u.includes('/sales/attention') && u.includes('clock=calendar'))).toBe(true);
    expect(run('SL.clock')).toBe('calendar');
    expect(els.slClockC.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('список переписок и переписка', () => {
  it('касание группы скорости зовёт getSalesConversations с этим speed и открывает панель', async () => {
    const { els, calls, run } = await openSales({ crmType: 'amocrm' });
    clickIn(els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'under5' }) });
    await sleep(150);
    const url = calls.filter((u) => u.includes('/sales/conversations')).pop()!;
    expect(url).toContain('speed=under5');
    expect(url).toContain('clock=work');
    expect(url).toContain('limit=30');
    expect(run('SL.pn.open')).toBe(true);
    expect(els.slPnBody._html).toContain('Первый ответ: до 5 мин');
    expect(els.slPnBody._html).toContain('Найдено: 4');
    expect(els.slPnBody._html).toContain('js-sl-reset');
    expect((els.slPnBody._html.match(/class="sl-item"/g) || []).length).toBe(4);
  });

  it('касание флага зовёт getSalesConversations с этим flag; «Сбросить» снимает фильтр', async () => {
    const { els, calls } = await openSales({ crmType: 'amocrm' });
    clickIn(els, 'slSec', { '.js-sl-flag': elWith({ 'data-flag': 'slow_60' }) });
    await sleep(150);
    expect(calls.filter((u) => u.includes('/sales/conversations')).pop()).toContain('flag=slow_60');
    expect(els.slPnBody._html).toContain('Ответ дольше часа');
    clickIn(els, 'slPn', { '.js-sl-reset': {} });
    await sleep(150);
    const last = calls.filter((u) => u.includes('/sales/conversations')).pop()!;
    expect(last).not.toContain('flag=');
    expect(els.slPnBody._html).toContain('Все переписки');
    expect(els.slPnBody._html).not.toContain('js-sl-reset');
  });

  it('«Требуют внимания» показывает число и открывает список из /attention', async () => {
    const { els, run } = await openSales({ crmType: 'amocrm' });
    expect(els.slAttn._html).toContain('js-sl-attn');
    expect(els.slAttn._html).toContain('>16<');
    clickIn(els, 'slSec', { '.js-sl-attn': {} });
    await sleep(50);
    expect(run('SL.pn.open')).toBe(true);
    expect(els.slPnBody._html).toContain('Требуют внимания');
    expect(els.slPnBody._html).toContain('Показаны 4 из 16');
    expect((els.slPnBody._html.match(/class="sl-item"/g) || []).length).toBe(4);
    expect(els.slPnBody._html).toContain('Ждёт ответа: 2 ч');   // у переписки с «клиент ждёт» — сколько ждёт
  });

  it('строка открывает переписку: пузыри клиент / менеджер, время, медиа подписью, «Назад к списку»', async () => {
    const { els, calls, run } = await openSales({ crmType: 'amocrm' });
    clickIn(els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'over60' }) });
    await sleep(150);
    clickIn(els, 'slPn', { '.js-sl-open': elWith({ 'data-id': 'cv1' }) });
    await sleep(150);
    expect(calls.some((u) => u.includes('/sales/conversation/cv1'))).toBe(true);
    const html = els.slPnBody._html;
    expect(html).toContain('sl-m sl-m-c');
    expect(html).toContain('sl-m sl-m-m');
    expect(html).toContain('14:05');
    expect(html).toContain('Фото');                      // media без текста подписано словом
    expect(html).toContain('20 октября');
    expect(html).toContain('Первый ответ · через 1 ч 35 мин');
    expect(html).toContain('Открыть в amoCRM');
    expect(run('SL.pn.view')).toBe('conv');
    expect(els.slBack.hidden).toBe(false);
    expect(els.slPnT._html).toContain('href="tel:+77011234567"');
    clickIn(els, 'slBack', {});   // «Назад» навешан прямо на кнопку
    els.slBack._on.click.forEach((fn: any) => fn({ target: {} }));
    expect(run('SL.pn.view')).toBe('list');
    expect(els.slBack.hidden).toBe(true);
    expect((els.slPnBody._html.match(/class="sl-item"/g) || []).length).toBe(4);   // список на месте, без повторного запроса
  });

  it('Esc закрывает панель', async () => {
    const t = await openSales({ crmType: 'amocrm' });
    clickIn(t.els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'under5' }) });
    await sleep(100);
    expect(t.run('SL.pn.open')).toBe(true);
    t.run('slPnClose()');
    expect(t.run('SL.pn.open')).toBe(false);
  });

  it('номер целиком со ссылкой tel:, кнопка «Открыть в …» только при https-ссылке', async () => {
    const { els } = await openSales({ crmType: 'amocrm' });
    clickIn(els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'under5' }) });
    await sleep(150);
    const html = els.slPnBody._html;
    expect(html).toContain('<a class="sl-ph" href="tel:+77011234567">+7 701 123 45 67</a>');
    expect(html).toContain('<a class="sl-ph" href="tel:+77001112233">+7 700 111 22 33</a>');   // «8 700…» набирают как +7
    expect(html).toContain('<a class="sl-ph" href="tel:+996555123456">+996555123456</a>');
    expect(html).not.toContain('***');
    expect((html.match(/class="sl-crm"/g) || []).length).toBe(1);   // у cv2 ссылки нет, у cv3 она http: не показываем
    expect(html).toContain('href="https://demo.amocrm.ru/leads/detail/1001" target="_blank" rel="noopener"');
    expect(html).not.toContain('evil.example');
  });

  it('Bitrix24: кнопка называется «Открыть в Bitrix24»', async () => {
    const { els } = await openSales({ crmType: 'bitrix24' });
    clickIn(els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'under5' }) });
    await sleep(150);
    expect(els.slPnBody._html).toContain('Открыть в Bitrix24');
    expect(els.slPnBody._html).not.toContain('Открыть в amoCRM');
  });

  it('сайтовая переписка: метка «Сайт» и кампания заявки в строке и в карточке, кнопки объявления нет', async () => {
    const { els } = await openSales({ crmType: 'amocrm' });
    clickIn(els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'under5' }) });
    await sleep(150);
    const list = els.slPnBody._html;
    expect(list).toContain('sl-src-site');
    expect(list).toContain('Поиск Google');   // кампания из UTM заявки под меткой
    clickIn(els, 'slPn', { '.js-sl-open': elWith({ 'data-id': 'cv4' }) });
    await sleep(150);
    const card = els.slPnBody._html;
    expect(card).toContain('sl-src-site');
    expect(card).toContain('Поиск Google');
    expect(card).not.toContain('Посмотреть объявление');
  });

});

describe('состояния: загрузка, пусто, ошибка, старый сервер', () => {
  it('до ответа сервера — скелетон', async () => {
    const t = runDashboard({ crmType: 'altegio' });
    t.run('showPage("sales")');
    expect(t.els.slState._html).toContain('wk-skel');
    expect(t.els.slBody.hidden).toBe(true);
    await sleep(150);
  });

  it('за период нет переписок: одна строка о том, что поменять', async () => {
    const { els } = await openSales({ crmType: 'altegio', sales: 'empty' });
    expect(els.slState._html).toContain('За выбранный период переписок нет. Выберите период длиннее.');
    expect(els.slBody.hidden).toBe(true);
  });

  it('шим вернул null на первом запросе: пункта меню нет, страница скрыта, «Креативы» остаются в нижней панели', async () => {
    const { els, run } = runDashboard({ crmType: 'altegio', sales: 'missing' });
    await sleep(150);
    expect(run('SL.avail')).toBe(false);
    expect(els['side-sales-li'].hidden).toBe(true);
    expect(els['nav-sales-li'].hidden).toBe(true);
    expect(els['more-creo'].hidden).toBe(true);
    expect(els['nav-creo-li'].hidden).toBe(false);
    run('showPage("sales")');
    expect(run('document.body.getAttribute("data-pg")')).toBe('overview');
  });

  it('раздел есть: «Продажи» в нижней панели, «Креативы» переехали в «Ещё»', async () => {
    const { els, run } = await openSales({ crmType: 'altegio' });
    expect(run('SL.avail')).toBe(true);
    expect(els['side-sales-li'].hidden).toBe(false);
    expect(els['nav-sales-li'].hidden).toBe(false);
    expect(els['nav-creo-li'].hidden).toBe(true);
    expect(els['more-creo'].hidden).toBe(false);
    expect(run('document.body.getAttribute("data-pg")')).toBe('sales');
    expect(els.pageTitle.textContent).toBe('Продажи');
  });

  it('ошибка после успешной загрузки: причина и «Повторить»; повтор возвращает страницу', async () => {
    const { els, run, calls } = await openSales({ crmType: 'altegio', sales: 'fail-after-first' });
    expect(els.slBody.hidden).toBe(false);
    clickIn(els, 'slSec', { '.js-sl-clock': elWith({ 'data-clock': 'calendar' }) });   // второй запрос сводки падает
    await sleep(150);
    expect(run('SL.state')).toBe('err');
    expect(els.slState._html).toContain('Данные не загрузились. Проверьте интернет и нажмите «Повторить»');
    expect(els.slState._html).toContain('js-sl-retry');
    expect(els.slState._html).toContain('Повторить');
    expect(els.slBody.hidden).toBe(true);
    expect(run('SL.avail')).toBe(true);   // раздел не пропал
    expect(calls.length).toBeGreaterThan(2);
  });
});

describe('словарь: ключи sales_', () => {
  it('у каждого ключа есть ru и kk, значения не пустые', async () => {
    const { run } = runDashboard();
    const keys: string[] = JSON.parse(run('JSON.stringify(Object.keys(UI).filter(function(k){ return k.indexOf("sales_") === 0 || k === "nav_sales"; }))'));
    expect(keys.length).toBeGreaterThan(80);
    for (const k of keys) {
      const v = JSON.parse(run(`JSON.stringify(UI.${k})`));
      expect(typeof v.ru === 'string' && v.ru.trim().length > 0, `${k}: ru`).toBe(true);
      expect(typeof v.kk === 'string' && v.kk.trim().length > 0, `${k}: kk`).toBe(true);
      expect(v.ru + v.kk, `${k}: длинное тире`).not.toContain('—');
    }
  });
});

// Замечание владельца 23.10: «каждый лид, с какого объявления пришёл, и кнопка посмотреть объявление».
// Ответ /api/tenant/sales/conversations уже отдаёт campaign {id, name} и ad {id, name}.
describe.each([
  ['салон', 'altegio', 'ru', 'Посмотреть объявление'],
  ['CRM', 'amocrm', 'ru', 'Посмотреть объявление'],
  ['салон', 'altegio', 'kk', 'Жарнаманы қарау'],
  ['CRM', 'amocrm', 'kk', 'Жарнаманы қарау'],
] as const)('объявление у лида: %s, %s', (_t, crmType, lang, btnWord) => {
  const rowHtml = (run: (c: string) => any, over: Record<string, any>) => run(`slRowHtml(${JSON.stringify(ROW('cvx', over))})`) as string;

  it('в строке списка у рекламного лида — название объявления, нет объявления — название кампании', async () => {
    const { run, state } = await openSales({ crmType, lang });
    expect(state.errors, state.errors.join(' | ')).toEqual([]);
    const withAd = rowHtml(run, { ad: { id: 'ad1', name: 'Окрашивание 39 990 · видео' }, campaign: { id: 'c1', name: 'Кампания Маникюр' } });
    expect(withAd).toContain('<span class="sl-adn" title="Окрашивание 39 990 · видео">Окрашивание 39 990 · видео</span>');
    expect(withAd, 'название кампании не вытесняет название объявления').not.toContain('Кампания Маникюр');
    expect(withAd, 'дата остаётся рядом, вне обрезаемой части').toContain('<span class="sl-adt"> · 20.10, 14:05</span>');
    const noAd = rowHtml(run, { ad: null, campaign: { id: 'c1', name: 'Кампания Маникюр' } });
    expect(noAd).toContain('<span class="sl-adn" title="Кампания Маникюр">Кампания Маникюр</span>');
    const noName = rowHtml(run, { ad: { id: 'ad1', name: null }, campaign: { id: 'c1', name: 'Кампания Маникюр' } });
    expect(noName, 'у объявления нет имени — берём кампанию').toContain('>Кампания Маникюр</span>');
    const organic = rowHtml(run, { source: 'organic', ad: null, campaign: null });
    expect(organic, 'органика без изменений: только дата').toContain('<span class="sl-r2">20.10, 14:05</span>');
    expect(organic).not.toContain('sl-adn');
    // метка источника по-прежнему над названием
    expect(withAd.indexOf('sl-src')).toBeLessThan(withAd.indexOf('sl-adn'));
  });

  it('название в строке обрезается одной строкой с многоточием', () => {
    const css = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');
    expect(css).toMatch(/\.dz \.sl-r2\{[^}]*white-space:nowrap[^}]*\}/);
    expect(css).toMatch(/\.dz \.sl-adn\{[^}]*overflow:hidden;text-overflow:ellipsis[^}]*\}/);
    expect(css).toMatch(/\.dz \.sl-adt\{[^}]*flex:none[^}]*\}/);
  });

  it('в панели переписки: «Посмотреть объявление» при ad.id, открывает то же превью, что «Открыть креатив»', async () => {
    const { els, run } = await openSales({ crmType, lang });
    clickIn(els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'over60' }) });
    await sleep(150);
    clickIn(els, 'slPn', { '.js-sl-open': elWith({ 'data-id': 'cv1' }) });
    await sleep(150);
    const html = els.slPnBody._html;
    expect(html).toContain('class="sl-crm js-sl-ad" data-ad="ad1" data-adname="Видео"');
    expect(html).toContain(btnWord);
    // нажатие зовёт openCreative(adId, adName, 'fb') — тот же вход, что у «Открыть креатив» на «Кампаниях»
    run('var __cr = null; openCreative = function(a, b, c){ __cr = [a, b, c]; };');
    clickIn(els, 'slPn', { '.js-sl-ad': elWith({ 'data-ad': 'ad1', 'data-adname': 'Видео' }) });
    expect(run('JSON.stringify(__cr)')).toBe('["ad1","Видео","fb"]');
  });

  it('нет ad.id — кнопки нет: объявление пустое, без id, органика', async () => {
    const { els, run } = await openSales({ crmType, lang });
    clickIn(els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'over60' }) });
    await sleep(150);
    clickIn(els, 'slPn', { '.js-sl-open': elWith({ 'data-id': 'cv1' }) });
    await sleep(150);
    expect(els.slPnBody._html).toContain('js-sl-ad');
    for (const ad of [null, { id: null, name: 'Видео' }, { id: '', name: 'Видео' }]) {
      run(`SL.pn.conv = Object.assign({}, SL.pn.conv, { ad: ${JSON.stringify(ad)} }); slPnRender();`);
      expect(els.slPnBody._html, `ad = ${JSON.stringify(ad)}`).not.toContain('js-sl-ad');
    }
    run(`SL.pn.conv = Object.assign({}, SL.pn.conv, { source: 'organic', ad: null, campaign: null }); slPnRender();`);
    expect(els.slPnBody._html).not.toContain('js-sl-ad');
    expect(els.slPnBody._html).toContain('sl-src-organic');
  });
});
