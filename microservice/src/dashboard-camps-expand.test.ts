// Раскрытие кампании строкой (ТЗ 23.10): нажатие на строку/карточку списка раскрывает группы и
// объявления с теми же метриками buildTree, «Карточка» — отдельная кнопка и открывает панель,
// нажатие на строку её НЕ открывает. Плюс: график «Расход и выручка по кампаниям» (--s1/--s2,
// подсказка по полосе), страница «Креативы» (creoSec/data-page="creo"), отсутствие
// «undefined»/«NaN» в отрисованном. Варианты: салон и CRM, ru и kk.
//
// Каркас (vm-песочница, fetch-фейк, минимальный DOM) — из dashboard-salon-render.test.ts;
// добавлен seed языка (localStorage.lang) для kk-проверок.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(resolve(here, '../public/dashboard.html'), 'utf8');

// ── Фикстура салона (Altegio): C1 «Маникюр 7 990» → группа S1 → AD1, AD2 ──
// Группа S1: расход 36 000+24 000+20 000 = 80 000 ₸; AD1: 60 000 ₸ (две дневные строки).
const AD1 = '120210000000000001';
const AD2 = '120210000000000002';
const C1 = '120210000000000101';
const S1 = '120210000000000201';
const zero = { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 };

const SALON_FIXTURES: Record<string, any> = {
  'fb/insights': { data: [
    { ad_id: AD1, ad_name: 'Видео «до и после»', campaign_id: C1, campaign_name: 'Маникюр 7 990', adset_id: S1, adset_name: 'Алматы 25–45', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-05', spend: 75, spend_kzt: 36000, impressions: 7200, clicks: 180, actions: [] },
    { ad_id: AD1, ad_name: 'Видео «до и после»', campaign_id: C1, campaign_name: 'Маникюр 7 990', adset_id: S1, adset_name: 'Алматы 25–45', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-06', spend: 50, spend_kzt: 24000, impressions: 4800, clicks: 120, actions: [] },
    { ad_id: AD2, ad_name: 'Карусель работ', campaign_id: C1, campaign_name: 'Маникюр 7 990', adset_id: S1, adset_name: 'Алматы 25–45', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-05', spend: 41.7, spend_kzt: 20000, impressions: 5000, clicks: 80, actions: [] },
  ] },
  'funnel': { data: [] },
  'quiz-funnel': { data: {} },
  'tiktok/insights': { data: [] },
  'campaign-classes': { classes: {} },
  'tiktok-funnel': { data: {}, byAd: {} },
  'crm-leads': {
    vocab: 'salon',
    total: 16, qualified: 4, won: 2, revenue: 90000,
    bySource: { facebook: zero, whatsapp: { leads: 16, qualified: 4, notQual: 0, inWork: 0, won: 2, revenue: 90000 }, tiktok: zero, untagged: zero },
    byAd: {
      [AD1]: { leads: 12, qualified: 3, notQual: 0, inWork: 0, won: 2, revenue: 90000, source: 'whatsapp', awaiting: 0, noShow: 0, cancelled: 0, visits: 3, byBranch: {} },
      [AD2]: { leads: 4, qualified: 1, notQual: 0, inWork: 0, won: 0, revenue: 0, source: 'whatsapp', awaiting: 0, noShow: 0, cancelled: 0, visits: 0, byBranch: {} },
    },
    byAdDay: {
      [AD1]: { '2026-10-05': { leads: 8, qualified: 2 }, '2026-10-06': { leads: 4, qualified: 1 } },
      [AD2]: { '2026-10-05': { leads: 4, qualified: 1 } },
    },
    notReachedQual: 0, inWork: 0, stages: [], lostReasons: [],
    branches: [], byBranch: {},
    recordsSummary: { total: 14, adNew: 4, adRepeat: 2, organic: 6, unmatched: 2 },
  },
  'statuses': { campaigns: { [C1]: 'ACTIVE' }, adsets: {}, ads: {} },
  'accounts/health': { fb: [{ status: 1 }], tiktok: null },
};

// ── Фикстура CRM (Bitrix24): одна кампания → группа → два объявления; ROAS периода 125% ──
const BAD1 = '239100000000000001';
const BAD2 = '239100000000000002';
const BC1 = '239100000000000101';
const BS1 = '239100000000000201';
const CRM_FIXTURES: Record<string, any> = {
  'fb/insights': { data: [
    { ad_id: BAD1, ad_name: 'Rotate КП', campaign_id: BC1, campaign_name: 'Карго_Доставка', adset_id: BS1, adset_name: 'Алматы', account_id: 'act_9', account_name: 'Каб Карго', date_start: '2026-10-05', spend: 166.7, spend_kzt: 80000, impressions: 12000, clicks: 300, actions: [] },
    { ad_id: BAD2, ad_name: 'Тарифы', campaign_id: BC1, campaign_name: 'Карго_Доставка', adset_id: BS1, adset_name: 'Алматы', account_id: 'act_9', account_name: 'Каб Карго', date_start: '2026-10-05', spend: 83.3, spend_kzt: 40000, impressions: 9000, clicks: 210, actions: [] },
  ] },
  'funnel': { data: [] },
  'quiz-funnel': { data: {} },
  'tiktok/insights': { data: [] },
  'campaign-classes': { classes: {} },
  'tiktok-funnel': { data: {}, byAd: {} },
  'crm-leads': {
    total: 20, qualified: 5, won: 3, revenue: 150000,
    bySource: { facebook: { leads: 20, qualified: 5, notQual: 1, inWork: 2, won: 3, revenue: 150000 }, tiktok: zero, whatsapp: zero, untagged: zero },
    byAccount: {},
    byAd: {
      [BAD1]: { leads: 12, qualified: 3, notQual: 1, inWork: 1, won: 2, revenue: 100000, source: 'facebook' },
      [BAD2]: { leads: 8, qualified: 2, notQual: 0, inWork: 1, won: 1, revenue: 50000, source: 'facebook' },
    },
    byAdDay: {
      [BAD1]: { '2026-10-05': { leads: 12, qualified: 3 } },
      [BAD2]: { '2026-10-05': { leads: 8, qualified: 2 } },
    },
    bySourceDay: { facebook: { '2026-10-05': { leads: 20, qualified: 5 } } },
    inWork: 2, notReachedQual: 1, stages: [], lostReasons: [],
  },
  'statuses': { campaigns: { [BC1]: 'ACTIVE' }, adsets: {}, ads: {} },
  'accounts/health': { fb: [{ status: 1 }], tiktok: null },
};

function json200(body: any) {
  return { status: 200, ok: true, async json() { return body; }, async text() { return JSON.stringify(body); } };
}

function stubFor(fixtures: Record<string, any>, crmType: string) {
  return async function stubFetch(url: string) {
    if (url.includes('/api/tenant/me')) return json200({ tenant: { name: 'Тест', crmType, analyticsSince: '2026-10-01' } });
    if (url.includes('open.er-api.com')) return json200({ rates: { KZT: 480 }, time_last_update_utc: 'x' });
    for (const key of Object.keys(fixtures)) {
      if (url.includes('/api/tenant/' + key) || url.includes(key)) return json200(fixtures[key]);
    }
    return { status: 404, async json() { return null; }, async text() { return ''; } };
  };
}

function makeEl(id: string): any {
  const attrs: Record<string, string> = {};
  const handlers: Record<string, any[]> = {};
  const el: any = {
    id, style: {}, dataset: {}, options: [], selectedIndex: -1,
    value: '', textContent: '', title: '', hidden: false, disabled: false, checked: false,
    offsetWidth: 0, offsetHeight: 0, scrollWidth: 0, clientWidth: 0, scrollTop: 0, scrollLeft: 0,
    offsetParent: null, _html: '', _on: handlers,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute(k: string, v: any) { attrs[k] = String(v); },
    getAttribute(k: string) { return attrs[k] != null ? attrs[k] : null; },
    removeAttribute(k: string) { delete attrs[k]; },
    hasAttribute(k: string) { return attrs[k] != null; },
    appendChild() {}, removeChild() {}, insertBefore() {}, focus() {}, blur() {},
    addEventListener(type: string, fn: any) { (handlers[type] = handlers[type] || []).push(fn); },
    removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, contains() { return false; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    scrollIntoView() {}, click() {},
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v: any) { el._html = String(v); },
  });
  return el;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// lang — seed localStorage.lang ДО исполнения скриптов страницы (kk-проверки)
async function runDashboard(opts: { fixtures?: Record<string, any>; crmType?: string; lang?: string } = {}) {
  const fixtures = opts.fixtures || SALON_FIXTURES;
  const els: Record<string, any> = {};
  const state = { errors: [] as string[] };
  const store = new Map<string, string>();
  if (opts.lang) store.set('lang', opts.lang);
  const documentStub: any = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    title: '',
    activeElement: null,
    getElementById(id: string) { if (!els[id]) els[id] = makeEl(id); return els[id]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement(tag: string) { return makeEl('dyn-' + tag); },
    addEventListener() {}, removeEventListener() {},
  };
  const sandbox: any = {
    console, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, RegExp, Error,
    encodeURIComponent, decodeURIComponent, isFinite, isNaN, parseInt, parseFloat,
    Set, Map, Symbol,
    setTimeout, clearTimeout, setInterval, clearInterval,
    URL, URLSearchParams,
    document: documentStub,
    location: { pathname: '/d/test', reload() {} },
    history: { replaceState() {} },
    scrollTo() {},   // showPage (страницы) прокручивает вверх
    navigator: { userAgent: 'vitest' },
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k) : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    },
    MutationObserver: function () { (this as any).observe = () => {}; (this as any).disconnect = () => {}; },
    Event: function (type: string) { (this as any).type = type; },
    fetch: stubFor(fixtures, opts.crmType || 'altegio'),
    addEventListener() {}, removeEventListener() {},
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
  await sleep(50);
  return { state, els, sandbox };
}

// Клик через делегат #cmpWrap: target.closest отвечает только переданным селекторам
function clickOn(els: Record<string, any>, matches: Record<string, any>) {
  const handlers = els.cmpWrap._on.click || [];
  expect(handlers.length, 'делегат #cmpWrap не зарегистрирован').toBeGreaterThan(0);
  const target = { closest: (sel: string) => (sel in matches ? matches[sel] : null) };
  handlers.forEach((fn: any) => fn({ target }));
}
const elWith = (attrs: Record<string, string>) => ({ getAttribute: (k: string) => (attrs[k] != null ? attrs[k] : null) });

const fmtN = (n: number) => n.toLocaleString('ru-RU');

describe('раскрытие кампании строкой (салон, ru)', () => {
  it('строка раскрывает: группа со СВОИМИ метриками, под ней объявления; повторное нажатие сворачивает', async () => {
    const { state, els, sandbox } = await runDashboard();
    expect(state.errors, state.errors.join(' | ')).toEqual([]);
    expect(typeof sandbox.cmpToggleExp).toBe('function');
    // до раскрытия строк групп нет; кампания — с кнопкой «Карточка» и aria-expanded="false"
    expect(els.cmpTbl._html).not.toContain('grp-r');
    expect(els.cmpTbl._html).toContain('js-open');
    expect(els.cmpTbl._html).toContain('aria-expanded="false"');
    sandbox.cmpToggleExp('c:' + C1);
    // группа S1: своя строка с ИТОГАМИ группы (расход 80 000 ₸ — сумма двух объявлений)
    const grp = /<tr class="r plain grp-r"[\s\S]*?<\/tr>/.exec(els.cmpTbl._html);
    expect(grp, 'строка группы не отрисована').toBeTruthy();
    expect(grp![0]).toContain('Алматы 25–45');
    expect(grp![0]).toContain(fmtN(80000) + '<span class="cur">');
    // объявления — строки с миниатюрой и кнопкой «Открыть креатив»
    expect(els.cmpTbl._html).toContain('lvl-ad');
    expect(els.cmpTbl._html).toContain('go-cr');
    expect(els.cmpTbl._html).toContain('Видео «до и после»');
    expect(els.cmpTbl._html).toContain(fmtN(60000) + '<span class="cur">'); // AD1: 36 000 + 24 000
    // кампания: aria-expanded="true" (шеврон); ИТОГО раздела на месте (в фикстуре одна
    // кампания C1 → ИТОГО = 80 000, строки раскрытия на итог не влияют)
    expect(els.cmpTbl._html).toContain('aria-expanded="true"');
    expect(els.cmpTbl._html).toContain('<tr class="tot">');
    expect(els.cmpTbl._html).toContain(fmtN(80000) + '<span class="cur">');
    // повторное нажатие сворачивает
    sandbox.cmpToggleExp('c:' + C1);
    expect(els.cmpTbl._html).not.toContain('grp-r');
  });

  it('нажатие на СТРОКУ не открывает карточку, а раскрывает; кнопка «Карточка» открывает карточку', async () => {
    const { els } = await runDashboard();
    // мобильная карточка до раскрытия: кнопка «Карточка» есть, раскрытого содержимого нет
    expect(els.cmpMList._html).toContain('camp-cd');
    expect(els.cmpMList._html).toContain('js-exp');
    expect(els.cmpMList._html).not.toContain('camp-exp');
    // клик по строке (tr[data-exp]) — раскрытие, панель карточки пуста
    clickOn(els, { 'tr[data-exp]': elWith({ 'data-exp': 'c:' + C1 }) });
    expect(els.cmpTbl._html).toContain('grp-r');
    expect(els.cmpCdBody._html).toBe('');
    // клик по кнопке «Карточка» (js-open) — открывается панель, содержимое — карточка C1
    clickOn(els, { '.js-open': elWith({ 'data-open': 'c:' + C1 }) });
    expect(els.cmpCdBody._html).not.toBe('');
    expect(els.cmpCdT.textContent).toBe('Маникюр 7 990');
    // состояние раскрытия общее: мобильная карточка тоже раскрыта — группы и объявления
    expect(els.cmpMList._html).toContain('camp-exp');
    // подписанные метрики без голых сумм + кнопка «Открыть креатив»
    expect(els.cmpMList._html).toContain('Расход <b>');
    expect(els.cmpMList._html).toContain('ROAS <b>');
    expect(els.cmpMList._html).toContain('cr-b');
  });

  it('график «Расход и выручка по кампаниям»: обе серии из --s1/--s2, ROAS, подсказка по полосе', async () => {
    const { els } = await runDashboard();
    const bars = els.cmpBars._html;
    expect(bars).toContain('cmp-bars');
    expect(bars).toContain('sw-s1');
    expect(bars).toContain('sw-s2');
    expect(bars).toContain('Маникюр 7 990');
    // одна кампания с данными → «Прочих» нет; полосы кликабельны
    expect(bars).not.toContain('Прочие');
    expect(bars).toContain('js-barhit');
    expect(bars).not.toContain('cmp-btip');
    clickOn(els, { '.js-barhit': elWith({ 'data-k': 'c:' + C1 }) });
    expect(els.cmpBars._html).toContain('cmp-btip');
    expect(els.cmpBars._html).toContain('Расход <b>');
  });

  it('страница «Креативы»: секция после #sec-camps (id creoSec, data-page="creo"), карточки с метриками', async () => {
    const { els, sandbox } = await runDashboard();
    // секция смонтирована из JS: data-mnt ставит только cmpMountExtras (data-page="creo"
    // проставляется там же — песочница getElementById автосоздаёт элемент, атрибут проверяем
    // по факту монтирования, в браузере атрибут ставит та же ветка создания)
    const sec = els.creoSec;
    expect(sec).toBeTruthy();
    expect(sec.getAttribute('data-mnt')).toBe('1');
    expect(sec._html).toContain('creoGrid');
    // Регресс 23.10: без класса creo сетка .dz .creo не применялась, карточки шли одной колонкой
    expect(sec._html).toContain('id="creoGrid" class="creo"');
    expect(sec._html).toContain('js-csrt');
    const grid = els.creoGrid._html;
    expect(grid).toContain('creo-c');
    expect(grid).toContain('Видео «до и после»');
    expect(grid).toContain('Маникюр 7 990');
    // подписанные метрики карточки
    expect(grid).toContain('Расход <b>');
    expect(grid).toContain('Цена обращения');             // салон: первая ступень воронки — «обращения»
    expect(grid).toContain('ROAS <b>');
    // сортировка: кнопки роми/расход/заявки; переключение делегатом секции перерисовывает сетку
    expect(typeof sandbox.renderCreo).toBe('function');
    const creoHandlers = els.creoSec._on.click || [];
    expect(creoHandlers.length, 'делегат #creoSec не зарегистрирован').toBeGreaterThan(0);
    creoHandlers.forEach((fn: any) => fn({ target: { closest: (sel: string) => (sel === '.js-csrt' ? elWith({ 'data-k': 'spend_kzt' }) : null) } }));
    expect(els.creoGrid._html).toContain('creo-c');
    // пусто (нет расходов) — одна строка, без сетки
    sandbox.renderCreo([{ ad_id: AD1, ad_name: 'x', spend_kzt: 0, crm_leads: 0, qualified: 0 }]);
    expect(els.creoGrid._html).toContain('За этот период объявлений с расходом нет');
    expect(els.creoGrid._html).not.toContain('creo-c');
  });

  it('нигде нет «undefined» и «NaN» в отрисованном', async () => {
    const { els } = await runDashboard();
    for (const id of ['cmpTbl', 'cmpMList', 'cmpCdBody', 'cmpBars', 'creoGrid']) {
      expect(els[id]._html).not.toContain('undefined');
      expect(els[id]._html).not.toContain('NaN');
    }
  });
});

describe('раскрытие и карточка на CRM (Bitrix24) — слова активного словаря', () => {
  it('карточка: вывод по ROAS 125%, воронка «за квал/за продажу», пилюли между шагами, подписанные пары объявлений', async () => {
    const { state, els, sandbox } = await runDashboard({ fixtures: CRM_FIXTURES, crmType: 'bitrix24' });
    expect(state.errors, state.errors.join(' | ')).toEqual([]);
    sandbox.cmpOpenCd('c:' + BC1);
    const cd = els.cmpCdBody._html;
    expect(els.cmpCdT.textContent).toBe('Карго_Доставка');
    expect(cd).toContain('Кампания окупилась');           // (150−120)/120 = +25%
    expect(cd).toContain('125%');
    expect(cd).not.toMatch(/[+−]\d+%/);   // процентов ROMI больше нет
    expect(cd).toContain('за квал');                      // FUNNEL_VOCAB.crm
    expect(cd).toContain('за продажу');
    expect(cd).not.toContain('за запись');                // салонных слов нет
    expect(cd).not.toMatch(/Квалифицированы|за сделку|за квалификацию/);
    expect(cd).toContain('Квалы · подходящая заявка');    // шаг воронки (crm-словарь) с расшифровкой «квала»
    // доли — пилюли перехода МЕЖДУ шагами (раньше обе стояли под последним шагом, и доля читалась как доля «Продаж»)
    expect([...cd.matchAll(/class="lbl">([^<]+)<|class="cvpill"/g)].map((m) => m[1] || 'pill'))
      .toEqual(['Заявки', 'pill', 'Квалы · подходящая заявка', 'pill', 'Продажи']);
    expect(cd).not.toContain('cd-fun');
    // объявления карточками с подписанными парами: «Квалы» (crm-словарь), цена заявки
    expect(cd).toContain('class="cd-ads"');
    expect(cd).not.toContain('<table');
    expect(cd).toContain('Квалы <b>');
    expect(cd).toContain('Цена заявки <b>');
    // раскрытие строки работает и на CRM
    sandbox.cmpToggleExp('c:' + BC1);
    expect(els.cmpTbl._html).toContain('grp-r');
    expect(els.cmpTbl._html).toContain('Rotate КП');
  });

  it('kk: карточка и раскрытие — казахские строки', async () => {
    const { state, els, sandbox } = await runDashboard({ fixtures: CRM_FIXTURES, crmType: 'bitrix24', lang: 'kk' });
    expect(state.errors, state.errors.join(' | ')).toEqual([]);
    sandbox.cmpOpenCd('c:' + BC1);
    const cd = els.cmpCdBody._html;
    expect(cd).toContain('Науқан өзін ақтады');           // вывод
    expect(cd).toContain('өтінімге');                     // за заявку (kk)
    expect(cd).toContain('сатылымға');                    // за продажу (kk)
    expect(cd).toContain('Ақша');                         // блок «Деньги»
    expect(cd).toContain('Жарнамалар');                   // блок «Объявления»
    expect(els.cmpTbl._html).toContain('Карта');          // кнопка «Карточка» (kk)
    expect(els.creoGrid._html).toContain('Шығын <b>');    // подписи креативов (kk)
  });
});

// ── Подписи сумм и процентов (замечание владельца 23.10 с телефона): «справа суммы в тенге, непонятно,
//    это затраты на креатив или прибыль с креатива». У каждой суммы и процента рядом слово. ──
describe.each([
  ['салон', 'ru', { fixtures: SALON_FIXTURES, crmType: 'altegio' }, 'C1', 'Расход', 'Итого · Расход'],
  ['CRM', 'ru', { fixtures: CRM_FIXTURES, crmType: 'bitrix24' }, 'BC1', 'Расход', 'Итого · Расход'],
  ['салон', 'kk', { fixtures: SALON_FIXTURES, crmType: 'altegio', lang: 'kk' }, 'C1', 'Шығын', 'Барлығы · Шығын'],
  ['CRM', 'kk', { fixtures: CRM_FIXTURES, crmType: 'bitrix24', lang: 'kk' }, 'BC1', 'Шығын', 'Барлығы · Шығын'],
])('подписи сумм и ROAS: %s, %s', (_t, _l, opts, campKey, spendWord, totLabel) => {
  const key = 'c:' + (campKey === 'C1' ? C1 : BC1);
  const textOf = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  it('раскрытая кампания на телефоне: у группы нет суммы без подписи, каждая сумма идёт после слова «расход»', async () => {
    const { state, els, sandbox } = await runDashboard(opts as any);
    expect(state.errors, state.errors.join(' | ')).toEqual([]);
    sandbox.cmpToggleExp(key);
    const tree = /<div class="camp-exp">([\s\S]*?)<\/div><\/li>/.exec(els.cmpMList._html)?.[1] ?? '';
    expect(tree, 'раскрытое дерево на месте').toContain('class="grp"');
    // заголовок группы — только название: сумма справа (она дублировала строку «Расход …» ниже) убрана
    const heads = [...tree.matchAll(/<div class="grp-hd-m">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
    expect(heads.length).toBeGreaterThan(0);
    heads.forEach((h) => { expect(h, 'в заголовке группы нет голой суммы').not.toMatch(/class="num|class="cur"/); });
    // каждая сумма в тенге в раскрытом дереве стоит сразу после слова «расход»
    const plain = textOf(tree);
    const sums = [...plain.matchAll(/(\S+)\s+[\d   ]+₸/g)];
    expect(sums.length, 'суммы в дереве есть').toBeGreaterThan(0);
    sums.forEach((m) => { expect(m[1], 'перед суммой стоит подпись: ' + m[0]).toBe(spendWord); });
    // и ROAS (N%) в строках — со словом
    [...plain.matchAll(/([^\s·]+)\s+\d[\d\s]*%/g)].forEach((m) => { expect(m[1]).toBe('ROAS'); });
  });

  it('карточка кампании в списке: пилюля ROAS со словом над ней, итог — «Итого · Расход»', async () => {
    const { els } = await runDashboard(opts as any);
    const list = els.cmpMList._html;
    expect(list).toContain('<span class="camp-ro"><span class="micro">ROAS</span><span class="rb ');
    expect(textOf(list)).toContain(totLabel);
    // синяя карточка итога: слово перед суммой и слово над пилюлей
    const tot = /<div class="m-tot">([\s\S]*?)<\/div><span class="flow">|<div class="m-tot">([\s\S]*?)<span class="flow">/.exec(list);
    expect(tot, 'карточка итога на месте').toBeTruthy();
    expect(tot![0]).toContain('class="camp-ro"');
  });

  it('панель кампании: «ROAS N%» в выводе, у групп и объявлений подписанные строки; график — «ROAS N%»', async () => {
    const { els, sandbox } = await runDashboard(opts as any);
    sandbox.cmpOpenCd(key);
    const cd = els.cmpCdBody._html;
    expect(cd).toMatch(/class="rb (pos|neg|zero|na)[^"]*">(<svg[\s\S]*?<\/svg>)?ROAS \d[\d\s]*%/);
    const heads = [...cd.matchAll(/<div class="grp-hd-m">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
    expect(heads.length).toBeGreaterThan(0);
    heads.forEach((h) => { expect(h).not.toMatch(/class="num|class="cur"/); });
    // график «Расход и выручка по кампаниям»: справа «ROAS N%» (или «мало данных» — уже слово)
    const romis = [...els.cmpBars._html.matchAll(/<span class="romi">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(romis.length).toBeGreaterThan(0);
    romis.forEach((r) => { expect(r).toMatch(/^(ROAS \d[\d\s]*%|[^\d%]+)$/); });
    expect(textOf(cd)).not.toMatch(/undefined|NaN/);
    expect(textOf(els.cmpMList._html)).not.toMatch(/undefined|NaN/);
  });
});
