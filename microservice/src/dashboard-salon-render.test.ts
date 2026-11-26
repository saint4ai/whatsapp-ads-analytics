// Регрессия 22.10 (приёмка части А): на салонном тенанте (crm-leads с vocab:'salon', crmType
// altegio — как у Luma) весь дашборд падал в «Сервер аналитики не отвечает»: код раздела
// «Кампании» читал подпись несуществующей в активном словаре метрики (M[k].lab без guard) и
// ронял render() — герой успевал нарисоваться, остальное гасло. У живого клиента это «дашборд
// не работает».
//
// Тест исполняет СОБРАННЫЙ public/dashboard.html (crm-rows + шим + рендер) в vm-песочнице
// с фикстурами салона: crm-leads с vocab:'salon', branches/byBranch, recordsSummary;
// /api/tenant/me с crmType:'altegio'. Проверяет три вещи:
//   1) render() проходит без исключения, экрана ошибки #errstate нет;
//   2) строки раздела «Кампании» отрисованы (таблица и мобильные карточки);
//   3) ИТОГО раздела совпадает с героем «Воронка рекламы».
// Образец каркаса — dashboard-shim.test.ts (тот же fetch-фейк и те же фикстуры эндпоинтов).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(resolve(here, '../public/dashboard.html'), 'utf8');
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

// ── Фикстуры эндпоинтов (салон Altegio, 2 филиала) ───────────────────────────
// Σ по byAd === CRM: заявки 23 (12+4+7), квал 4 (3+1+0), продажи 2, выручка 90 000 ₸.
// Расход строк: 60 000 + 20 000 + 30 000 = 110 000 ₸.
const AD1 = '120210000000000001';
const AD2 = '120210000000000002';
const AD3 = '120210000000000003';
const C1 = '120210000000000101';
const C2 = '120210000000000102';
const S1 = '120210000000000201';
const S2 = '120210000000000202';
const zero = { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 };

const SALON_FIXTURES: Record<string, any> = {
  // insights приходят ПО ДНЯМ (time_increment=1, date_start) — как отдаёт сервер; суммы строк
  // идентичны прежней суммарной фикстуре: Маникюр 60 000+20 000, Окрашивание 30 000.
  'fb/insights': { data: [
    { ad_id: AD1, ad_name: 'Видео «до и после»', campaign_id: C1, campaign_name: 'Маникюр 7 990', adset_id: S1, adset_name: 'Алматы 25–45', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-05', spend: 75, spend_kzt: 36000, impressions: 7200, clicks: 180, actions: [] },
    { ad_id: AD1, ad_name: 'Видео «до и после»', campaign_id: C1, campaign_name: 'Маникюр 7 990', adset_id: S1, adset_name: 'Алматы 25–45', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-06', spend: 50, spend_kzt: 24000, impressions: 4800, clicks: 120, actions: [] },
    { ad_id: AD2, ad_name: 'Карусель работ', campaign_id: C1, campaign_name: 'Маникюр 7 990', adset_id: S1, adset_name: 'Алматы 25–45', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-05', spend: 41.7, spend_kzt: 20000, impressions: 5000, clicks: 80, actions: [] },
    { ad_id: AD3, ad_name: 'Фото с ценой', campaign_id: C2, campaign_name: 'Окрашивание 39 990', adset_id: S2, adset_name: 'Похожие на клиентов', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-05', spend: 62.5, spend_kzt: 30000, impressions: 8000, clicks: 150, actions: [] },
  ] },
  'funnel': { data: [] },
  'quiz-funnel': { data: {} },
  'tiktok/insights': { data: [] },
  'campaign-classes': { classes: {} },
  'tiktok-funnel': { data: {}, byAd: {} },
  'crm-leads': {
    vocab: 'salon',
    total: 23, qualified: 4, won: 2, revenue: 90000,
    bySource: {
      facebook: zero,
      // лиды салона идут из WhatsApp-переписок рекламы: Σ по byAd (12+4+7) === whatsapp-канал
      whatsapp: { leads: 23, qualified: 4, notQual: 0, inWork: 0, won: 2, revenue: 90000 },
      tiktok: zero, untagged: zero,
    },
    byAd: {
      [AD1]: { leads: 12, qualified: 3, notQual: 0, inWork: 0, won: 2, revenue: 90000, source: 'whatsapp',
               awaiting: 1, noShow: 0, cancelled: 0, visits: 3, bookedSum: 120000,
               byBranch: { '1': { qualified: 2, won: 1, revenue: 50000, awaiting: 1, noShow: 0, cancelled: 0, visits: 2, bookedSum: 70000 },
                           '2': { qualified: 1, won: 1, revenue: 40000, awaiting: 0, noShow: 0, cancelled: 0, visits: 1, bookedSum: 50000 } } },
      [AD2]: { leads: 4, qualified: 1, notQual: 0, inWork: 0, won: 0, revenue: 0, source: 'whatsapp',
               awaiting: 0, noShow: 0, cancelled: 0, visits: 0,
               byBranch: { '1': { qualified: 1, won: 0, revenue: 0, awaiting: 0, noShow: 0, cancelled: 0, visits: 0 } } },
      [AD3]: { leads: 7, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0, source: 'whatsapp',
               awaiting: 0, noShow: 0, cancelled: 0, visits: 0, byBranch: {} },
    },
    // заявки по дням: Σ по каждому объявлению === byAd — иначе Σ графика разойдётся с героем
    byAdDay: {
      [AD1]: { '2026-10-05': { leads: 8, qualified: 2 }, '2026-10-06': { leads: 4, qualified: 1 } },
      [AD2]: { '2026-10-05': { leads: 4, qualified: 1 } },
      [AD3]: { '2026-10-05': { leads: 7, qualified: 0 } },
    },
    notReachedQual: 0, inWork: 0, stages: [], lostReasons: [],
    branches: [ { id: '1', title: "ЖК Nova", address: 'ул. Аль-Фараби 1' }, { id: '2', title: 'Central', address: 'ул. Центральный 5' } ],
    byBranch: { '1': { leads: 16, qualified: 3, won: 1, revenue: 50000 }, '2': { leads: 7, qualified: 1, won: 1, revenue: 40000 } },
    recordsSummary: { total: 14, adNew: 4, adRepeat: 2, organic: 6, unmatched: 2 },
    // сверка по филиалам записи (company_id): Σ по филиалам = recordsSummary по каждому полю
    recordsSummaryByBranch: {
      '1': { total: 8, adNew: 3, adRepeat: 1, organic: 3, unmatched: 1 },
      '2': { total: 6, adNew: 1, adRepeat: 1, organic: 3, unmatched: 1 },
    },
    // весь салон за период ПО ДАТЕ ВИЗИТА (не только клиенты с рекламы); Σ по филиалам = общий
    salonSummary: {
      visits: { total: 12, adNew: 3, adRepeat: 2, organic: 5, unmatched: 2 },
      revenue: { total: 240000, adNew: 90000, adRepeat: 40000, organic: 85000, unmatched: 25000 },
    },
    salonSummaryByBranch: {
      '1': { visits: { total: 7, adNew: 2, adRepeat: 1, organic: 3, unmatched: 1 }, revenue: { total: 140000, adNew: 60000, adRepeat: 20000, organic: 45000, unmatched: 15000 } },
      '2': { visits: { total: 5, adNew: 1, adRepeat: 1, organic: 2, unmatched: 1 }, revenue: { total: 100000, adNew: 30000, adRepeat: 20000, organic: 40000, unmatched: 10000 } },
    },
    // новые клиенты салона (люди с первой записью в периоде, byBucket и people в ЛЮДЯХ);
    // Σ byBucket = people, Σ по филиалам = общий — те же инварианты, что у salonSummary
    newClientsSummary: { people: 63, records: 70, byBucket: { adNew: 10, adRepeat: 6, organic: 27, unmatched: 20 } },
    newClientsSummaryByBranch: {
      '1': { people: 36, records: 40, byBucket: { adNew: 6, adRepeat: 4, organic: 16, unmatched: 10 } },
      '2': { people: 27, records: 30, byBucket: { adNew: 4, adRepeat: 2, organic: 11, unmatched: 10 } },
    },
  },
  'statuses': { campaigns: { [C1]: 'ACTIVE', [C2]: 'PAUSED' }, adsets: {}, ads: {} },
  'accounts/health': { fb: [{ status: 1 }], tiktok: null },
};

function json200(body: any) {
  // ok — как у настоящего Response: страница читает r.ok, прежде чем разбирать JSON
  return { status: 200, ok: true, async json() { return body; }, async text() { return JSON.stringify(body); } };
}

async function stubFetch(url: string) {
  if (url.includes('/api/tenant/me')) return json200({ tenant: { name: 'Salon Тест', crmType: 'altegio', analyticsSince: '2026-10-01' } });
  if (url.includes('open.er-api.com')) return json200({ rates: { KZT: 480 }, time_last_update_utc: 'x' });
  for (const key of Object.keys(SALON_FIXTURES)) {
    if (url.includes('/api/tenant/' + key) || url.includes(key)) return json200(SALON_FIXTURES[key]);
  }
  return { status: 404, async json() { return null; }, async text() { return ''; } };
}

// ── Минимальный DOM: страница рендерит HTML-строки в innerHTML заглушек ──────
function makeEl(id: string): any {
  const attrs: Record<string, string> = {};
  const handlers: Record<string, any[]> = {};
  const el: any = {
    id, style: {}, dataset: {}, options: [], selectedIndex: -1,
    value: '', textContent: '', title: '', hidden: false, disabled: false, checked: false,
    offsetWidth: 0, offsetHeight: 0, scrollWidth: 0, clientWidth: 0, scrollTop: 0, scrollLeft: 0,
    offsetParent: {}, _html: '', _on: handlers,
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
  // «Филиал»: buildBranchFilter строит <option> через innerHTML и тут же читает sel.options —
  // парсим их из строки, чтобы салон с 2+ филиалами проходил тот же путь, что в браузере.
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v: any) {
      el._html = String(v);
      if (el.id === 'branchsel') {
        el.options = [];
        const rx = /<option([^>]*)>([\s\S]*?)<\/option>/g; let m;
        while ((m = rx.exec(el._html))) {
          el.options.push({
            value: (m[1].match(/value="([^"]*)"/) || [])[1] || '',
            textContent: m[2],
            selected: /selected/.test(m[1]),
          });
        }
        const si = el.options.findIndex((o: any) => o.selected);
        el.selectedIndex = si >= 0 ? si : (el.options.length ? 0 : -1);
      }
    },
  });
  return el;
}

// opts.IO — свой IntersectionObserver (по умолчанию его нет: отложенные секции грузятся сразу);
// opts.hidden — элементы, у которых в разметке стоит hidden (фейковый DOM по умолчанию всё видит);
// opts.lsSeed — предзаполненный localStorage (тесты флага dz-tour);
// opts.aiRec — ответ рекомендаций ИИ (GET /api/tenant/ai-recommendations);
// opts.demo — страница демо (window.__dzDemo, как ставит мок): тур стартует сам;
// opts.failAll — все /api/tenant/* отвечают 500 (экран ошибки для тестов тура).
// opts.ua / opts.standalone — окружение установки на телефон (navigator.userAgent, navigator.standalone);
// ссылки с data-help (уведомление об установке, лист «Настройки», сайдбар) отдаются querySelectorAll, как в браузере.
// opts.quality — ответ /api/tenant/sales/quality (совет на Обзоре); undefined — маршрута нет, как у старого сервера;
// функция-промис, который не завершается, — оценка «в пути» (герой не должен её ждать); opts.qualityCalls — сюда пишутся адреса запросов.
export function runDashboard(opts: { aiRec?: any; demo?: boolean; IO?: any; hidden?: string[]; lsSeed?: Record<string, string>; ssSeed?: Record<string, string>; failAll?: boolean; ua?: string; standalone?: boolean; quality?: any; qualityCalls?: string[] } = {}) {
  const els: Record<string, any> = {};
  for (const id of opts.hidden || []) { els[id] = makeEl(id); els[id].hidden = true; }
  // <a … id="…" … data-help="…"> из разметки страницы: id → вид ссылки ('' — центр знаний, 'install' — статья установки)
  const helpIds = [...PAGE.matchAll(/<a\b[^>]*\bid="([^"]+)"[^>]*\bdata-help(?:="([^"]*)")?/g)].map((m) => [m[1], m[2] || ''] as const);
  for (const [id, kind] of helpIds) { if (!els[id]) els[id] = makeEl(id); els[id].setAttribute('data-help', kind); }
  const state = { errors: [] as string[] };
  const docOn: Record<string, any[]> = {};
  const winOn: Record<string, any[]> = {};
  const documentStub: any = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    title: '',
    activeElement: null,
    getElementById(id: string) { if (!els[id]) els[id] = makeEl(id); return els[id]; },
    querySelector() { return null; },
    // одиночный id-селектор поддерживается (тур ищет цели #hero, #nav-camps…): элемент создаётся,
    // сложные селекторы — []
    querySelectorAll(sel: string) {
      if (typeof sel === 'string' && /^#[A-Za-z0-9_-]+$/.test(sel)) return [this.getElementById(sel.slice(1))];
      if (sel === '[data-help]') return helpIds.map(([id]) => els[id]);
      return [];
    },
    createElement(tag: string) { return makeEl('dyn-' + tag); },
    addEventListener(type: string, fn: any) { (docOn[type] = docOn[type] || []).push(fn); },
    removeEventListener() {},
    getComputedStyle() { return { borderTopLeftRadius: '0px', display: 'block' }; },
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
    navigator: { userAgent: opts.ua || 'vitest', standalone: opts.standalone },
    scrollTo() {},
    localStorage: (() => { const m = new Map<string, string>(Object.entries(opts.lsSeed || {})); return {
      getItem: (k: string) => (m.has(k) ? m.get(k) : null),
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
      removeItem: (k: string) => { m.delete(k); },
    }; })(),
    sessionStorage: (() => { const m = new Map<string, string>(Object.entries(opts.ssSeed || {})); return {
      getItem: (k: string) => (m.has(k) ? m.get(k) : null),
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
      removeItem: (k: string) => { m.delete(k); },
    }; })(),
    MutationObserver: function () { (this as any).observe = () => {}; (this as any).disconnect = () => {}; },
    Event: function (type: string) { (this as any).type = type; },
    fetch: (opts.failAll
      ? async (url: string) => (String(url).includes('/api/tenant/')
          ? { status: 500, ok: false, async json() { return null; }, async text() { return ''; } }
          : stubFetch(url))
      : (opts.quality === undefined ? stubFetch : async (url: string) => {
          if (String(url).includes('/api/tenant/sales/quality')) {
            (opts.qualityCalls || []).push(String(url));
            return opts.quality === 'pending' ? new Promise(() => {}) : json200(opts.quality);
          }
          if (String(url).includes('/api/tenant/sales/summary')) return json200({ crmType: 'altegio', totals: { conversations: 0 }, bySpeed: [], sources: [], flags: [], speed: {} });
          return stubFetch(url);
        })),
    addEventListener(type: string, fn: any) { (winOn[type] = winOn[type] || []).push(fn); }, removeEventListener() {},
    matchMedia: () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    getComputedStyle: () => ({ borderTopLeftRadius: '0px', display: 'block' }),
  };
  if (opts.IO) sandbox.IntersectionObserver = opts.IO;
  if (opts.demo) sandbox.__dzDemo = true;
  if (opts.aiRec !== undefined) {   // ответ /api/tenant/ai-recommendations (без опции — 404, как у старого сервера)
    const base = sandbox.fetch;
    sandbox.fetch = async (url: string, init?: any) => (String(url).includes('/api/tenant/ai-recommendations') ? json200(opts.aiRec) : base(url, init));
  }   // демо-страница: мок ставит флаг до скриптов дашборда (тур стартует сам)
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  const scripts = [...PAGE.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  scripts.forEach((s, i) => {
    try { vm.runInContext(s, ctx, { filename: 'dashboard-script-' + (i + 1) }); }
    catch (e: any) { state.errors.push('script #' + (i + 1) + ': ' + ((e && e.message) || e)); }
  });
  return { state, els, sandbox, ctx, docOn, winOn };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('раздел «Кампании» на салонном тенанте (vocab salon) — render() не падает', () => {
  it('render() проходит без исключения, экрана ошибки #errstate нет', async () => {
    const { state, els } = runDashboard();
    await sleep(50); // микрозадачи шима: fetch → success handler → render
    expect(state.errors, 'страница бросила исключение: ' + state.errors.join(' | ')).toEqual([]);
    expect((els.errstate && els.errstate._html) || '').toBe('');
    // рендер раздела дошёл до таблицы (а не остановился на «Загрузка…»)
    expect(els.cmpTbl._html).toContain('<table class="cmp"');
  });

  it('строки раздела «Кампании» отрисованы: таблица и мобильные карточки', async () => {
    const { els } = runDashboard();
    await sleep(50);
    expect(els.cmpTbl._html).toContain('<tr class="r');
    expect(els.cmpTbl._html).toContain('Маникюр 7 990');
    expect(els.cmpTbl._html).toContain('ИТОГО');
    expect(els.cmpMList._html).toContain('camps-m');   // карточки кампаний
    expect(els.cmpMList._html).toContain('m-tot');     // синяя карточка ИТОГО
  });

  it('ИТОГО раздела совпадает с героем «Воронка рекламы» (расход 110 000 ₸)', async () => {
    const { els } = runDashboard();
    await sleep(50);
    const cell = (110000).toLocaleString('ru-RU') + '<span class="cur">';
    expect(els.cmpTbl._html).toContain(cell);  // строка ИТОГО раздела
    expect(els.funnel._html).toContain(cell);  // шаг «Расход» героя
    // в строке ИТОГО полосы пути НЕТ — ячейка «Путь заявки» пустая (приёмка 22.10: «синий круг»)
    const tot = /<tr class="tot">[\s\S]*?<\/tr>/.exec(els.cmpTbl._html);
    expect(tot).toBeTruthy();
    expect(tot![0]).not.toContain('<span class="cmp-strip"');
    // колонки раздела — из СВОЕГО хранилища: дефолт = пресет «Окупаемость» (4 метрики + путь),
    // а не унаследованные 16+ колонок прежней таблицы (ключ effCols раздел игнорирует)
    expect(els.cmpColsT.textContent).toBe('Колонки · 5');
  });

  it('открытие карточки первой кампании: вывод → Деньги → Воронка → Объявления с шапкой колонок', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    expect(typeof sandbox.cmpOpenCd).toBe('function');
    sandbox.cmpOpenCd('c:' + C1);
    const cd = els.cmpCdBody._html;
    // заголовок и статус словом (кампания C1 = ACTIVE) — статус в шапке панели,
    // технический статус FB («крутится») — только в title, в видимом тексте его нет
    expect(els.cmpCdT.textContent).toBe('Маникюр 7 990');
    expect(els.cmpCdSt._html).toContain('Активна');
    expect(els.cmpCdSt._html).not.toContain('крутится');
    expect(els.cmpCdSt.getAttribute('title')).toContain('крутится');
    // подсказка: цифры карточки — за выбранный период
    expect(cd).toContain('Цифры за выбранный период');
    // строка-вывод: кампания окупилась (ROAS 90/80 = 1,125 → 113%), подпись — выручка при расходе
    expect(cd).toContain('Кампания окупилась');
    expect(cd).toContain('113%');
    expect(cd).toContain('Выручка ' + (90000).toLocaleString('ru-RU') + ' ₸ при расходе ' + (80000).toLocaleString('ru-RU') + ' ₸');
    // чип фильтра «Выводов» без активной карточки скрыт (hidden не перебивается display)
    expect(els.cmpFlt.hidden).toBe(true);
    expect(els.cmpFlt.textContent).toBe('');
    // 4 блока: вывод, Деньги, Воронка, Объявления
    expect((cd.match(/class="blk[ "]/g) || []).length).toBe(4);
    // Деньги: расход 80 000, выручка 90 000 — с подписями и знаком валюты
    const cur = (n: number) => n.toLocaleString('ru-RU') + '<span class="cur">₸</span>';
    expect(cd).toContain(cur(80000));
    expect(cd).toContain(cur(90000));
    // Воронка: шаги как в герое — число + цена шага (салонный словарь) + пилюли конверсий
    const pr = (n: number, u: string) => n.toLocaleString('ru-RU') + ' ₸ ' + u;
    expect(cd).toContain(pr(5000, 'за обращение'));   // первая ступень салона — «обращения»
    expect(cd).toContain(pr(20000, 'за запись'));
    expect(cd).toContain(pr(40000, 'за клиента'));
    expect(cd).toContain('cvpill');
    // Объявления: карточки с подписанными парами (таблица в листе 390 и панели 440 не помещалась)
    expect(cd).toContain('class="cd-ads"');
    expect(cd).not.toContain('<table');
    expect(cd).toContain('Расход <b>');
    expect(cd).toContain('Записались <b>');
    expect(cd).toContain('Цена обращения <b>');
    // у группы и объявления свои итоги
    expect(cd).toContain(cur(60000));  // объявление AD1: 36 000 + 24 000
    // группы и объявления — РЕАЛЬНЫЕ, из buildTree (фикстура: группа S1 с двумя объявлениями)
    expect(cd).toContain('Алматы 25–45');
    expect(cd).toContain('Видео «до и после»');
    expect(cd).toContain('Карусель работ');
    expect(cd).not.toContain('Окрашивание 39 990'); // чужая кампания не попадает
  });
});

// Колонка «Сумма записей» (booked_sum, ТЗ Luma 28.10): скрыта по умолчанию, клиент включает
// её в «Колонках». У CRM-тенанта (amo/Bitrix/Параплан) её нет вовсе — ключ только в салонных списках.
describe('колонка «Сумма записей» (booked_sum)', () => {
  it('в SALON_ALL есть, в SALON_COLS (дефолт) и в базовых списках не-салонного словаря нет', () => {
    expect(INDEX).toMatch(/const SALON_ALL\s+= \[[^\n]*'booked_sum'/);
    expect(INDEX).not.toMatch(/const SALON_COLS\s+= \[[^\n]*'booked_sum'/);
    // не-салонные списки: колонка не выбирается и не рисуется, а не просто скрыта
    expect(INDEX.match(/const ALL_METRICS = \[[^\]]*\]/)![0]).not.toContain('booked_sum');
    expect(INDEX.match(/const DEFAULT_COLS = \[[^\]]*\]/)![0]).not.toContain('booked_sum');
  });

  it('по умолчанию колонки нет; после выбора — ячейка суммы и ИТОГО = Σ строк', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    expect(els.cmpTbl._html).not.toContain('Сумма записей');
    vm.runInContext("cmpCustomCols = ['spend_kzt','booked_sum']; render();", ctx);
    const h = els.cmpTbl._html;
    expect(h).toContain('Сумма записей ₸');   // колонка денег — с валютой в шапке
    // кампания C1 (AD1+AD2): bookedSum 120 000; без записей у AD2 сумма строки 0 → «—» у C2
    expect(h).toContain((120000).toLocaleString('ru-RU'));
    const tot = /<tr class="tot">[\s\S]*?<\/tr>/.exec(h);
    expect(tot).toBeTruthy();
    expect(tot![0]).toContain((120000).toLocaleString('ru-RU'));   // итог = Σ строк
  });

  it('режим филиала: значение byBranch филиала, не общий итог', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('BRANCH = "1"; cmpCustomCols = ["booked_sum"]; render();', ctx);
    const h = els.cmpTbl._html;
    expect(h).toContain((70000).toLocaleString('ru-RU'));   // byBranch['1'].bookedSum объявления AD1
    expect(h).not.toContain((120000).toLocaleString('ru-RU'));
  });
});

// ═══ Весь салон (salonSummary): строка-кнопка под героем на Обзоре и колонки в «Сверке» ═══
describe('весь салон за период (по дате визита) — Обзор и «Сверка»', () => {
  // fmt рендера — toLocaleString('ru-RU'): там неразрывный пробел, в литералах его не вбить
  const money = (n: number) => n.toLocaleString('ru-RU') + ' ₸';
  const num = (n: number) => '<span class="num">' + n.toLocaleString('ru-RU') + ' ₸</span>';
  it('строка-кнопка ru: новый текст (клиенты с рекламы новые и повторные), шеврон, aria, переход на «Сверку»', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    expect(els['salon-all'].hidden).toBe(false);
    // с рекламы 90 000 + 40 000 = 130 000 из 240 000 → 54%
    expect(els['salon-all']._html).toContain('Весь салон за период: 12 визитов, ' + money(240000) + '. Клиенты по кнопке в объявлении, новые и повторные: ' + money(130000) + ' (54%)');
    expect(els['salon-all']._html).toContain('#i-chevr');
    expect(els['salon-all'].getAttribute('aria-label')).toBe('Подробнее в «Сверке»');
    // нажатие открывает страницу «Сверка»
    const pages: string[] = [];
    sandbox.goPage = (p: string) => { pages.push(p); };
    els['salon-all'].onclick();
    expect(pages).toEqual(['recon']);
  });

  it('строка на kk: «12 келу», kk-шаблон', async () => {
    const { els } = runDashboard({ lsSeed: { lang: 'kk' } });
    await sleep(50);
    expect(els['salon-all'].hidden).toBe(false);
    expect(els['salon-all']._html).toContain('Бүкіл салон кезеңде: 12 келу, ' + money(240000) + '. Хабарландырудағы батырма арқылы келген клиенттер, жаңа және бұрынғы: ' + money(130000) + ' (54%)');
  });

  it('«Сверка»: у каждого источника колонки Визиты/Выручка и итог «Весь салон»', async () => {
    const { els } = runDashboard();
    await sleep(50);
    const h = els.altList._html;
    // 4 источника × 2 колонки + итог: подписи повторяются 5 раз
    expect((h.match(/Визиты</g) || []).length).toBe(5);
    expect((h.match(/Выручка</g) || []).length).toBe(5);
    // реклама новые: 3 визита, 90 000 ₸; без переписки: 2 визита, 25 000 ₸
    expect(h).toContain('От новых рекламных обращений');
    expect(h).toContain(num(90000));
    expect(h).toContain(num(25000));
    // итог «Весь салон»: 12 визитов, 240 000 ₸
    expect(h).toContain('Весь салон');
    expect(h).toContain(num(240000));
  });

  it('выбранный филиал: в «Сверке» и строке героя цифры филиала', async () => {
    const { els } = runDashboard();
    await sleep(50);
    els.branchsel.value = '1';
    els.branchsel.selectedIndex = 0;
    els.branchsel.onchange.call(els.branchsel);
    await sleep(50);
    // филиал «1»: 7 визитов, 140 000 ₸, с рекламы 60 000 + 20 000 = 80 000 → 57%
    expect(els['salon-all']._html).toContain('Весь салон за период: 7 визитов, ' + money(140000) + '. Клиенты по кнопке в объявлении, новые и повторные: ' + money(80000) + ' (57%)');
    expect(els.altList._html).toContain(num(140000));
    expect(els.altList._html).not.toContain(num(240000));
  });

  it('«+N повторных с рекламы» под «Записались»: ru, kk, по филиалу, нет при нуле', async () => {
    const ru = runDashboard();
    await sleep(50);
    // сводка записей: adRepeat = 2 (выбранный филиал нет — общая)
    expect(ru.els.funnel._html).toContain('+2 повторных с рекламы');

    const kk = runDashboard({ lsSeed: { lang: 'kk' } });
    await sleep(50);
    expect(kk.els.funnel._html).toContain('+2 бұрын жарнамадан келген');

    ru.els.branchsel.value = '1';
    ru.els.branchsel.selectedIndex = 0;
    ru.els.branchsel.onchange.call(ru.els.branchsel);
    await sleep(50);
    // у филиала «1» adRepeat = 1
    expect(ru.els.funnel._html).toContain('+1 повторных с рекламы');

    const saved = SALON_FIXTURES['crm-leads'];
    SALON_FIXTURES['crm-leads'] = { ...saved, recordsSummary: { ...saved.recordsSummary, adRepeat: 0 } };
    try {
      const zero = runDashboard();
      await sleep(50);
      expect(zero.els.funnel._html).not.toContain('повторных');
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });

  it('нет salonSummary (старый сервер): ни строки, ни колонок, «Сверка» прежняя', async () => {
    const saved = SALON_FIXTURES['crm-leads'];
    const { salonSummary, salonSummaryByBranch, ...rest } = saved;
    SALON_FIXTURES['crm-leads'] = rest;
    try {
      const { els } = runDashboard();
      await sleep(50);
      expect(els['salon-all'].hidden).toBe(true);
      expect(els.altList._html).not.toContain('Весь салон');
      expect(els.altList._html).not.toContain('Визиты');
      // прежняя сверка на месте: источники и записи периода
      expect(els.altList._html).toContain('От новых рекламных обращений');
      expect(els.altN.textContent).toContain('14');
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });
});

// ═══ Новые клиенты салона (newClientsSummary): строка-кнопка под героем и колонка в «Сверке» ═══
describe('новые клиенты салона за период — Обзор и «Сверка»', () => {
  it('строка-кнопка ru: текст с хвостом «в том числе» (m1<m), шеврон, aria, переход на «Сверку»', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    expect(els['salon-new'].hidden).toBe(false);
    // люди 63 = 10 + 6 + 27 + 20; по кнопке в объявлении 10 + 6 = 16, нажали её в эти дни 10 (меньше 16)
    expect(els['salon-new']._html).toContain('Новые клиенты салона за период: 63. Из них по кнопке в объявлении 16, в том числе 10 нажали её в эти дни');
    expect(els['salon-new']._html).toContain('#i-chevr');
    expect(els['salon-new'].getAttribute('aria-label')).toBe('Подробнее в «Сверке»');
    const pages: string[] = [];
    sandbox.goPage = (p: string) => { pages.push(p); };
    els['salon-new'].onclick();
    expect(pages).toEqual(['recon']);
  });

  it('m1 === m — без хвоста «в том числе»; m === 0 — только первое предложение; kk-текст', async () => {
    const saved = SALON_FIXTURES['crm-leads'];
    // adRepeat = 0: по кнопке 10 и нажали в эти дни 10 — хвоста нет
    SALON_FIXTURES['crm-leads'] = { ...saved, newClientsSummary: { ...saved.newClientsSummary, byBucket: { adNew: 10, adRepeat: 0, organic: 33, unmatched: 20 } } };
    try {
      const eq = runDashboard();
      await sleep(50);
      expect(eq.els['salon-new']._html).toContain('Новые клиенты салона за период: 63. Из них по кнопке в объявлении 10');
      expect(eq.els['salon-new']._html).not.toContain('в том числе');
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
    // по кнопке 0: только первое предложение
    SALON_FIXTURES['crm-leads'] = { ...saved, newClientsSummary: { ...saved.newClientsSummary, byBucket: { adNew: 0, adRepeat: 0, organic: 43, unmatched: 20 } } };
    try {
      const zero = runDashboard();
      await sleep(50);
      expect(zero.els['salon-new']._html).toContain('Новые клиенты салона за период: 63');
      expect(zero.els['salon-new']._html).not.toContain('объявлении');
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
    // kk: казахский шаблон с обоими хвостами
    const kk = runDashboard({ lsSeed: { lang: 'kk' } });
    await sleep(50);
    expect(kk.els['salon-new']._html).toContain('Кезеңдегі салонның жаңа клиенттері: 63. Оның ішінде хабарландырудағы батырма арқылы 16, соның ішінде 10 клиент батырманы осы күндері басты');
  });

  it('выбранный филиал: цифры newClientsSummaryByBranch; филиала нет в ByBranch — строки нет', async () => {
    const { els } = runDashboard();
    await sleep(50);
    els.branchsel.value = '1';
    els.branchsel.selectedIndex = 0;
    els.branchsel.onchange.call(els.branchsel);
    await sleep(50);
    // филиал «1»: люди 36 = 6 + 4 + 16 + 10; по кнопке 6 + 4 = 10, в эти дни 6
    expect(els['salon-new']._html).toContain('Новые клиенты салона за период: 36. Из них по кнопке в объявлении 10, в том числе 6 нажали её в эти дни');
    expect(els.altList._html).toContain('>36<');
    expect(els.altList._html).not.toContain('>63<');
    // филиал без сводки: строки нет (а не цифры всех филиалов)
    els.branchsel.value = '9';
    els.branchsel.onchange.call(els.branchsel);
    await sleep(50);
    expect(els['salon-new'].hidden).toBe(true);
  });

  it('нет newClientsSummary (старый сервер): строки нет, «Сверка» прежняя (3 колонки, без n4, altNote3 скрыт)', async () => {
    const saved = SALON_FIXTURES['crm-leads'];
    const { newClientsSummary, newClientsSummaryByBranch, ...rest } = saved;
    SALON_FIXTURES['crm-leads'] = rest;
    try {
      const { els } = runDashboard();
      await sleep(50);
      expect(els['salon-new'].hidden).toBe(true);
      expect(els['salon-new']._html).toBe('');
      // salonSummary остался: 3 колонки «Записи|Визиты|Выручка», класса n4 нет
      expect(els.altList._html).toContain('class="vals"');
      expect(els.altList._html).not.toContain('vals n4');
      expect(els.altList._html).not.toContain('Новые клиенты');
      expect((els.altNote3 as any).hidden).toBe(true);
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });

  it('«Сверка» с колонкой «Новые клиенты»: у каждого источника его корзина, в «Весь салон» — people, n4, altNote3 виден', async () => {
    const { els } = runDashboard();
    await sleep(50);
    const h = els.altList._html;
    // подпись «Новые клиенты» у каждого из 4 источников и в итоге «Весь салон»
    expect((h.match(/Новые клиенты</g) || []).length).toBe(5);
    // корзины: adNew 10, adRepeat 6, organic 27, unmatched 20
    for (const n of [10, 6, 27, 20]) expect(h).toContain('<span class="num">' + n.toLocaleString('ru-RU') + '</span>');
    // итог «Весь салон»: люди 63
    expect(h).toContain('<span class="num">63</span>');
    expect(h).toContain('vals n4');
    expect((els.altNote3 as any).hidden).toBe(false);
  });

  it('чип героя салона: «по кнопке WhatsApp в объявлении» (вся воронка — кнопка в объявлении)', async () => {
    const { els } = runDashboard();
    await sleep(50);
    expect(els['src-label'].textContent).toBe('по кнопке WhatsApp в объявлении');
  });
});

// ═══ Taplink-подстрока в «Сверке» (подмножество organic; сервер шлёт taplink, когда у тенанта ═══
// настроен taplinkPrefixes). Подстрока — сразу после organic, колонки те же, в Σ и полосу не входит.
describe('Taplink-подстрока в «Сверке»', () => {
  const money = (n: number) => n.toLocaleString('ru-RU') + ' ₸';
  // Копия фиксстуры с taplink/taplinkOnline во всех сводках и с taplinkFunnel: из organic
  // (6 записей, 5 визитов, 85 000 ₸, 27 новых) подстрока 3/2/40 000/12, из unmatched — 2 записи,
  // 1 визит, 15 000 ₸, 5 новых. Воронка Taplink: WhatsApp 4 заявки, онлайн-запись 2.
  const withTap = () => {
    const saved = SALON_FIXTURES['crm-leads'];
    SALON_FIXTURES['crm-leads'] = {
      ...saved,
      recordsSummary: { ...saved.recordsSummary, taplink: 3, taplinkOnline: 2 },
      recordsSummaryByBranch: {
        '1': { ...saved.recordsSummaryByBranch['1'], taplink: 2, taplinkOnline: 1 },
        '2': { ...saved.recordsSummaryByBranch['2'], taplink: 1, taplinkOnline: 1 },
      },
      salonSummary: {
        visits: { ...saved.salonSummary.visits, taplink: 2, taplinkOnline: 1 },
        revenue: { ...saved.salonSummary.revenue, taplink: 40000, taplinkOnline: 15000 },
      },
      salonSummaryByBranch: {
        '1': { visits: { ...saved.salonSummaryByBranch['1'].visits, taplink: 1, taplinkOnline: 1 }, revenue: { ...saved.salonSummaryByBranch['1'].revenue, taplink: 20000, taplinkOnline: 15000 } },
        '2': { visits: { ...saved.salonSummaryByBranch['2'].visits, taplink: 1, taplinkOnline: 0 }, revenue: { ...saved.salonSummaryByBranch['2'].revenue, taplink: 20000, taplinkOnline: 0 } },
      },
      newClientsSummary: { ...saved.newClientsSummary, byBucket: { ...saved.newClientsSummary.byBucket, taplink: 12, taplinkOnline: 5 } },
      newClientsSummaryByBranch: {
        '1': { ...saved.newClientsSummaryByBranch['1'], byBucket: { ...saved.newClientsSummaryByBranch['1'].byBucket, taplink: 7, taplinkOnline: 3 } },
        '2': { ...saved.newClientsSummaryByBranch['2'], byBucket: { ...saved.newClientsSummaryByBranch['2'].byBucket, taplink: 5, taplinkOnline: 2 } },
      },
      taplinkFunnel: {
        wa: { leads: 4, qualified: 3, won: 2, revenue: 20000, bookedSum: 25000 },
        online: { leads: 2, qualified: 1, won: 1, revenue: 9000, bookedSum: 9000 },
        byBranch: {
          '1': { wa: { leads: 3, qualified: 2, won: 1, revenue: 12000, bookedSum: 15000 }, online: { leads: 1, qualified: 1, won: 0, revenue: 3000, bookedSum: 3000 } },
          '2': { wa: { leads: 1, qualified: 1, won: 1, revenue: 8000, bookedSum: 10000 }, online: { leads: 1, qualified: 0, won: 1, revenue: 6000, bookedSum: 6000 } },
        },
      },
    };
    return saved;
  };

  it('подстрока сразу после organic: записи без процента, новые/визиты/выручка, altNote4 виден, полоса не менялась', async () => {
    const saved = withTap();
    try {
      const { els } = runDashboard();
      await sleep(50);
      const h = els.altList._html;
      expect(h).toContain('из них через Taplink в шапке профиля');
      // порядок: organic → подстрока → «Без переписки»
      const iOrg = h.indexOf('WhatsApp не по кнопке в объявлении');
      const iTap = h.indexOf('из них через Taplink');
      const iUnm = h.indexOf('Без переписки');
      expect(iOrg).toBeGreaterThan(-1);
      expect(iTap).toBeGreaterThan(iOrg);
      expect(iUnm).toBeGreaterThan(iTap);
      const sub = h.slice(h.lastIndexOf('<div class="alt-row', iTap), iUnm);
      expect(sub).toContain('alt-sub');
      expect(sub).toContain('<span class="num">3</span>');   // записи 3
      expect(sub).not.toContain('%');                        // процента у подстроки нет
      expect(sub).toContain('<span class="num">12</span>');  // новые клиенты 12
      expect(sub).toContain('Визиты');
      expect(sub).toContain('<span class="num">2</span>');   // визиты 2
      expect(sub).toContain('Выручка');
      expect(sub).toContain(money(40000));
      // пояснение показано вместе с подстрокой (текст живёт в словаре alt_note4 — фейковый DOM
      // data-i18n не применяет, поэтому текст проверяем в Index.html)
      expect((els.altNote4 as any).hidden).toBe(false);
      expect(INDEX).toMatch(/alt_note4:\{kk:'[^']*', ru:'Через Taplink: клиент нажал на вашей странице Taplink кнопку WhatsApp/);
      // полоса — 4 сегмента (подстрока в ней не участвует)
      expect((els.altStrip._html.match(/flex:(\d+) 1 0/g) || []).length).toBe(4);
      expect(h).toContain('Весь салон');
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });

  it('режим филиала: цифры филиала, не общие', async () => {
    const saved = withTap();
    try {
      const { els } = runDashboard();
      await sleep(50);
      els.branchsel.value = '1';
      els.branchsel.selectedIndex = 0;
      els.branchsel.onchange.call(els.branchsel);
      await sleep(50);
      const h = els.altList._html;
      expect(h).toContain('из них через Taplink в шапке профиля');
      const iTap = h.indexOf('из них через Taplink');
      const iUnm = h.indexOf('Без переписки');
      const sub = h.slice(h.lastIndexOf('<div class="alt-row', iTap), iUnm);
      expect(sub).toContain('<span class="num">2</span>');   // записи 2 (не 3)
      expect(sub).toContain('<span class="num">7</span>');   // новые 7 (не 12)
      expect(sub).toContain('<span class="num">1</span>');   // визиты 1 (не 2)
      expect(sub).toContain(money(20000));                   // выручка 20 000 (не 40 000)
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });

  it('нет поля taplink (старый сервер/нет настройки) — подстроки нет, altNote4 скрыт, карточки нет', async () => {
    const { els } = runDashboard();
    await sleep(50);
    expect(els.altList._html).not.toContain('Taplink');
    expect(els.altList._html).not.toContain('онлайн-запись из Taplink');
    expect((els.altNote4 as any).hidden).toBe(true);
    expect(els.tlSec.hidden).toBe(true);
    expect(els.tlSteps._html).toBe('');
  });

  it('вторая подстрока (онлайн-запись) сразу после «Без переписки»', async () => {
    const saved = withTap();
    try {
      const { els } = runDashboard();
      await sleep(50);
      const h = els.altList._html;
      expect(h).toContain('из них онлайн-запись из Taplink');
      const iUnm = h.indexOf('Без переписки');
      const iTapOn = h.indexOf('из них онлайн-запись из Taplink');
      expect(iTapOn).toBeGreaterThan(iUnm);
      const sub = h.slice(h.lastIndexOf('<div class="alt-row', iTapOn));
      expect(sub).toContain('alt-sub');
      expect(sub).toContain('<span class="num">2</span>');   // записи 2
      expect(sub).not.toContain('%');
      expect(sub).toContain('<span class="num">5</span>');   // новые клиенты 5
      expect(sub).toContain(money(15000));                   // выручка 15 000 ₸
      expect((els.altNote4 as any).hidden).toBe(false);      // пояснение — при любой из подстрок
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });

  it('карточка «Через Taplink»: четыре шага, цифры и пояснения (общий счёт)', async () => {
    const saved = withTap();
    try {
      const { els } = runDashboard();
      await sleep(50);
      expect(els.tlSec.hidden).toBe(false);
      const h = els.tlSteps._html;
      expect((h.match(/class="tl-step"/g) || []).length).toBe(4);
      expect(h).toContain('Из Taplink');
      expect(h).toContain('<span class="num">6</span>');     // 4 переписки + 2 онлайн-записи
      expect(h).toContain('WhatsApp 4 · онлайн-запись 2');
      expect(h).toContain('Записались');                     // словарь героя (altegio)
      expect(h).toContain('<span class="num">4</span>');     // 3 + 1
      expect(h).toContain('67% · на ' + money(34000));       // 4/6 и bookedSum 25 000 + 9 000
      expect(h).toContain('Пришли');
      expect(h).toContain('<span class="num">3</span>');     // 2 + 1
      expect(h).toContain('75% записавшихся');
      expect(h).toContain('Выручка');
      expect(h).toContain('<span class="num">' + (29000).toLocaleString('ru-RU') + '<span class="cur">');   // 20 000 + 9 000
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });

  it('режим филиала: записались/пришли/выручка из byBranch, «Из Taplink» остаётся общим', async () => {
    const saved = withTap();
    try {
      const { els, ctx } = runDashboard();
      await sleep(50);
      vm.runInContext('BRANCH = "1"; renderTaplink();', ctx);
      const h = els.tlSteps._html;
      expect(h).toContain('WhatsApp 4 · онлайн-запись 2');   // общий счёт, как «Обращения» у героя
      expect(h).toContain('<span class="num">6</span>');
      expect(h).toContain('<span class="num">3</span>');     // записались 2 + 1 (не 4)
      expect(h).toContain('50% · на ' + money(18000));       // 3 из 6; bookedSum 15 000 + 3 000
      expect(h).toContain('<span class="num">1</span>');     // пришли 1 + 0 (не 3)
      expect(h).toContain('33% записавшихся');               // 1 из 3
      expect(h).toContain('<span class="num">' + (15000).toLocaleString('ru-RU') + '<span class="cur">');   // 12 000 + 3 000 (не 29 000)
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });

  it('карточка скрыта у не-салонного тенанта, даже если taplinkFunnel пришёл', async () => {
    const saved = withTap();
    try {
      const { els, ctx } = runDashboard();
      await sleep(50);
      expect(els.tlSec.hidden).toBe(false);
      vm.runInContext('TENANT = { crmType: "amocrm" }; renderTaplink();', ctx);
      expect(els.tlSec.hidden).toBe(true);
      expect(els.tlSteps._html).toBe('');
    } finally { SALON_FIXTURES['crm-leads'] = saved; }
  });
});

// cmpInsights — «Выводы» над таблицей. Функция чистая: исполняем тело ИЗ Index.html (точка правды
// рендера) на статичных агрегатах, как dashboard-totals.test.ts делает с computeTotals.
describe('cmpInsights — три карточки-фильтра из тех же агрегатов', () => {
  const fn = () => {
    const m = INDEX.match(/function cmpInsights\(camps, avgCpl\)\{([\s\S]*?)\n\}/);
    if (!m) throw new Error('в Index.html не найдена cmpInsights — тест устарел вместе с кодом');
    // eslint-disable-next-line no-new-func
    return (camps: any[], avgCpl: number) => Function('camps', 'avgCpl', m[1])(camps, avgCpl);
  };

  it('лучшая окупаемость / тратит без записей / дороже всего заявка', () => {
    const ins = fn()([
      { name: 'A', agg: { crm_leads: 12, qualified: 3, sales: 2, revenue: 96000, spend_kzt: 80000, romi: 20, cpl_crm: 6666 } },
      { name: 'B', agg: { crm_leads: 14, qualified: 0, sales: 0, revenue: 0, spend_kzt: 45000, romi: -100, cpl_crm: 3214 } },
      { name: 'C', agg: { crm_leads: 5, qualified: 1, sales: 0, revenue: 0, spend_kzt: 20000, romi: -100, cpl_crm: 4000 } },
    ], 4000);
    // «Лучшая»: записи ≥ 2, максимум ROAS; возврат — то же деление, что у героя (96000/80000 = 1.2)
    expect(ins.best && ins.best.name).toBe('A');
    expect(Math.round(ins.best.romi)).toBe(20);
    expect(Math.round(ins.best.ret * 100)).toBe(120);
    // «Тратит без записей»: заявки ≥ 10 и ноль записей → только B; сумма расхода и заявок
    expect(ins.leak && ins.leak.names).toEqual(['B']);
    expect(ins.leak.count).toBe(1);
    expect(ins.leak.req).toBe(14);
    expect(ins.leak.spend).toBe(45000);
    // «Дороже всего заявка»: максимум cpl_crm из агрегатов; K — к средней по рекламе (t.cpl_crm)
    expect(ins.dear && ins.dear.name).toBe('A');
    expect(Math.round(ins.dear.cpl)).toBe(6666);
    expect(Math.round(ins.dear.k * 10)).toBe(17); // 6666/4000 ≈ 1.7 раза
  });

  it('правило не сработало — карточки нет; не сработало ни одно — всё null', () => {
    // C: 1 запись — для «Лучшей» мало (нужно ≥ 2); заявок < 10 — «Тратит» молчит
    const ins = fn()([
      { name: 'C', agg: { crm_leads: 5, qualified: 1, sales: 0, revenue: 0, spend_kzt: 20000, romi: -100, cpl_crm: 4000 } },
    ], 4000);
    expect(ins.best).toBe(null);
    expect(ins.leak).toBe(null);
    expect(ins.dear).toBe(null); // одна кампания с ценой заявки: «дороже средней» не с чем сравнить (27.10: писало «в 0,4 раза дороже»)
    // ни расходов (нет цены заявки), ни порогов → ни одна карточка
    const none = fn()([
      { name: 'E', agg: { crm_leads: 5, qualified: 0, sales: 0, revenue: 0, spend_kzt: 0, romi: 0, cpl_crm: 0 } },
    ], 4000);
    expect(none.best).toBe(null);
    expect(none.leak).toBe(null);
    expect(none.dear).toBe(null);
  });
});

// «Рекомендации» на Обзоре (ТЗ 5.2): buildRecommendations исполняется ИЗ собранного дашборда
// (замыкание на живые L/unit/fmt) — на реальных данных стенда и на синтетике.
describe('buildRecommendations — до трёх карточек из тех же чисел', () => {
  it('на салонном стенде ровно одна карточка «Ждут визита»: 1 запись ≈ 30 000 ₸ (awaiting × средний чек)', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    // блок отрисован и виден: правило «Ждут визита» сработало (awaiting=1, visits=3)
    expect(els.recSec.hidden).toBe(false);
    expect(els.recRow._html).toContain('Ждут визита');
    // числа — те же, что в разделе: awaiting=1 × (revenue 90 000 ÷ visits 3) = 30 000 ₸
    const camps = sandbox.cmpCampItemsOf(sandbox.buildTree(sandbox.visibleRows()));
    const t = sandbox.computeTotals(sandbox.visibleRows());
    const recs = sandbox.buildRecommendations(camps, t, 'altegio');
    expect(recs).toHaveLength(1);
    expect(recs[0].k).toBe('visit');
    expect(recs[0].text).toContain('1 запись');
    expect(recs[0].text).toContain('≈ ' + (30000).toLocaleString('ru-RU') + ' ₸');
    expect(recs[0].btn).toBe(null); // раздела записей нет — кнопки без действия не делаем
  });

  it('синтетика: «Проверить» + «Окупается» + «Ждут визита» — тексты, суммы, порядок приоритета', async () => {
    const { sandbox } = runDashboard();
    await sleep(50);
    const camps = [
      { name: 'A', agg: { crm_leads: 12, qualified: 0, sales: 0, revenue: 0, spend_kzt: 50000, romi: -100, cpl_crm: 4166 } },
      { name: 'B', agg: { crm_leads: 15, qualified: 0, sales: 0, revenue: 0, spend_kzt: 30000, romi: -100, cpl_crm: 2000 } },
      { name: 'C', agg: { crm_leads: 9, qualified: 3, sales: 2, revenue: 150000, spend_kzt: 40000, romi: 275, cpl_crm: 4444 } },
      { name: 'D', agg: { crm_leads: 4, qualified: 2, sales: 1, revenue: 60000, spend_kzt: 50000, romi: 20, cpl_crm: 12500 } }, // ROAS < 1,5 — мимо
    ];
    const totals = { awaiting: 2, visits: 4, revenue: 210000 };
    const recs = sandbox.buildRecommendations(camps, totals, 'altegio');
    expect(recs.map((r: any) => r.k)).toEqual(['check', 'roi', 'visit']); // порядок приоритета 1-2-3
    // «Проверить»: A и B, 80 000 ₸, 27 обращений, ни одной записи; кнопка включает вывод «Тратит без записей»
    expect(recs[0].text).toContain('A и B');
    expect(recs[0].text).toContain((80000).toLocaleString('ru-RU') + ' ₸');
    expect(recs[0].text).toContain('27 обращений');
    expect(recs[0].text).toContain('ни одной записи');
    expect(recs[0].ins).toBe('leak');
    // «Окупается»: только C (ROAS 3,75× ≥ 1,5, записей 3 ≥ 2); D с ROAS 1,2× не входит
    expect(recs[1].text).toContain('C:');
    expect(recs[1].text).toContain((40000).toLocaleString('ru-RU') + ' ₸');
    expect(recs[1].text).toContain((150000).toLocaleString('ru-RU') + ' ₸');
    expect(recs[1].ins).toBe('best');
    expect(recs[1].text).not.toContain('D');
    // «Ждут визита»: 2 записи × (210 000 ÷ 4) = 105 000 ₸
    expect(recs[2].text).toContain('2 записи');
    expect(recs[2].text).toContain('≈ ' + (105000).toLocaleString('ru-RU') + ' ₸');
  });

  it('crm-словарь: «ни одной сделки», карточки «Ждут визита» нет; не сработало ни одно — блок скрыт', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    const camps = [
      { name: 'A', agg: { crm_leads: 12, qualified: 0, sales: 0, revenue: 0, spend_kzt: 50000, romi: -100, cpl_crm: 4166 } },
    ];
    const recs = sandbox.buildRecommendations(camps, { awaiting: 5, visits: 2, revenue: 100000 }, 'crm');
    expect(recs).toHaveLength(1);
    expect(recs[0].k).toBe('check');
    expect(recs[0].text).toContain('ни одной продажи'); // crm: записи → продажи из активного словаря (выигранные — «продажи»)
    expect(recs[0].text).toContain('12 заявок');         // у CRM первая ступень остаётся «заявками»
    // «Ждут визита» только для altegio: crm-вариант не даёт карточку даже с ждущими
    expect(recs.some((r: any) => r.k === 'visit')).toBe(false);
    // ни одно правило не сработало → пусто → блок скрыт целиком
    expect(sandbox.buildRecommendations([], { awaiting: 0, visits: 0, revenue: 0 }, 'altegio')).toHaveLength(0);
    sandbox.renderRec([]);
    expect(els.recSec.hidden).toBe(true);
  });
});

// Итоги недели (ТЗ 5.4): границы пн–вс по Алматы (UTC+5). Чистая cmpWeekRange(nowMs) — точки
// из ТЗ: сегодня четверг 22.10.2026 → завершённая 12–18.10, текущая 19–25.10, прошло 4 дня;
// 23:30 UTC 22.10 — по Алматы уже 23.10 (пятница), прошло 5.
function sandboxed(){ return runDashboard().sandbox; }
describe('cmpWeekRange — неделя пн–вс по Алматы', () => {
  it('четверг 22.10.2026: завершённая 12–18.10, текущая 19–25.10, 4 дня из 7', () => {
    const wr = sandboxed().cmpWeekRange(new Date('2026-10-22T12:00:00Z').getTime()); // 18:00 Алматы, четверг
    expect(wr.prev).toEqual({ from: '2026-10-12', to: '2026-10-18' });
    expect(wr.cur).toEqual({ from: '2026-10-19', to: '2026-10-25' });
    expect(wr.daysPassed).toBe(4);
    expect(wr.prev2).toEqual({ from: '2026-10-05', to: '2026-10-11' }); // источник дельт
  });

  it('граница по Алматы: 23:30 UTC 22.10 — уже пятница 23.10, 5 дней из 7', () => {
    const wr = sandboxed().cmpWeekRange(new Date('2026-10-22T23:30:00Z').getTime());
    expect(wr.cur.from).toBe('2026-10-19');   // понедельник той же недели
    expect(wr.daysPassed).toBe(5);
    expect(wr.prev).toEqual({ from: '2026-10-12', to: '2026-10-18' });
  });

  it('понедельник: прошлой неделей считается 7 дней назад, прошёл 1 день', () => {
    const wr = sandboxed().cmpWeekRange(new Date('2026-10-19T06:00:00Z').getTime()); // 12:00 Алматы, пн
    expect(wr.prev).toEqual({ from: '2026-10-12', to: '2026-10-18' });
    expect(wr.daysPassed).toBe(1);
  });
});

// Плитки и неделя на живом стенде: состав по салонному словарю, неделя грузится тем же шимом.
describe('плитки показателей и «Итоги недели» на стенде', () => {
  it('плитки — из салонного словаря, без записей Altegio плитки доли нет; подпись сравнения', async () => {
    const { els } = runDashboard();
    await sleep(50);
    expect(els.recTilesSec.hidden).toBe(false);
    expect(els.recTiles._html).toContain('Средний чек');   // avg_check (SALON_M)
    expect(els.recTiles._html).toContain('Визиты');         // подпись — из активного словаря (M.visits)
    expect(els.recTiles._html).toContain('Не пришли');
    expect(els.recTiles._html).toContain('₸');              // у среднего чека валюта
    // recordsSummary теперь пробрасывается шимом (данные графика «по дням», 22.10) —
    // плитка «Доля записей по кнопке в объявлении» на стенде появилась
    expect(els.recTiles._html).toContain('Доля записей по кнопке в объявлении');
    // дата начала сравнения впереди — «появится», позади — «с …»: какая именно, зависит от сегодняшнего дня, поэтому тут обе формы
    expect(els.recTilesNote.textContent).toMatch(/^Сравнение (появится|с прошлым периодом: с) \d\d\.\d\d\.\d{4}$|^Сравнение с прошлым периодом: с \d/);
  });

  it('подпись сравнения: дата впереди — «Сравнение появится …», дата позади — прежняя подпись; ru и kk', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    // начало аналитики в 2099: сравнение точно впереди (период 30 дней по умолчанию → 2099-02-01)
    vm.runInContext('ANALYTICS_SINCE = "2099-01-01"; renderTiles(LAST_TOT);', ctx);
    expect(els.recTilesNote.textContent).toBe('Сравнение появится 01.02.2099');
    vm.runInContext('setLang("kk"); renderTiles(LAST_TOT);', ctx);
    expect(els.recTilesNote.textContent).toBe('Салыстыру 01.02.2099 күні пайда болады');
    vm.runInContext('setLang("ru");', ctx);
    // начало аналитики в 2020, период 10–20.01.2020 (11 дней): сравнение уже возможно с 12.01.2020
    vm.runInContext('ANALYTICS_SINCE = "2020-01-01"; document.getElementById("from").value = "2020-01-10"; document.getElementById("to").value = "2020-01-20"; renderTiles(LAST_TOT);', ctx);
    expect(els.recTilesNote.textContent).toBe('Сравнение с прошлым периодом: с 12.01.2020');
  });

  it('неделя грузится тем же шимом: сетка с ROAS, строка текущей недели, полоска из 7', async () => {
    const { els } = runDashboard();
    await sleep(80); // два отдельных запроса недели через шим
    expect(els.weekSec.hidden).toBe(false);
    expect(els.wkGrid._html).toContain('ROAS');
    expect((els.wkGrid._html.match(/class="wk-cell[ "]/g) || []).length).toBe(6); // 5 метрик + ROAS
    expect(els.wkProg._html.match(/<i/g)?.length).toBe(7);
    expect(els.wkRange.textContent).toMatch(/\d{2}–\d{2} \S+/);   // «12–18 октября»
    expect(els.wkCurT.textContent).toContain('идёт:');
  });
});

// Регресс 23.10: секции недели и прогноза в разметке hidden, а браузер не сообщает пересечение
// для display:none — наблюдатель молчал, неделя и прогноз не грузились НИКОГДА. Фейковый IO
// здесь ведёт себя как браузер: пересечение есть только у видимого элемента.
describe('неделя и прогноз: отложенная загрузка при секциях hidden в разметке', () => {
  it('скелетон виден до прокрутки, наблюдается видимая секция; после прокрутки данные дорисованы', async () => {
    const observed: { io: any; el: any; hiddenAtObserve: boolean }[] = [];
    class FakeIO {
      cb: any;
      constructor(cb: any) { this.cb = cb; }
      observe(el: any) { observed.push({ io: this, el, hiddenAtObserve: el.hidden }); }
      disconnect() {}
    }
    const { els, ctx } = runDashboard({ IO: FakeIO, hidden: ['weekSec', 'fcSec'] });
    await sleep(50);
    expect(observed.map((o) => o.el.id).sort()).toEqual(['fcSec', 'weekSec']);
    for (const o of observed) expect(o.hiddenAtObserve, o.el.id + ' скрыт в момент observe').toBe(false);
    expect(els.wkGrid._html).toContain('wk-skel');   // до прокрутки — скелетон, запросов недели нет
    expect(els.fcRows._html).toContain('wk-skel');
    // пересечение — только у секции видимой страницы (как в браузере: чужие страницы display:none)
    const onPage = (o: any, page: string) => !o.el.hidden && (page === 'fc') === (o.el.id === 'fcSec');
    for (const o of observed) o.io.cb([{ isIntersecting: onPage(o, 'overview') }]);   // открыт «Обзор»: наблюдатель недели срабатывает
    await sleep(150);
    expect((els.wkGrid._html.match(/class="wk-cell[ "]/g) || []).length).toBe(6);
    expect(els.fcRows._html).toContain('wk-skel');   // прогноз ждёт свою страницу
    vm.runInContext('showPage("fc");', ctx);
    for (const o of observed) o.io.cb([{ isIntersecting: onPage(o, 'fc') }]);   // открыты «Прогнозы»
    await sleep(150);
    expect(els.fcRows._html).toContain('≈');
    expect(els.fcRows._html).not.toContain('wk-skel');
  });
});

// Приёмка недели: состояния «грузится»/«ошибка», «Повторить», фильтры экрана на данных недели.
function setWeekFake(sandbox: any, fn: (from: string, to: string) => any) {
  sandbox.google = { script: { run: (() => {
    let ok: any = null;
    const api: any = {
      withSuccessHandler(f: any) { ok = f; return api; },
      withFailureHandler() { return api; },
      getDashboardData(from: string, to: string) { ok(fn(from, to)); return api; },   // синхронно — детерминированно для теста
    };
    return api;
  })() } };
}

describe('итоги недели: ошибка, «Повторить», фильтры экрана', () => {
  it('сбой запроса → «Итоги недели не загрузились» + «Повторить»; после успеха — 6 ячеек', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    // подменяем транспорт недели: ответ ok:false — блок НЕ должен зависнуть на скелетоне
    setWeekFake(sandbox, () => ({ ok: false }));
    sandbox.loadWeek();
    await sleep(10);
    expect(els.wkGrid._html).toContain('Итоги недели не загрузились');
    expect(els.wkGrid._html).toContain('js-wkretry');   // кнопка «Повторить» на месте
    // «Повторить» — тот же loadWeek при восстановившемся транспорте
    setWeekFake(sandbox, () => ({ ok: true, rows: sandbox.visibleRows() }));
    sandbox.loadWeek();
    await sleep(10);
    expect((els.wkGrid._html.match(/class="wk-cell[ "]/g) || []).length).toBe(6);
    expect(els.wkGrid._html).not.toContain('Итоги недели не загрузились');
  });

  it('неделя считается по фильтрам экрана: исключённая кампания уменьшает расход недели', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    // до исключения: расход недели = весь период (110 000 ₸)
    sandbox.renderWeekState();
    expect(els.wkGrid._html).toContain((110000).toLocaleString('ru-RU'));
    // исключаем «Маникюр 7 990» (80 000 ₸) — та же фильтрация, что у героя
    vm.runInContext('CAMP_OFF.add("Маникюр 7 990"); renderWeekState();', ctx);
    expect(els.wkGrid._html).toContain((30000).toLocaleString('ru-RU'));
    expect(els.wkGrid._html).not.toContain((80000).toLocaleString('ru-RU'));
  });

  it('подпись сравнения плиток: пустая, когда прошлый период уже после начала аналитики', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    expect(els.recTilesNote.textContent).toMatch(/^Сравнение (появится|с прошлым периодом)/); // период 30 дней: прошлый частично до 01.10
    // однодневный свежий период: прошлый день (19.10) после начала аналитики (01.10) — подписи нет
    vm.runInContext('document.getElementById("from").value="2026-10-20"; document.getElementById("to").value="2026-10-20"; render();', ctx);
    expect(els.recTilesNote.textContent).toBe('');
  });

  it('прочерк без валюты: «Средний чек» без визитов — «—» без ₸', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    sandbox.renderTiles({ visits: 0, revenue: 0, no_show: 0 });
    expect(els.recTiles._html).toContain('<span class="num num-m">—</span>');
    expect(els.recTiles._html).not.toContain('—<span class="cur"');
  });
});

// График по дням (ТЗ 5.5): Σ столбиков = герою, фильтры общие, филиал, недели > 45 дней.
describe('график по дням', () => {
  it('Σ столбиков = числам героя: заявки, записи, расход', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    expect(els.chartSec.hidden).toBe(false);
    const ct = sandbox.chartTotals(), t = sandbox.computeTotals(sandbox.visibleRows());
    expect(ct.req).toBe(t.crm_leads);
    expect(ct.book).toBe(t.qualified);
    expect(ct.spend).toBe(t.spend_kzt);
    // скринридер-таблица с теми же числами и подсказка-подпись
    expect(els.chartTable._html).toContain('Данные по дням');
    expect(els.chartHintT.textContent).toContain('Нажмите на день, чтобы увидеть цифры');
  });

  it('исключённая кампания уменьшает суммы графика на её числа', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    const before = sandbox.chartTotals().spend;
    vm.runInContext('CAMP_OFF.add("Маникюр 7 990"); render();', ctx);
    const after = sandbox.chartTotals();
    const hero = sandbox.computeTotals(sandbox.visibleRows());
    expect(after.spend).toBe(hero.spend_kzt);   // тот же фильтр, что у героя
    expect(after.req).toBe(hero.crm_leads);
    expect(after.spend).toBeLessThan(before);
  });

  it('режим филиала: точек записей нет, легенда скрыта, подпись про общие заявки и расход', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('BRANCH = "1"; render();', ctx);
    expect(els.plotA._html).not.toContain('dotm');
    expect(els.lgBook.hidden).toBe(true);
    expect(els.chartBranchNote.hidden).toBe(false);
    expect(els.chartBranchNote.textContent).toContain('общие на оба филиала');
  });

  it('период больше 45 дней → столбики по неделям пн–вс, подпись «по неделям»', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    // аналитика сдвигается раньше периода — иначе ось обрезалась бы началом аналитики (01.10)
    vm.runInContext('ANALYTICS_SINCE="2026-06-01"; document.getElementById("from").value="2026-08-01"; document.getElementById("to").value="2026-10-22"; render();', ctx);
    const built = sandbox.cmpChartBuild();
    expect(built.weekly).toBe(true);
    expect(built.buckets.length).toBeLessThan(45);
    // каждый бакет-неделя начинается с понедельника, кроме первого (обрезан началом периода)
    built.buckets.forEach(function(b: any, i: number) {
      if(i===0) return;
      expect(new Date(b.from + 'T00:00:00Z').getUTCDay()).toBe(1); // пн
    });
    expect(els.chartSub.textContent).toBe('по неделям');
    expect((els.plotA._html.match(/class="ch-col[ "]/g) || []).length).toBeLessThan(45);
  });

  it('вид графика: высоты ≤ 100%, классы только с префиксом ch- (плюс служебные on/today)', async () => {
    const { els } = runDashboard();
    await sleep(50);
    [els.plotA._html, els.plotB._html].forEach(function(html: string) {
      // шкала Y кончается выше пика: ни один столбик не выше 100%
      const heights = [...html.matchAll(/class="ch-bar[^"]*" style="height:([\d.]+)%"/g)].map((m) => Number(m[1]));
      expect(heights.length).toBeGreaterThan(0);
      heights.forEach(function(h) { expect(h).toBeLessThanOrEqual(100); });
      // подпись пика живёт внутри области (bottom ≤ 100%)
      [...html.matchAll(/class="ch-vl" style="bottom:calc\(([\d.]+)%/g)].forEach((m) => expect(Number(m[1])).toBeLessThan(100));
      // никакой класс графика не остался без префикса ch- (служебные: on, today)
      [...html.matchAll(/class="([^"]+)"/g)].forEach(function(m) {
        m[1].split(' ').forEach(function(cls: string) {
          expect(cls === 'on' || cls === 'today' || cls.indexOf('ch-') === 0).toBe(true);
        });
      });
    });
  });
});

// Прогноз до конца месяца (ТЗ 5.6): границы месяца по Алматы и чистая функция прогноза.
describe('cmpFcRange и fcForecast — прогноз по Алматы', () => {
  it('сегодня 22.10.2026: факт 01–21.10 (без сегодня), темп 15–21.10, осталось 10 дней включая сегодня', () => {
    const r = sandboxed().cmpFcRange(new Date('2026-10-22T12:00:00Z').getTime(), null);
    expect(r.monthFrom).toBe('2026-10-01');
    expect(r.today).toBe('2026-10-22');
    expect(r.monthTo).toBe('2026-10-31');
    expect(r.pace).toEqual({ from: '2026-09-24', to: '2026-10-21' });   // темп-окно 28 полных дней
    expect(r.remaining).toBe(10);
    // факт — по вчерашний день: «сегодня» не должен считаться дважды (частично в факте + целиком в темпе)
    expect(r.factTo).toBe('2026-10-21');
    // начало аналитики внутри месяца — факт с 15.10
    const r2 = sandboxed().cmpFcRange(new Date('2026-10-22T12:00:00Z').getTime(), '2026-10-15');
    expect(r2.factFrom).toBe('2026-10-15');
    const r3 = sandboxed().cmpFcRange(new Date('2026-10-22T12:00:00Z').getTime(), '2026-09-01');
    expect(r3.factFrom).toBe('2026-10-01');
  });

  it('fcForecast: факт 10, темп 1/день, 16 дней осталось → 26; <30 записей — низкая точность; факт 0 — выручки нет', () => {
    const fc = sandboxed().fcForecast(10, 50000, [1,1,1,1,1,1,1], 16);
    expect(fc.booked).toBe(26);
    expect(fc.lo).toBe(26);      // std = 0 → диапазон схлопывается, но не ниже факта
    expect(fc.hi).toBe(26);
    expect(fc.rev).toBe(26 * Math.round(50000 / 10));
    // диапазон выручки — тот же диапазон записей × выручка на запись (5000 ₸)
    expect(fc.revLo).toBe(26 * 5000);
    expect(fc.revHi).toBe(26 * 5000);
    expect(fc.accLow).toBe(true); // 10 записей < 30
    const zero = sandboxed().fcForecast(0, 0, [1,2,3,4,5,6,7], 10);
    expect(zero.rev).toBe(null);  // записей в факте 0 — выручку не прогнозируем
    expect(zero.revLo).toBe(null);
    expect(zero.revHi).toBe(null);
    // темп с разбросом → диапазон шире точки, но не ниже факта (13 заявок за 7 дней → 37)
    const wide = sandboxed().fcForecast(20, 100000, [1,1,1,1,1,1,7], 9);
    expect(wide.booked).toBe(37);
    expect(wide.lo).toBeGreaterThanOrEqual(20);
    expect(wide.hi).toBeGreaterThan(wide.lo);
    // диапазон выручки повторяет диапазон записей (5 000 ₸ на запись), lo ≤ точка ≤ hi
    expect(wide.revLo).toBeLessThanOrEqual(wide.rev);
    expect(wide.revHi).toBeGreaterThanOrEqual(wide.rev);
  });
});

// Филиалы (ТЗ 5.8): строки из byBranch, доли в сумме 100%, выбор филиала.
describe('блок «Филиалы»', () => {
  it('две строки, Σ долей 100%; выбранный филиал подсвечен', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    expect(els.brSec.hidden).toBe(false);
    expect((els.brRows._html.match(/class="br-item/g) || []).length).toBe(2);
    const widths = [...els.brRows._html.matchAll(/class="br-fill" style="width:(\d+)%"/g)].map((m) => Number(m[1]));
    expect(widths.reduce((s, w) => s + w, 0)).toBe(100); // 75% + 25%
    // выбор филиала (клик ставит BRANCH и перерисовывает) — подсветка на выбранном
    vm.runInContext('BRANCH = "1"; renderBr();', ctx);
    expect(els.brRows._html).toContain('br-item js-br on');
    vm.runInContext('BRANCH = ""; renderBr();', ctx);
    expect(els.brRows._html).not.toContain('br-item js-br on');
  });

  it('прогноз на стенде: заголовок до конца месяца, строки «Записи»/«Выручка», «позже» при <30 записей', async () => {
    const { els } = runDashboard();
    await sleep(80); // факт + темп (если окно темпа вне месяца — второй запрос)
    expect(els.fcSec.hidden).toBe(false);
    expect(els.fcTitle.textContent).toContain('Прогноз до 31 октября');
    expect(els.fcRows._html).toContain('Записи');
    expect(els.fcRows._html).toContain('≈');
    expect(els.fcRows._html).toContain('Выручка');
    expect(els.fcRows._html).toContain('позже');       // в фикстуре 4 записи < 30
    expect(els.fcRows._html).toContain('Сейчас 4');
  });
});

// Пиксель Meta (ТЗ 5.7): статус из /api/tenant/capi/status (транспорт подменяется — детерминированно).
function setPxFake(sandbox: any, value: any) {
  sandbox.google = { script: { run: (() => {
    let ok: any = null;
    const api: any = {
      withSuccessHandler(f: any) { ok = f; return api; },
      withFailureHandler() { return api; },
      getCapiStatus() { ok(value); return api; },   // синхронно — детерминированно для теста
    };
    return api;
  })() } };
}
describe('блок «Пиксель Meta»', () => {
  const PX_OK = { connected: true, pixel: '12345678904821', sent: { total: 7, byEvent: { Lead: 5, Purchase: 2 } }, lastSentAt: '2026-10-22T09:12:00Z' };
  // события Luma на бою: пользовательские StageUpdate_* по статусам записи Altegio
  const STAGE = 'StageUpdate_zapisi_vizity_altegio_';
  const PX_LUMA = { connected: true, pixel: '12345678904821', sent: { total: 14, byEvent: {
    [STAGE + 'zapisalsya_ozhidanie_vizita']: 6, [STAGE + 'klient_podtverdil_zapis']: 4,
    [STAGE + 'prishel_usluga_okazana_prodazha']: 3, [STAGE + 'ne_prishel_otmenena']: 1 } }, lastSentAt: '2026-10-22T09:12:00Z' };
  const cells = (html: string) => (html.match(/<span class="px-n" role="cell">[^<]*<\/span>/g) || []).map((c) => c.replace(/<[^>]+>/g, ''));

  it('подключён: таблица «Событие / Когда отправляем / Отправлено за период», «Всего 7», «…4821»', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    setPxFake(sandbox, PX_OK);
    sandbox.loadPx();
    expect(els.pxSec.hidden).toBe(false);
    expect(els.pxStatus._html).toContain('Подключён');
    const h = els.pxBody._html;
    expect(h).toContain('role="table"');
    for (const t of ['Событие', 'Когда отправляем', 'Отправлено за период', 'Запись <span class="px-en">Lead</span>', 'Визит <span class="px-en">Purchase</span>', 'Когда клиент записался', 'Когда клиент пришёл на визит', 'Всего']) expect(h, t).toContain(t);
    expect(cells(h)).toEqual(['5', '2', '7']);   // две строки событий и Σ
    expect(h).toContain('Последняя отправка: 22.10, 14:12');   // UTC+5
    expect(els.pxId.textContent).toContain('…4821');
    expect(els.pxFoot.hidden).toBe(false);
    // строка-пояснение: почему события пикселя не равны цифрам воронки
    expect(els.pxNote.textContent).toBe('Считаем по дню отправки. Каждая запись даёт одно событие. Уходят только записи из рекламных переписок.');
    expect(els.pxNote.hidden).toBe(false);
  });

  it('все имена из byEvent: StageUpdate_* — названием этапа, полное имя в title', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    setPxFake(sandbox, PX_LUMA);
    sandbox.loadPx();
    const h = els.pxBody._html;
    expect(cells(h)).toEqual(['6', '4', '3', '1', '14']);
    for (const name of Object.keys(PX_LUMA.sent.byEvent)) {
      expect(h, name).toContain('title="' + name + '"');
    }
    expect(h).toContain('>Zapisi vizity altegio zapisalsya ozhidanie vizita<');   // после префикса, «_» → пробелы, заглавная
    expect(h).toContain('>Zapisi vizity altegio ne prishel otmenena<');
    expect(h).toContain('Когда клиент переходит на этот этап воронки');
    expect(h).not.toContain('>StageUpdate_');
  });

  it('смесь Lead/Purchase и StageUpdate_*; имя вне известных показывается как есть', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    setPxFake(sandbox, { connected: true, pixel: null, sent: { total: 9, byEvent: { Lead: 5, Purchase: 2, StageUpdate_novaya_2023_kachestvennye_lidy: 1, CustomThing: 1 } }, lastSentAt: null });
    sandbox.loadPx();
    const h = els.pxBody._html;
    expect(cells(h)).toEqual(['5', '2', '1', '1', '9']);
    expect(h).toContain('Запись <span class="px-en">Lead</span>');
    expect(h).toContain('>Novaya 2023 kachestvennye lidy<');
    expect(h).toContain('>CustomThing<');
    expect(h).not.toContain('Последняя отправка');   // нет lastSentAt — строки нет
  });

  it('подключён, но за период ничего не ушло: одна строка «ничего не отправлено» и «Всего 0»', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    setPxFake(sandbox, { connected: true, pixel: '12345678904821', sent: { total: 0, byEvent: {} }, lastSentAt: null });
    sandbox.loadPx();
    expect(els.pxBody._html).toContain('За период ничего не отправлено');
    expect(cells(els.pxBody._html)).toEqual(['0']);
  });

  it('не подключён: статус и одна строка про менеджера, без таблицы, кнопки и подвала', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    setPxFake(sandbox, { connected: false, pixel: null, sent: null, lastSentAt: null });
    sandbox.loadPx();
    expect(els.pxStatus._html).toContain('Не подключён');
    expect(els.pxBody._html).toBe('<p class="px-manager">Пиксель подключает ваш менеджер</p>');
    expect(els.pxFoot.hidden).toBe(true);
  });

  it('kk: колонки, слова словаря и строка про менеджера по-казахски; ни одного пустого ключа', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('setLang("kk");', ctx);
    setPxFake(sandbox, PX_OK);
    sandbox.loadPx();
    const h = els.pxBody._html;
    for (const t of ['Оқиға', 'Қашан жібереміз', 'Кезең ішінде жіберілді', 'Жазылу <span class="px-en">Lead</span>', 'Келу <span class="px-en">Purchase</span>', 'Барлығы', 'Клиент жазылғанда', 'Meta-ға не береміз']) expect(h, t).toContain(t);
    expect(h).not.toMatch(/undefined|NaN|\{[a-z]+\}/);
    setPxFake(sandbox, { connected: false, pixel: null, sent: null, lastSentAt: null });
    sandbox.loadPx();
    expect(els.pxBody._html).toContain('Пиксельді сіздің менеджеріңіз қосады');
  });

  it('«Как подключить» убрана совсем: ни кнопки, ни листа, ни текстов; страница общая — слова «Radar» нет', () => {
    for (const t of ['id="pxHow"', 'pxSheetRoot', 'pxSheet', 'Как подключить пиксель', 'px_how', 'px_sheet']) expect(INDEX, t).not.toContain(t);
    expect(INDEX).not.toMatch(/px_manager:[^\n]*Radar/i);
  });

  it('«Что передаём в Meta» совпадает с полями buildEvent из capi.ts (в обе стороны)', async () => {
    const capi = readFileSync(resolve(here, 'services/capi.ts'), 'utf8');
    const body = capi.slice(capi.indexOf('export function buildEvent'), capi.indexOf('export interface SendResult'));
    // что buildEvent кладёт в событие: ключи ev и user_data
    const fields = new Set<string>();
    for (const m of body.matchAll(/user_data\.(\w+)\s*=/g)) fields.add('user_data.' + m[1]);
    for (const m of body.matchAll(/\bev\.(\w+)\s*=/g)) fields.add(m[1]);
    const lit = body.slice(body.indexOf('const ev'), body.indexOf('};', body.indexOf('const ev')));
    for (const m of lit.matchAll(/^\s+(\w+)\s*[:,]/gm)) fields.add(m[1]);
    fields.delete('user_data');
    // строка экрана → какие поля buildEvent она обещает
    const rows: Record<string, string[]> = {
      px_f_event: ['event_name', 'event_time'],
      px_f_phone: ['user_data.ph'],
      px_f_ctwa: ['user_data.ctwa_clid'],
      px_f_eventid: ['event_id'],
      px_f_value: ['custom_data'],
    };
    // служебные константы (всегда одинаковые, клиенту ничего не говорят) строкой не показываем
    // + режим business_messaging (WABA, выкл по умолчанию): канал и id самого бизнеса (WABA, страница) — не данные клиента
    const technical = ['action_source', 'event_source_url', 'messaging_channel', 'user_data.whatsapp_business_account_id', 'user_data.page_id'];
    const promised = new Set(Object.values(rows).flat());
    for (const f of promised) expect(fields.has(f), 'поле ' + f + ' есть в buildEvent').toBe(true);
    for (const f of fields) expect(promised.has(f) || technical.includes(f), 'поле ' + f + ' показано на экране или служебное').toBe(true);
    // и экран рисует ровно эти строки
    const { els, sandbox } = runDashboard();
    await sleep(50);
    setPxFake(sandbox, PX_OK);
    sandbox.loadPx();
    const li = (els.pxBody._html.match(/<li>[^<]*<\/li>/g) || []);
    expect(li.length).toBe(Object.keys(rows).length);
    expect(els.pxBody._html).toContain('SHA-256');
    expect(capi).toMatch(/function sha256|sha256\(/);   // «SHA-256» в тексте — не выдумка
  });

  it('null (старый сервер) → блок скрыт', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    setPxFake(sandbox, null);
    sandbox.loadPx();
    expect(els.pxSec.hidden).toBe(true);
  });
});

// Сверка с Altegio (ТЗ 5.10) и пояснения «i» (ТЗ 5.11).
describe('блок «Сверка с Altegio» и пояснения «i»', () => {
  it('фикстура 159 = 10 + 16 + 94 + 39: 4 строки, полоса, доли в сумме 100%', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('window.CRM.recordsSummary = { total: 159, adNew: 10, adRepeat: 16, organic: 94, unmatched: 39 }; renderAlt();', ctx);
    expect(els.altSec.hidden).toBe(false);
    expect(els.altN.textContent).toContain('159');
    expect((els.altList._html.match(/class="alt-row( has-sal)?"/g) || []).length).toBe(4); // строки источников (с колонками «весь салон» — has-sal)
    // Σ источников = total → строки «Расхождение» нет
    expect(els.altList._html).not.toContain('Расхождение');
    // полоса: 4 сегмента, flex пропорционален числам (10/16/94/39 из 159)
    const flexes = [...els.altStrip._html.matchAll(/flex:(\d+) 1 0/g)].map((m) => Number(m[1]));
    expect(flexes).toEqual([10, 16, 94, 39]);
    // доли в сумме 100%
    const shares = [...els.altList._html.matchAll(/>(\d+)%<\/span>/g)].map((m) => Number(m[1]));
    expect(shares.reduce((s, w) => s + w, 0)).toBe(100);
  });

  it('расхождение фикстуры → строка «Расхождение» (без молчаливой подгонки)', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('window.CRM.recordsSummary = { total: 100, adNew: 10, adRepeat: 16, organic: 94, unmatched: 39 }; renderAlt();', ctx);
    expect(els.altList._html).toContain('Расхождение');
    expect(els.altList._html).toContain('>-59<');   // разница total − Σ названа открыто, без подгонки
  });

  it('не altegio → блока нет', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('TENANT = { crmType: "amocrm" }; renderAlt();', ctx);
    expect(els.altSec.hidden).toBe(true);
  });

  it('нет recordsSummary → блока нет', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('window.CRM.recordsSummary = null; renderAlt();', ctx);
    expect(els.altSec.hidden).toBe(true);
  });

  it('выбранный филиал: сверка и плитка «Доля рекламы» — цифры филиала; «Все филиалы» — общие', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    // филиал «1»: 8 записей, из них с рекламы 4 (3 новых + 1 повторный) → «4 из 8 · 50%»
    vm.runInContext('BRANCH = "1"; renderTiles(LAST_TOT); renderAlt();', ctx);
    expect(els.altSec.hidden).toBe(false);
    expect(els.altN.textContent).toBe('Записей создано за период: 8');
    expect(els.recTiles._html).toContain('4 из 8 · 50%');
    expect(els.recTiles._html).not.toContain('6 из 14');
    // «Все филиалы»: те же блоки — общие цифры, как раньше
    vm.runInContext('BRANCH = ""; renderTiles(LAST_TOT); renderAlt();', ctx);
    expect(els.altN.textContent).toBe('Записей создано за период: 14');
    expect(els.recTiles._html).toContain('6 из 14 · 43%');
  });

  it('по филиалу нет сводки (старый сервер) — блок скрыт, а не показывает цифры всех филиалов', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('window.CRM.recordsSummaryByBranch = {}; BRANCH = "2"; renderTiles(LAST_TOT); renderAlt();', ctx);
    expect(els.altSec.hidden).toBe(true);
    expect(els.recTiles._html).not.toContain('Доля записей по кнопке в объявлении');
  });

  it('ровно 4 кнопки «i» на «Обзоре», тексты — дословно из ТЗ 5.11', async () => {
    const { els } = runDashboard();
    await sleep(50);
    const buttons = ['info-romi', 'info-share', 'info-acc', 'info-alt'];
    buttons.forEach(function(id) {
      expect(els[id], 'кнопка ' + id).toBeTruthy();
      expect(typeof els[id].onclick, 'onclick ' + id).toBe('function');
      els[id].onclick();   // открыть поповер
    });
    expect(els['hero-pop'].textContent).toContain('Сколько выручки приносит каждый 1 ₸ рекламы');
    expect(els['hero-pop'].textContent).toContain('100% — выручка равна расходу');
    expect(els['hero-pop'].textContent).not.toMatch(/ROMI|(?<!\d)0%/);
    expect(els['sharePop'].textContent).toContain('часть всех записей салона');
    expect(els['fcPop'].textContent).toContain('Прогноз по темпу последних дней');
    expect(els['altPop'].textContent).toContain('ни одна запись с рекламы не потерялась');
  });
});

// ҚАЗ-проход (ТЗ §12): словарная целостность и экран в казахском режиме.
// Стоп-лист — типичные русские подписи из ru-значений словарей; в kk-режиме их в видимых
// динамических блоках быть не должно (числа, ₸, ROMI и бренды — исключения по ТЗ).
describe('ҚАЗ: словари полны, в kk-режиме нет русских подписей', () => {
  const STOP = ['Заявки', 'Записались', 'Записи', 'Расход', 'Выручка', 'Нажмите', 'Прогноз', 'Филиалы',
    'Сверка', 'Итоги недели', 'Подключён', 'Отправлено', 'Точность', 'данные с', 'из 7', 'по неделям',
    'Окупаемость', 'Воронка', 'Комфортно', 'Готово к отправке', 'Последняя отправка', 'Дозреют', 'Ждут визита'];

  it('у каждой записи {ru, kk} во всех словарях kk непустой', () => {
    const { ctx } = runDashboard();
    const dump = JSON.parse(vm.runInContext(`JSON.stringify((function(){
      var out = {};
      function collect(obj, path) {
        if (!obj || typeof obj !== 'object') return;
        if (typeof obj.ru === 'string' && typeof obj.kk === 'string') { out[path] = { ru: obj.ru, kk: obj.kk }; return; }
        Object.keys(obj).forEach(function (k) { try { collect(obj[k], path + '.' + k); } catch (e) {} });
      }
      collect(UI, 'UI'); collect(M, 'M'); collect(SALON_M, 'SALON_M'); collect(ERR, 'ERR');
      collect(ST_LBL, 'ST_LBL'); collect(ST_TIP, 'ST_TIP'); collect(FB_ACC, 'FB_ACC'); collect(TT_ACC, 'TT_ACC');
      collect(FUNNEL_SRC, 'FUNNEL_SRC');
      Object.keys(FUNNEL_VOCAB).forEach(function (v) {
        Object.keys(FUNNEL_VOCAB[v].ru).forEach(function (key) {
          var r = FUNNEL_VOCAB[v].ru[key], k2 = FUNNEL_VOCAB[v].kk[key];
          if (typeof r === 'string') out['FUNNEL_VOCAB.' + v + '.' + key] = { ru: r, kk: String(k2 == null ? '' : k2) };
        });
      });
      ['cal_wd','cal_m','cal_m_gen'].forEach(function (name) {
        out['UI.' + name] = { ru: UI[name].ru.join('|'), kk: UI[name].kk.join('|') };
      });
      return out;
    })())`, ctx));
    const keys = Object.keys(dump);
    expect(keys.length).toBeGreaterThan(200); // словари реально прочитаны
    const empty = keys.filter(function(k){
      if(k === 'UI.tbl_swipe') return false; // намеренно пустой: подсказка свайпа убрана (решение 22.10), элемент скрыт
      return !dump[k].kk || !dump[k].kk.trim();
    });
    expect(empty, 'пустые kk: ' + empty.join(', ')).toEqual([]);
  });

  it('в kk-режиме в видимых блоках нет русских подписей из стоп-листа', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('setLang("kk"); render();', ctx);
    await sleep(10);
    const visible = ['hero-sum','src-label','cmpTbl','cmpFoot','cmpMList','recRow','recTiles','recTilesNote',
      'altN','altList','altStrip','wkGrid','wkRange','wkCurT','fcTitle','fcRows','fcFoot','brRows',
      'pxBody','pxStatus','chartSub','plotA','plotB','chartTable']
      .map(function(id){ return els[id] ? String(els[id]._html || els[id].textContent || '') : ''; })
      .join(' ');
    const found = STOP.filter(function(w){ return visible.indexOf(w) !== -1; });
    expect(found, 'русские подписи в kk: ' + found.join(', ')).toEqual([]);
  });
});

// Установка на телефон (замечание владельца 23.10 и поправка к нему): уведомление «Установите дашборд на телефон как
// приложение» со ссылкой на «Центр знаний» (/help/#install); на Android с beforeinstallprompt главная кнопка —
// «Установить» (настоящий prompt()); установлено (standalone) и компьютер — ничего; крестик — навсегда (dz-ios-hint).
// Шаги внутри дашборда не дублируются.
describe('установка на телефон: уведомление, «Установить», ссылки на «Центр знаний»', () => {
  const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
  // в разметке уведомление и кнопка «Установить» приходят с hidden; тур уже пройден (иначе он прячет уведомление: сначала тур)
  const HIDDEN = ['iosHint', 'iosHintGo'];
  const TOUR_DONE = { 'dz-tour': '1' };

  it('iPhone: уведомление показано, «Установить» нет, «Как установить» — обычная ссылка на статью', async () => {
    const { els, state } = runDashboard({ ua: IOS, hidden: HIDDEN, lsSeed: TOUR_DONE });
    await sleep(50);
    expect(state.errors, state.errors.join(' | ')).toEqual([]);
    expect(els.iosHint.hidden).toBe(false);
    expect(els.iosHintGo.hidden).toBe(true);
        expect(els.installAppBtn.hidden).toBe(false);
  });

  it('Android без события установки: уведомление есть, кнопки «Установить» нет', async () => {
    const { els } = runDashboard({ ua: ANDROID, hidden: HIDDEN, lsSeed: TOUR_DONE });
    await sleep(50);
    expect(els.iosHint.hidden).toBe(false);
    expect(els.iosHintGo.hidden).toBe(true);
  });

  it('Android с beforeinstallprompt: «Установить» вызывает настоящий prompt() и убирает уведомление', async () => {
    const { els, winOn } = runDashboard({ ua: ANDROID, hidden: HIDDEN, lsSeed: TOUR_DONE });
    await sleep(50);
    const cls = new Set<string>();   // заглушка classList не помнит классы: ведём учёт сами
    els.iosHint.classList.toggle = (c: string, on: boolean) => { if (on) cls.add(c); else cls.delete(c); };
    let prevented = 0, prompted = 0;
    const evt = { preventDefault() { prevented++; }, prompt() { prompted++; }, userChoice: Promise.resolve({ outcome: 'dismissed' }) };
    (winOn.beforeinstallprompt || []).forEach((fn: any) => fn(evt));
    expect((winOn.beforeinstallprompt || []).length, 'обработчик события установки навешан').toBeGreaterThan(0);
    expect(prevented).toBe(1);
    expect(els.iosHintGo.hidden).toBe(false);
    expect(cls.has('ih-has-go'), '«Установить» главная, «Как установить» второстепенная').toBe(true);
    expect(els.iosHint.hidden).toBe(false);
    (els.iosHintGo._on.click || []).forEach((fn: any) => fn({}));
    expect(prompted).toBe(1);
    expect(els.iosHint.hidden).toBe(true);
    // повторное нажатие не вызывает prompt() второй раз: событие одноразовое
    (els.iosHintGo._on.click || []).forEach((fn: any) => fn({}));
    expect(prompted).toBe(1);
  });

  it('уже установлено (standalone): ни уведомления, ни пункта «Установить на телефон»', async () => {
    const { els } = runDashboard({ ua: IOS, standalone: true, hidden: HIDDEN, lsSeed: TOUR_DONE });
    await sleep(50);
    expect(els.iosHint.hidden).toBe(true);
    expect(els.installAppBtn.hidden).toBe(true);
  });

  it('компьютер: уведомления нет', async () => {
    const { els } = runDashboard({ hidden: HIDDEN, lsSeed: TOUR_DONE });
    await sleep(50);
    expect(els.iosHint.hidden).toBe(true);
  });

  it('крестик закрывает навсегда: флаг dz-ios-hint, при следующем входе уведомления нет', async () => {
    const first = runDashboard({ ua: IOS, hidden: HIDDEN, lsSeed: TOUR_DONE });
    await sleep(50);
    expect(first.els.iosHint.hidden).toBe(false);
    (first.els.iosHintX._on.click || []).forEach((fn: any) => fn({}));
    expect(first.els.iosHint.hidden).toBe(true);
    expect(first.sandbox.localStorage.getItem('dz-ios-hint')).toBe('1');
    const next = runDashboard({ ua: IOS, hidden: HIDDEN, lsSeed: { ...TOUR_DONE, 'dz-ios-hint': '1' } });
    await sleep(50);
    expect(next.els.iosHint.hidden).toBe(true);
  });

  it('после тура уведомление не появляется на компьютере и в standalone (раньше показывалось на любом экране)', async () => {
    for (const o of [{}, { ua: IOS, standalone: true }]) {
      const { els, sandbox } = runDashboard({ ...o, hidden: HIDDEN, lsSeed: TOUR_DONE });
      await sleep(50);
      els.iosHint.hidden = true;
      sandbox.iosHintMaybe();
      expect(els.iosHint.hidden, JSON.stringify(o)).toBe(true);
    }
  });

  it('ссылки: «Как установить» и «Установить на телефон» ведут на /help/?lang=…#install, «Центр знаний» — на /help/?lang=…; язык из текущего', async () => {
    const { els, sandbox } = runDashboard({ ua: IOS, hidden: HIDDEN, lsSeed: TOUR_DONE });
    await sleep(50);
    const hrefs = () => ({ how: els.iosHintHow.getAttribute('href'), menu: els.installAppBtn.getAttribute('href'), sheet: els.helpSheet.getAttribute('href'), side: els.helpSide.getAttribute('href') });
    expect(hrefs()).toEqual({ how: '/help/?lang=ru#install', menu: '/help/?lang=ru#install', sheet: '/help/?lang=ru', side: '/help/?lang=ru' });
    sandbox.setLang('kk');
    expect(hrefs()).toEqual({ how: '/help/?lang=kk#install', menu: '/help/?lang=kk#install', sheet: '/help/?lang=kk', side: '/help/?lang=kk' });
  });

  it('разметка: ссылки — обычные <a href> в той же вкладке, шагов установки внутри дашборда нет', () => {
    for (const id of ['iosHintHow', 'installAppBtn', 'helpSheet', 'helpSide']) {
      const tag = new RegExp(`<a\\b[^>]*\\bid="${id}"[^>]*>`).exec(PAGE)?.[0] ?? '';
      expect(tag, `#${id}: ссылка есть`).toMatch(/\bhref="\/help\/\?lang=ru(#install)?"/);
      expect(tag, `#${id}: открывается в той же вкладке`).not.toMatch(/target=/);
    }
    expect(PAGE).not.toContain('ih-steps');
    expect(PAGE).not.toContain('Добавить на экран «Домой»');
  });

  it('слова: заголовок и кнопки на ru и kk, без длинного тире', async () => {
    for (const [lang, want] of [['ru', ['Установите дашборд на телефон как приложение', 'Как установить', 'Установить', 'Установить на телефон', 'Центр знаний']], ['kk', ['Дашбордты телефонға қолданба ретінде орнатыңыз', 'Қалай орнатуға болады', 'Орнату', 'Телефонға орнату', 'Білім орталығы']]] as const) {
      const { ctx } = runDashboard({ lsSeed: { lang } });
      await sleep(10);
      const got = ['inst_t', 'inst_how', 'inst_go', 'inst_menu', 'inst_help'].map((k) => vm.runInContext(`UI.${k}.${lang}`, ctx) as string);
      expect(got).toEqual(want);
      got.forEach((t: string) => expect(t).not.toContain('—'));
    }
  });
});

// Изоляция ошибок блоков «Обзора» (находка №1 predeploy-review, класс инцидента 21.10):
// throw внутри одного блока скрывает его секцию, НЕ роняет остальные и не показывает #errstate.
describe('изоляция ошибок блоков «Обзора»', () => {
  it('падение рендера графика: секция скрыта, остальные блоки отрисованы, #errstate нет', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('renderChart = function(){ throw new Error("boom"); }; render();', ctx);
    // сломанный блок скрыт
    expect(els.chartSec.hidden).toBe(true);
    // остальные блоки отрисованы
    expect(els.cmpTbl._html).toContain('<tr class="r');      // раздел «Кампании»
    expect(els.recRow._html.length).toBeGreaterThan(0);      // рекомендации
    expect(els.fcRows._html.length).toBeGreaterThan(0);      // прогноз
    expect(els.wkGrid._html.length).toBeGreaterThan(0);      // неделя
    // экрана ошибки нет — данные загружены, упал только блок
    expect((els.errstate && els.errstate._html) || '').toBe('');
  });

  it('после падения блока повторный render не ломается (блок остаётся скрыт)', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('renderChart = function(){ throw new Error("boom"); }; render(); render();', ctx);
    expect(els.chartSec.hidden).toBe(true);
    expect(els.cmpTbl._html).toContain('<table class="cmp"');
  });
});

// Аватар компании (ТЗ 8): avatarUrl → <img> в кружках; нет → инициалы.
describe('аватар компании в шапке', () => {
  it('есть avatarUrl → <img> в кружках шапки/сайдбара/листа', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('TENANT = { id: "t1", avatarUrl: "/media/tenants/t1/avatar-256.png?v=7", name: "T1" }; applyProject(); applyAvatar();', ctx);
    expect(els.avatarHead._html).toContain('<img class="avatar-img"');
    expect(els.avatarHead._html).toContain('avatar-256.png?v=7');
    expect(els.avatarSide._html).toContain('<img');
    expect(els.avatarSheet._html).toContain('<img');
    expect(els.avatarDeleteBtn.hidden).toBe(false);  // есть аватар → есть «Удалить аватар»
  });

  it('нет avatarUrl → инициалы, без <img>', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('TENANT = { id: "t1", avatarUrl: null, name: "T1" }; applyProject(); applyAvatar();', ctx);
    expect(els.avatarHead._html).not.toContain('<img');
    expect(els.avatarDeleteBtn.hidden).toBe(true);
  });
});

// Профилактика кликовых багов (выводы не работали: секция вне #cmpWrap).
describe('клики блока «Выводы» и чип фильтра', () => {
  function fakeInsEvent(dataIns: string) {
    return { target: { closest: (sel: string) => (sel === '.js-ins' ? { getAttribute: () => dataIns } : null) } };
  }

  it('у #cmpInsSec есть обработчик click; клик включает вывод, повторный — снимает', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    const onClicks = els.cmpInsSec._on.click;
    expect(onClicks && onClicks.length).toBeGreaterThan(0);   // обработчик навешен
    const handler = onClicks[onClicks.length - 1];
    handler(fakeInsEvent('best'));                            // клик по карточке «Окупается»
    vm.runInContext('render();', ctx);
    expect(els.cmpTbl._html).toContain('Маникюр 7 990');      // вывод «Окупается» — эта кампания
    expect(els.cmpTbl._html).not.toContain('Окрашивание 39 990');
    handler(fakeInsEvent('best'));                            // повторный клик — снять фильтр
    vm.runInContext('render();', ctx);
    expect(els.cmpTbl._html).toContain('Окрашивание 39 990');
  });

  it('текст чипа фильтра без «undefined»', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('CS.ins = "best"; render();', ctx);
    expect(els.cmpFltT.textContent).toContain('Фильтр: ');
    expect(els.cmpFltT.textContent).not.toContain('undefined');
  });

  it('kk: строка-итог героя содержит «өтінім»', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('setLang("kk"); render();', ctx);
    await sleep(10);
    expect(els['hero-sum']._html).toContain('өтінім');
  });
});

// Ошибка загрузки картинки → возврат к инициалам (запас onerror в разметке аватара)
describe('аватар: ошибка загрузки', () => {
  it('кружок с <img> несёт onerror и запасные инициалы', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('TENANT = { id: "t1", avatarUrl: "/media/tenants/t1/avatar-256.png?v=7", name: "T1" }; applyProject(); applyAvatar();', ctx);
    const img = els.avatarHead._html;
    expect(img).toContain('onerror');
    expect(img).toContain('data-av-ini');
  });
});

// Страницы (каркас приложений): showPage, hash, меню, «Сверка» у Altegio (записи) и у CRM (сделки по источникам).
describe('страницы: showPage, hash, меню', () => {
  const PAGES = ['overview', 'camps', 'creo', 'fc', 'pixel', 'recon'];
  const MENU = ['nav-overview', 'side-overview', 'nav-camps', 'side-camps', 'nav-creo', 'side-creo', 'nav-fc', 'side-fc', 'nav-more', 'side-pixel', 'more-pixel', 'side-recon', 'more-recon'];
  const pgOf = (ctx: any) => vm.runInContext('document.body.getAttribute("data-pg")', ctx);
  const current = (els: any) => MENU.filter((id) => els[id] && els[id].getAttribute('aria-current') === 'page').sort();

  it('разметка: у каждой секции своя страница, а CSS прячет секции чужих страниц', async () => {
    const { ctx } = runDashboard();
    const map = JSON.parse(vm.runInContext('JSON.stringify(PG_MAP)', ctx));
    // «Продажи» (sales) и «ИИ-РОП» (rop) — отдельные страницы со своими тестами (dashboard-sales.test.ts,
    // dashboard-rop-render.test.ts): здесь только разметка
    const MAP_PAGES = [...PAGES, 'sales', 'rop'];
    expect(Object.keys(map).sort()).toEqual([...MAP_PAGES].sort());
    for (const page of MAP_PAGES) {
      for (const id of map[page]) {
        const tag = INDEX.match(new RegExp('<[a-z]+ [^>]*\\bid="' + id + '"[^>]*>'));
        expect(tag, 'секция ' + id + ' есть в разметке').not.toBeNull();
        expect(tag![0], 'секция ' + id + ' на странице ' + page).toContain('data-page="' + page + '"');
      }
      // правило прячет всё, что не со своей страницы; hidden секций остаётся за рендером
      expect(INDEX, 'CSS страницы ' + page).toContain('body[data-pg="' + page + '"] .dz [data-page]:not([data-page="' + page + '"])');
    }
    // и обратно: любой элемент с data-page перечислен в PG_MAP своей страницы (чужих «сирот» нет)
    for (const m of INDEX.matchAll(/<[a-z]+ [^>]*\bid="([\w-]+)"[^>]*\bdata-page="(\w+)"/g)) {
      expect(map[m[2]], 'страница ' + m[2]).toContain(m[1]);
    }
    expect(INDEX).toContain('<body data-pg="overview">');
  });

  it('showPage: страница ставится на body; hidden секций не трогается (за ним остаётся рендер)', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    const wasHidden = { hero: els.hero.hidden, weekSec: els.weekSec.hidden };
    for (const p of PAGES) {
      vm.runInContext(`showPage("${p}");`, ctx);
      expect(pgOf(ctx), p).toBe(p);
    }
    expect(els.hero.hidden).toBe(wasHidden.hero);
    expect(els.weekSec.hidden).toBe(wasHidden.weekSec);
    // неизвестная страница → «Обзор»
    vm.runInContext('showPage("nope");', ctx);
    expect(pgOf(ctx)).toBe('overview');
  });

  it('заголовок страницы и подпись на языке: «Кампании» → «Науқандар»', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('showPage("camps");', ctx);
    expect(els.pageTitle.textContent).toBe('Кампании');
    expect(els.pageTitle.getAttribute('data-i18n')).toBe('nav_camps');   // смена языка перерисует через applyStatic
    vm.runInContext('showPage("fc");', ctx);
    expect(els.pageTitle.textContent).toBe('Прогнозы');
    vm.runInContext('showPage("overview");', ctx);
    expect(els.pageTitle.textContent).toBe('Обзор');
  });

  it('hash: #camps #creo #fc #pixel #recon открывают страницу, пустой и чужой — «Обзор»', async () => {
    const { ctx } = runDashboard();
    await sleep(50);
    const fromHash = (h: string) => vm.runInContext(`location.hash = ${JSON.stringify(h)}; pageFromHash()`, ctx);
    for (const p of ['camps', 'creo', 'fc', 'pixel', 'recon']) expect(fromHash('#' + p), p).toBe(p);
    for (const h of ['', '#', '#overview', '#bogus', '#constructor', '#__proto__']) expect(fromHash(h), JSON.stringify(h)).toBe('overview');
  });

  it('«Назад»: hashchange возвращает страницу', async () => {
    const { ctx, winOn } = runDashboard();
    await sleep(50);
    vm.runInContext('location.hash = "#pixel"; showPage("pixel"); location.hash = "#fc"; showPage("fc");', ctx);
    vm.runInContext('location.hash = "#pixel";', ctx);   // «Назад» меняет адрес на предыдущий
    (winOn.hashchange || []).forEach((fn: any) => fn({ type: 'hashchange' }));
    expect(pgOf(ctx)).toBe('pixel');
    vm.runInContext('location.hash = "";', ctx);
    (winOn.hashchange || []).forEach((fn: any) => fn({ type: 'hashchange' }));
    expect(pgOf(ctx)).toBe('overview');
  });

  it('меню: клик открывает страницу, ровно один пункт с aria-current (сайдбар и низ телефона вместе)', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    expect(current(els)).toEqual(['nav-overview', 'side-overview']);   // как в разметке на старте
    const click = (id: string) => els[id]._on.click.forEach((fn: any) => fn({ type: 'click' }));
    const expectOn = { 'nav-camps': 'camps', 'side-creo': 'creo', 'nav-fc': 'fc', 'side-pixel': 'pixel', 'more-recon': 'recon', 'side-overview': 'overview' } as Record<string, string>;
    for (const [id, page] of Object.entries(expectOn)) {
      vm.runInContext('TENANT_READY = true; TENANT = { crmType: "altegio" };', ctx);
      click(id);
      expect(pgOf(ctx), id).toBe(page);
      const on = current(els);
      expect(on, id).toContain(id);                 // подсвечен нажатый пункт
      expect(on.length, id + ' ' + on).toBeLessThanOrEqual(3);
      for (const other of ['nav-overview', 'side-overview']) if (page !== 'overview') expect(on, other).not.toContain(other);   // «Обзор» погас
    }
    // у телефона pixel/recon живут под «Ещё»: подсвечен он
    click('side-pixel');
    expect(current(els)).toEqual(['more-pixel', 'nav-more', 'side-pixel']);
  });

  it('«Сверка» есть у всех: пункты меню видны и у CRM, и у Altegio, страница не уходит на «Обзор»', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('TENANT_READY = true; TENANT = { crmType: "bitrix24" }; syncReconNav(); showPage("recon");', ctx);
    expect(els['side-recon'].hidden).toBe(false);
    expect(els['more-recon'].hidden).toBe(false);
    expect(pgOf(ctx)).toBe('recon');
    vm.runInContext('TENANT = { crmType: "altegio" }; syncReconNav(); showPage("recon");', ctx);
    expect(els['side-recon'].hidden).toBe(false);
    expect(pgOf(ctx)).toBe('recon');
    // источник стал известен позже, чем открыли #recon: страница остаётся, меняется только блок на ней
    vm.runInContext('TENANT = { crmType: "amocrm" }; syncReconNav();', ctx);
    expect(pgOf(ctx)).toBe('recon');
  });

  it('«Открыть кампании» из рекомендации: страница «Кампании» и фильтр вывода', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    // рекомендация с кнопкой (в фикстуре салона правила с кнопкой могут не сработать — рисуем свою)
    sandbox.renderRec([{ tag: 'bad', ic: 'i-alert', label: 'Проверить', text: 'x', btn: 'Открыть кампании', ins: 'leak' }]);
    expect(els.recRow._html).toContain('js-rec');
    expect(els.recRow._html).toContain('data-ins="leak"');
    vm.runInContext('showPage("overview");', ctx);
    const btn = { getAttribute: (k: string) => (k === 'data-ins' ? 'leak' : null) };
    els.recRow._on.click.forEach((fn: any) => fn({ target: { closest: (sel: string) => (sel === '.js-rec' ? btn : null) } }));
    const st = JSON.parse(vm.runInContext('JSON.stringify({ ins: CS.ins, level: CS.level, pg: document.body.getAttribute("data-pg") })', ctx));
    expect(st).toEqual({ ins: 'leak', level: 'camp', pg: 'camps' });
  });

  it('неделя и прогноз грузятся после открытия своей страницы (наблюдатель срабатывает при показе)', async () => {
    const observers: any[] = [];
    class FakeIO { cb: any; constructor(cb: any) { this.cb = cb; observers.push(this); } observe() {} unobserve() {} disconnect() {} }
    // запись получают и наблюдатели недели/прогноза, и наблюдатель миниатюр креативов (CR_OBS, ему нужен target)
    const seen = () => [{ isIntersecting: true, target: { getAttribute: () => null } }];
    const { els, ctx } = runDashboard({ IO: FakeIO, hidden: ['weekSec', 'fcSec'] });
    await sleep(50);
    expect(els.wkGrid._html).toContain('wk-skel');
    expect(els.fcRows._html).toContain('wk-skel');
    vm.runInContext('showPage("fc");', ctx);
    observers.forEach((o: any) => o.cb(seen()));
    await sleep(60);
    expect(els.fcRows._html).toContain('≈');
    vm.runInContext('showPage("overview");', ctx);
    observers.forEach((o: any) => o.cb(seen()));
    await sleep(60);
    expect(els.wkGrid._html).toContain('ROAS');
  });
});

describe('кабинеты FB/TikTok: отдельная строка', () => {
  it('«требует внимания»: значок и текст; строка переносится и не липнет к фильтрам', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    sandbox.renderAccounts({ fb: [{ id: 'a', name: 'Кабинет 1', status: 3 }, { id: 'b', name: 'Кабинет 2', status: 1 }], tiktok: null });
    const h = els.accts._html;
    expect(h).toContain('acc acc-warn');
    expect(h).toContain('><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg>FB Кабинет 1: Задолженность');
    expect(h).toContain('Кабинеты:');
    expect(h).toContain('acc-label');
    // контракт раскладки (геометрию меряет браузерный прогон): перенос чипов, свой верхний отступ
    expect(INDEX).toMatch(/\.dz \.accts\{display:flex;flex-wrap:wrap;[^}]*margin:(1[6-9]|[2-9]\d)px 0 /);
  });
});

// Тур по дашборду (велком-тур): стартует сам при первом открытии — у клиента флаг dz-tour (как у прежнего
// тура), на демо-страницах (мок ставит window.__dzDemo) свой dz-tour-demo; снова — кнопкой «Тур по дашборду».
// Шаги переключают раздел сами; отсутствующая цель — шаг пропускается, тур не падает.
describe('тур по дашборду', () => {
  const st = (ctx: any) => JSON.parse(vm.runInContext('JSON.stringify(tourState())', ctx));

  it('клиентский дашборд: первый вход — тур открыт сам; «Пропустить» ставит dz-tour; кто уже прошёл (dz-tour) — тура нет', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    expect(sandbox.tourState().open).toBe(true);
    expect(els.tourT.textContent).toBe('Период');
    els.tourSkip._on.click[0]();
    expect(sandbox.localStorage.getItem('dz-tour')).toBe('1');
    expect(sandbox.sessionStorage.getItem('dz-tour-demo')).toBe(null);
    const again = runDashboard({ lsSeed: { 'dz-tour': '1' } });   // прошёл прежний тур — новый не всплывает
    await sleep(50);
    expect(again.sandbox.tourState().open).toBe(false);
  });

  it('демо: первый вход — тур открыт на шаге «Период», счётчик «1 из N» (8–12 шагов), «Назад» скрыта', async () => {
    const { els, ctx } = runDashboard({ demo: true });
    await sleep(50);
    expect(els.tourRoot.hidden).toBe(false);
    expect(els.tourT.textContent).toBe('Период');
    const m = /^1 из (\d+)$/.exec(els.tourCnt.textContent);
    expect(m, els.tourCnt.textContent).toBeTruthy();
    expect(Number(m![1])).toBeGreaterThanOrEqual(8);
    expect(Number(m![1])).toBeLessThanOrEqual(12);
    expect(els.tourBack.hidden).toBe(true);
    expect(els.tourNext.textContent).toBe('Далее');
    expect(st(ctx).page).toBe('overview');
  });

  it('демо: «Пропустить» ставит dz-tour-demo (флаг клиента не трогает); с флагом тур не стартует', async () => {
    const { els, sandbox } = runDashboard({ demo: true });
    await sleep(50);
    els.tourSkip._on.click[0]();
    expect(els.tourRoot.hidden).toBe(true);
    expect(sandbox.sessionStorage.getItem('dz-tour-demo')).toBe('1');
    expect(sandbox.localStorage.getItem('dz-tour')).toBe(null);
    const second = runDashboard({ demo: true, ssSeed: { 'dz-tour-demo': '1' } });   // та же вкладка — не повторяется
    await sleep(50);
    expect(second.sandbox.tourState().open).toBe(false);
    // новый заход (новая сессия) — тур снова сам, даже если в localStorage остался старый флаг
    const fresh = runDashboard({ demo: true, lsSeed: { 'dz-tour-demo': '1', 'dz-tour': '1' } });
    await sleep(50);
    expect(fresh.sandbox.tourState().open).toBe(true);
  });

  it('Esc закрывает тур и ставит флаг', async () => {
    const { els, sandbox, docOn } = runDashboard({ demo: true });
    await sleep(50);
    const ev = { key: 'Escape', stopPropagation() {}, preventDefault() {} };
    (docOn.keydown || []).forEach(function (fn) { fn(ev); });
    expect(els.tourRoot.hidden).toBe(true);
    expect(sandbox.sessionStorage.getItem('dz-tour-demo')).toBe('1');
  });

  it('«Далее» проходит все шаги и сам переключает разделы; «Назад» возвращает; последний — «Готово»', async () => {
    const { els, ctx, sandbox } = runDashboard({ demo: true });
    await sleep(50);
    const total = st(ctx).total;
    const seen: Array<{ t: string; page: string; cnt: string }> = [];
    for (let k = 0; k < total; k++) {
      const s = st(ctx);
      seen.push({ t: els.tourT.textContent, page: s.page, cnt: els.tourCnt.textContent });
      if (k < total - 1) els.tourNext._on.click[0]();
    }
    expect(seen.map((x) => x.cnt)).toEqual(seen.map((_, i) => (i + 1) + ' из ' + total));
    const pageOf = (t: string) => (seen.find((x) => x.t === t) || { page: '' }).page;
    expect(pageOf('Кампании')).toBe('camps');
    expect(pageOf('Креативы')).toBe('creo');
    expect(pageOf('Прогноз')).toBe('fc');
    expect(pageOf('Рекомендации')).toBe('overview');
    expect(els.tourNext.textContent).toBe('Готово');
    // Назад — на предыдущий шаг
    els.tourBack._on.click[0]();
    expect(els.tourT.textContent).toBe(seen[total - 2].t);
    expect(els.tourBack.hidden).toBe(false);
    els.tourNext._on.click[0]();
    els.tourNext._on.click[0]();   // «Готово»
    expect(sandbox.tourState().open).toBe(false);
    expect(sandbox.sessionStorage.getItem('dz-tour-demo')).toBe('1');
    expect(st(ctx).page).toBe('overview');   // тур заканчивается на «Обзоре»
  });

  it('нет цели (неделя скрыта, «Продаж» нет): шаги пропускаются, счётчик меньше, тур не падает', async () => {
    const { els, ctx, state } = runDashboard({ demo: true });
    await sleep(50);
    const full = st(ctx).total;
    const salesOn = vm.runInContext('tourAvail(8)', ctx);   // «Продажи» в стенде могут быть и не быть
    vm.runInContext('document.getElementById("weekSec").hidden = true; SL.avail = false; tourGoto(4);', ctx);
    const s = st(ctx);
    const less = 1 + (salesOn ? 1 : 0);
    expect(s.open).toBe(true);
    expect(s.total).toBe(full - less);
    expect(els.tourT.textContent).toBe('График по дням');   // «Итоги недели» пропущен
    expect(els.tourCnt.textContent).toBe('5 из ' + (full - less));
    // проход до конца без исключений, шаг «Продажи» пропущен
    const titles: string[] = [];
    for (let k = 0; k < full && st(ctx).open; k++) { titles.push(els.tourT.textContent); els.tourNext._on.click[0](); }
    expect(titles).not.toContain('Продажи и переписки');
    expect(titles).not.toContain('Итоги недели');
    expect(state.errors).toEqual([]);
  });

  it('экран ошибки на демо: тур не стартует и флаг не ставится', async () => {
    const { els, sandbox } = runDashboard({ demo: true, failAll: true });
    await sleep(50);
    expect(els.errstate._html).toContain('Сервер аналитики не отвечает');
    expect(sandbox.tourState().open).toBe(false);
    expect(sandbox.sessionStorage.getItem('dz-tour-demo')).toBe(null);
  });

  it('клиентский дашборд: кнопка «Тур по дашборду» в настройках запускает тур с шага 1', async () => {
    const { els, sandbox } = runDashboard({ lsSeed: { 'dz-tour': '1' } });   // тур уже пройден — запуск только кнопкой
    await sleep(50);
    expect(sandbox.tourState().open).toBe(false);
    expect(INDEX).toContain('id="tourAgainSheet" data-i18n="tour_again">Тур по дашборду</button>');
    expect(INDEX).toContain('id="tourAgainSide" data-i18n="tour_again">Тур по дашборду</button>');
    els.tourAgainSheet._on.click[0]();
    expect(els.tourRoot.hidden).toBe(false);
    expect(sandbox.tourState().i).toBe(0);
    expect(els.tourT.textContent).toBe('Период');
    els.tourNext._on.click[0]();
    els.tourSkip._on.click[0]();
    expect(sandbox.localStorage.getItem('dz-tour')).toBe('1');   // у клиента свой флаг
  });

  it('тексты всех шагов (ru и kk) без undefined, NaN и {…}; салон — своими словами', async () => {
    for (const lang of ['ru', 'kk']) {
      const { els, ctx } = runDashboard({ lsSeed: {} });
      await sleep(50);
      vm.runInContext(`setLang("${lang}"); tourStart(null);`, ctx);
      const n = st(ctx).total;
      for (let i = 0; i < n; i++) {
        const text = els.tourT.textContent + ' ' + els.tourD.textContent + ' ' + els.tourCnt.textContent + ' ' + els.tourNext.textContent;
        expect(text, lang + ' шаг ' + i).not.toMatch(/undefined|NaN|\{/);
        expect(els.tourD.textContent.length, lang + ' шаг ' + i).toBeGreaterThan(20);
        if (/^(Путь|Өтініштен)/.test(els.tourT.textContent) && lang === 'ru') { expect(els.tourT.textContent).toBe('Путь от обращения до визита'); expect(els.tourD.textContent).toContain('Обращение'); }   // стенд — салон
        els.tourNext._on.click[0]();
      }
    }
  });
});

// ── Исправления ревью цифр и текстов 23.10 (находки 2, 3, 5, 6, 7, 9, 12, 13, 14, 15, 16) ──
describe('ревью 23.10: ROAS героя, падежи, прогноз, доли, разделитель', () => {
  it('находка 2: ROAS героя без записей — «Мало данных», а не «0%» (салон); дубля «с 1 ₸» нет', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    sandbox.renderHero({ spend_kzt: 50000, crm_leads: 12, qualified: 0, sales: 0, revenue: 0, romi: -100, awaiting: 0 });
    expect(els['romi-val']._html).toContain('мало данных');
    expect(els['romi-val']._html).not.toContain('0,00');
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    // есть записи → ROAS и подпись «выручка при расходе» из тех же цифр: romi −20 → 80% (находка 3)
    sandbox.renderHero({ spend_kzt: 50000, crm_leads: 12, qualified: 3, sales: 1, revenue: 40000, romi: -20, awaiting: 1 });
    expect(els['romi-val']._html).toContain('#i-down');   // ROAS < 1 — красный, стрелка вниз
    expect(els['romi-val']._html).toContain('80');
    expect(els['romi-val'].className).toContain('neg');
    expect(els['romi-l1'].textContent).toBe('Выручка ' + (40000).toLocaleString('ru-RU') + ' ₸ при расходе ' + (50000).toLocaleString('ru-RU') + ' ₸');
    // слова «окупается» нет (ROAS по выручке, не по прибыли); первая ступень салона — «обращения»
    expect(els['hero-sum']._html).toContain('12 обращений');
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['hero-sum']._html).not.toMatch(/окуп/i);
    // romi 25 → ROAS 125% зелёный
    sandbox.renderHero({ spend_kzt: 40000, crm_leads: 12, qualified: 3, sales: 2, revenue: 50000, romi: 25, awaiting: 0 });
    expect(els['romi-val']._html).toContain('125');
    expect(els['romi-val'].className).toContain('pos');
  });

  it('находка 3: в режиме $ подпись «выручка при расходе» со знаком $, ROAS тот же', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('CUR = "usd";', ctx);
    sandbox.renderHero({ spend_kzt: 50000, spend_usd: 100, crm_leads: 12, qualified: 3, sales: 2, revenue: 75000, romi: 50, awaiting: 0 });
    expect(els['romi-val']._html).toContain('150');
    expect(els['romi-l1'].textContent).toContain('$');
    expect(els['romi-l1'].textContent).not.toContain('₸');
  });

  it('находка 7: ROAS-бейдж «мало данных», пока записей < 2 (ТЗ §5.9)', async () => {
    const { sandbox, ctx } = runDashboard();
    await sleep(50);
    const agg = { spend_kzt: 30000, qualified: 1, sales: 0, revenue: 0, romi: -100 };
    expect(sandbox.cmpRomiKind(agg)).toBe('na');
    expect(sandbox.cmpRomi(agg, false)).toContain('мало данных');
    // 2 записи → бейдж со знаком (салон); crm с 2 квалами, но без закрытых сделок — «мало данных»
    expect(sandbox.cmpRomiKind({ spend_kzt: 30000, qualified: 2, sales: 1, revenue: 40000, romi: 33 })).toBe('pos');
    const crmNa = vm.runInContext('VOCAB = null; var r = cmpRomiKind({ spend_kzt: 30000, qualified: 2, sales: 0, revenue: 0, romi: -100 }); VOCAB = "salon"; r;', ctx);
    expect(crmNa).toBe('na');
  });

  it('формат ROAS: в процентах, без знака «+»; ≥ 100% зелёный, < 100% красный, расход без выручки = 0%', async () => {
    const { sandbox } = runDashboard();
    await sleep(50);
    const mk = (romi: number) => ({ spend_kzt: 30000, qualified: 3, sales: 1, revenue: 30000 * (1 + romi / 100), romi });
    expect(sandbox.cmpRomiTxt(mk(140))).toBe('240%');
    expect(sandbox.cmpRomiTxt(mk(-65))).toBe('35%');
    expect(sandbox.cmpRomiTxt(mk(0))).toBe('100%');     // выручка = расход: ещё «хорошо»
    expect(sandbox.cmpRomiTxt(mk(-100))).toBe('0%');  // расход без выручки (салон, записи есть)
    expect(sandbox.cmpRomi(mk(140), false)).toMatch(/class="rb pos"[^>]*>.*240%/);
    expect(sandbox.cmpRomi(mk(-65), false)).toMatch(/class="rb neg"[^>]*>.*35%/);
    expect(sandbox.cmpRomi(mk(0), false)).toContain('class="rb pos"');
    expect(sandbox.cmpRomiTxt(mk(140))).not.toContain('+');
    expect(sandbox.roasFmt(140)).toBe('240%');
  });


  it('находка 5: карточка «Тратит без записей» — одна кампания называется по имени, несколько — «2 кампании»', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('cmpInsData = { best: null, dear: null, leak: { names: ["Окрашивание 39 990"], count: 1, req: 14, spend: 45000 } }; cmpRenderIns({ cpl_crm: 3000 });', ctx);
    // именительный в подписи карточки (.ins-n); «Показать 1 кампанию» ниже — винительный, он верный
    const insN1 = /class="ins-n">([^<]*)</.exec(els.cmpInsRow._html);
    expect(insN1 && insN1[1]).toBe('Окрашивание 39 990, 14 обращений, записей нет');   // одна кампания — её название
    // две кампании — «2 кампании», «Показать…» остаётся в винительном (camp_a)
    vm.runInContext('cmpInsData = { best: null, dear: null, leak: { names: ["A", "B"], count: 2, req: 25, spend: 90000 } }; cmpRenderIns({ cpl_crm: 3000 });', ctx);
    const insN2 = /class="ins-n">([^<]*)</.exec(els.cmpInsRow._html);
    expect(insN2 && insN2[1]).toBe('2 кампании, 25 обращений, записей нет');
    expect(els.cmpInsRow._html).toContain('Показать 2 кампании');
  });

  it('находка 6: одна кампания — «потратила», несколько — «потратили»', async () => {
    const { sandbox } = runDashboard();
    await sleep(50);
    const one = sandbox.buildRecommendations(
      [{ name: 'A', agg: { crm_leads: 12, qualified: 0, sales: 0, revenue: 0, spend_kzt: 50000, romi: -100, cpl_crm: 4166 } }],
      { awaiting: 0, visits: 0, revenue: 0 }, 'altegio');
    expect(one[0].text).toContain('A потратила');
    const two = sandbox.buildRecommendations(
      [{ name: 'A', agg: { crm_leads: 12, qualified: 0, sales: 0, revenue: 0, spend_kzt: 50000, romi: -100, cpl_crm: 4166 } },
       { name: 'B', agg: { crm_leads: 15, qualified: 0, sales: 0, revenue: 0, spend_kzt: 30000, romi: -100, cpl_crm: 2000 } }],
      { awaiting: 0, visits: 0, revenue: 0 }, 'altegio');
    expect(two[0].text).toContain('A и B потратили');
  });

  it('находка 8: факт прогноза запрашивается по вчерашний день, не по сегодня', async () => {
    const { sandbox, ctx } = runDashboard();
    await sleep(50);
    // фиксированное «сегодня» — границы не зависят от даты прогона теста
    vm.runInContext('cmpFcRange = function(){ return { today:"2026-10-23", monthFrom:"2026-10-01", monthTo:"2026-10-31", factFrom:"2026-10-01", factTo:"2026-10-22", pace:{from:"2026-09-25",to:"2026-10-22"}, remaining:9, remDates:["2026-10-23","2026-10-24","2026-10-25","2026-10-26","2026-10-27","2026-10-28","2026-10-29","2026-10-30","2026-10-31"] }; }', ctx);
    const reqs: string[][] = [];
    sandbox.google = { script: { run: (() => {
      let ok: any = null;
      const api: any = {
        withSuccessHandler(f: any) { ok = f; return api; },
        withFailureHandler() { return api; },
        getDashboardData(from: string, to: string) { reqs.push([from, to]); ok({ ok: true, rows: sandbox.visibleRows() }); return api; },
      };
      return api;
    })() } };
    sandbox.prepFc();
    sandbox.fetchFc();
    await sleep(10);
    // факт = 01–22.10 (вчера включительно), а не по 23-е; темп-окно — 28 дней, 25.09–22.10
    expect(reqs).toContainEqual(['2026-10-01', '2026-10-22']);
    expect(reqs).toContainEqual(['2026-09-25', '2026-10-22']);
    expect(reqs.some((r) => r[1] === '2026-10-23')).toBe(false);
  });

  it('находка 9: темп — только по дням не раньше начала аналитики, деление на покрытые дни', async () => {
    const { sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('ANALYTICS_SINCE = "2026-10-20";', ctx);
    const days = sandbox.fcPaceDays({ rows: [] }, '2026-10-16', '2026-10-22');
    expect(days).toEqual([0, 0, 0]);   // 20, 21, 22 — без дней до начала аналитики
    // окно целиком до начала аналитики → пусто (прогноз = факт, «Точность низкая»)
    expect(sandbox.fcPaceDays({ rows: [] }, '2026-10-10', '2026-10-16')).toEqual([]);
  });

  it('находка 12: плитка «Доля рекламы» — «6 из 14 · 43%» (числа фикстуры 4+2 из 14)', async () => {
    const { els } = runDashboard();
    await sleep(50);
    expect(els.recTiles._html).toContain('6 из 14 · 43%');
  });

  it('находка 13: доли сверки — метод наибольшего остатка, Σ ровно 100%', async () => {
    const { sandbox } = runDashboard();
    await sleep(50);
    const a = sandbox.altRows({ total: 159, adNew: 10, adRepeat: 16, organic: 94, unmatched: 39 });
    expect(a.rows.map((r: any) => r.share)).toEqual([6, 10, 59, 25]);
    expect(a.rows.reduce((s: number, r: any) => s + r.share, 0)).toBe(100);
    // поровну на четверых: 25/25/25/25 без +1 первому
    const b = sandbox.altRows({ total: 4, adNew: 1, adRepeat: 1, organic: 1, unmatched: 1 });
    expect(b.rows.map((r: any) => r.share)).toEqual([25, 25, 25, 25]);
  });

  it('находка 14: под «Филиалами» строка «Клиент мог записаться в оба филиала» — только когда Σ > героя', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    // фикстура: Σ филиалов = 4 = герою → строки нет
    expect(els.brNote.hidden).toBe(true);
    expect(els.brNote.textContent).toBe('');
    // Σ филиалов больше героя → строка объясняет расхождение
    vm.runInContext('window.CRM.byBranch["1"].qualified = 6; LAST_TOT = computeTotals(visibleRows()); renderBr();', ctx);
    expect(els.brNote.hidden).toBe(false);
    expect(els.brNote.textContent).toBe('Клиент мог записаться в оба филиала');
  });

  it('находка 15: таблица «Кампаний» в «Комфортно» влезает в 1440 — паддинги 12, путь 120px', () => {
    expect(INDEX).toMatch(/\.dz \.cmp th,\.dz \.cmp td\{padding:0 12px;/);
    expect(INDEX).toMatch(/\.dz \.cmp th\.l,\.dz \.cmp td\.cmp-strip-c\{text-align:left;min-width:120px\}/);
    expect(INDEX).toMatch(/\.dz \.cmp-strip\{display:flex;gap:2px;height:8px;min-width:88px\}/);
  });

  it('находка 16: разделитель дроби — запятая во всех процентных форматтерах', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    expect(vm.runInContext('pct(5.72)', ctx)).toBe('5,7%');
    expect(vm.runInContext('pct(12.345, 2)', ctx)).toBe('12,35%');
    // причины отказа (у CRM; карточка «Причины отказа»): доли целые, Σ 100, десятичной точки на экране нет
    vm.runInContext('TENANT = { crmType: "bitrix24" }; renderLossReasons({ lostReasons: [{ name: "Не вышел на связь", count: 1 }, { name: "Ошибочно", count: 2 }] });', ctx);
    expect(els.lossRows._html).toContain('<span class="sub">33%</span>');
    expect(els.lossRows._html).toContain('<span class="sub">67%</span>');
    expect(els.lossRows._html).not.toMatch(/\d\.\d%/);
    // у conv героя пилюля < 10% — с десятой и запятой (6,7%)
    sandbox.renderHero({ spend_kzt: 1000, crm_leads: 30, qualified: 2, sales: 1, revenue: 500, romi: -50, awaiting: 0 });
    expect(els.funnel._html).toContain('6,7%');
  });
});

// Тест «ни одного мусорного значения»: в отрисованных блоках нет undefined/NaN/Infinity —
// salon, ru и kk (критерий приёмки ТЗ §9.13).
async function noGarbage(lang: 'ru' | 'kk') {
  const { els, ctx } = runDashboard();
  await sleep(80);   // неделя и прогноз успевают отрисоваться
  if (lang === 'kk') { vm.runInContext('setLang("kk"); render();', ctx); await sleep(10); }
  const chunks: string[] = [];
  for (const id of Object.keys(els)) {
    const el = els[id];
    chunks.push(String(el._html || ''), String(el.textContent || ''));
  }
  const joined = chunks.join(' ');
  for (const bad of ['undefined', 'NaN', 'Infinity']) {
    expect(joined, `"${bad}" на экране (${lang})`).not.toContain(bad);
  }
}
describe('нет undefined / NaN / Infinity ни в одном блоке', () => {
  it('salon, ru', async () => { await noGarbage('ru'); });
  it('salon, kk', async () => { await noGarbage('kk'); });
});

// ── UX-слой A (23.10): Обзор отвечает словами, глубина на страницах (шаги 1–5 ревью UX) ──
describe('UX-слой A: строка-итог героя с окупаемостью (salon, ru и kk)', () => {
  const T = { spend_kzt: 40000, crm_leads: 12, qualified: 3, sales: 2, revenue: 50000, romi: 25, awaiting: 0 };

  it('ru: строка-итог без дубля ROAS («С 1 ₸ рекламы…» снято), слова «окупается» нет; $ — со знаком $', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    sandbox.renderHero(T);
    expect(els['hero-sum']._html).toBe('За ' + vm.runInContext('periodDays()', ctx) + ' ' + vm.runInContext('plural(periodDays(),"день","дня","дней")', ctx) + ' реклама дала <b>12 обращений</b>, <b>3 записи</b> и <b>' + (50000).toLocaleString('ru-RU') + ' ₸</b> выручки');   // без дубля «С 1 ₸ рекламы…»: ROAS крупно в карточке рядом
    expect(els['romi-val']._html).toContain('125');
    expect(els['hero-sum']._html).not.toMatch(/окуп|—/i);
    vm.runInContext('CUR = "usd";', ctx);
    sandbox.renderHero({ ...T, spend_usd: 80 });
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['romi-l1'].textContent).toBe('Выручка ' + vm.runInContext('moneyFmt(50000)', ctx) + ' $ при расходе ' + vm.runInContext('moneyFmt(40000)', ctx) + ' $');   // валюта экрана; число ROAS не дублируется
  });

  it('kk: строка-итог и подпись ROAS по-казахски', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('setLang("kk");', ctx);
    sandbox.renderHero(T);
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['hero-sum']._html).toContain('<b>12 өтінім</b>');
    expect(els['romi-l1'].textContent).toBe('Түсім ' + (50000).toLocaleString('ru-RU') + ' ₸, шығын ' + (40000).toLocaleString('ru-RU') + ' ₸');
  });

  it('нет ROAS или мало данных (нет расхода, нет записей, режим филиала) — «мало данных», без подписи', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(50);
    for (const t of [{ ...T, spend_kzt: 0 }, { ...T, qualified: 0 }]) {
      sandbox.renderHero(t);
      expect(els['hero-sum']._html, JSON.stringify(t)).not.toContain('hero-ret');
      expect(els['hero-sum']._html).toContain('выручки');
      expect(els['romi-val']._html).toContain('мало данных');
    }
    vm.runInContext('BRANCH = "1";', ctx);   // расход общий на филиалы — ROAS гасится, подписи тоже нет
    sandbox.renderHero(T);
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['romi-val']._html).toContain('мало данных');
    expect(els['romi-l1'].hidden).toBe(true);
    vm.runInContext('BRANCH = "";', ctx);
    // kk: тоже без фразы и с той же формулировкой «мало данных»
    vm.runInContext('setLang("kk");', ctx);
    sandbox.renderHero({ ...T, qualified: 0 });
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['romi-val']._html).toContain('дерек аз');
    expect(els['romi-val']._html).not.toContain('жеткіліксіз');
  });

  it('один словарь «мало данных» в подсказке ROAS и на экране; kk-подсказка без перевёрнутой фразы', async () => {
    expect(INDEX).not.toMatch(/недостаточно данных|жеткіліксіз/);
    const { ctx } = runDashboard();
    await sleep(80);
    const ru = vm.runInContext('L(M.romi.hint)', ctx);
    expect(ru).toContain('«мало данных»');
    vm.runInContext('setLang("kk");', ctx);
    const kk = vm.runInContext('L(M.romi.hint)', ctx);
    expect(kk).toContain('Түсімсіз шығын = 0%');
    expect(ru).toContain('Расход без выручки = 0%');
    expect(ru + kk).not.toMatch(/−100|ROMI|\(Выручка − /);
    expect(kk).not.toContain('Шығынсыз түсім');
    expect(kk).toContain('«дерек аз»');
  });
});

describe('UX-слой A: «Фильтры» второстепенная, «Готово» закрывает лист, «Обновить» с подписью-условием', () => {
  it('разметка: лайм только у «Готово»; «Фильтры» и «Обновить» контурные; подпись-условие у «Обновить»', () => {
    expect(INDEX).toMatch(/<button type="button" class="btn-sec flt-open" id="fltrbtn"/);
    expect(INDEX).not.toMatch(/class="btn-lime[^"]*"[^>]*id="fltrbtn"/);
    expect(INDEX).toMatch(/<button id="updBtn" class="btn btn-sec"/);
    expect(INDEX).toMatch(/<button type="button" class="btn-lime" id="fltDone" data-i18n="set_done">Готово<\/button>/);
    expect(INDEX).toContain('upd_hint:{kk:\'Жарнамадан жаңа сандарды алу, 1,5 мин-қа дейін\', ru:\'Подтянуть свежие цифры из рекламы, до 1,5 мин\'}');
    expect(INDEX).toMatch(/<p class="upd-n" id="updN" data-i18n="upd_hint">Подтянуть свежие цифры из рекламы, до 1,5 мин<\/p>/);
    expect(INDEX).toMatch(/\.dz\.app \.btn\.btn-sec\{[^}]*background:var\(--card-in\)/);
    // на компьютере лист не нужен: «Готово» и подпись скрыты
    expect(INDEX).toMatch(/\.dz\.app \.top,\.dz\.app \.bnav,\.dz\.app \.flt-open,\.dz\.app \.flt-more \.btn-lime,\.dz\.app \.flt-more \.upd-n\{display:none\}/);
  });

  it('«Готово» закрывает лист и не зовёт обновление; «Обновить» зовёт doRefresh только своим onclick', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('var __refresh = 0; var __doRefresh = doRefresh; doRefresh = function(){ __refresh++; return __doRefresh.apply(this, arguments); };', ctx);
    els.fltrbtn.onclick();
    expect(vm.runInContext('fltShown', ctx)).toBe(true);
    els.fltDone._on.click[0]();
    expect(vm.runInContext('fltShown', ctx)).toBe(false);
    expect(vm.runInContext('__refresh', ctx)).toBe(0);
    // Esc и «Обновить» по-прежнему закрывают лист; «Обновить» не потеряла свой вызов в разметке
    els.fltrbtn.onclick();
    els.updBtn._on.click[0]();
    expect(vm.runInContext('fltShown', ctx)).toBe(false);
    expect(INDEX).toContain('id="updBtn" class="btn btn-sec" data-i18n="apply" data-i18n-title="upd_hint" aria-describedby="updN" onclick="doRefresh(this)"');
  });
});

describe('UX-слой A: строки и подписи', () => {
  it('«Филиалы»: у суммы подпись «выручка» (ru) / «түсім» (kk)', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(80);
    expect(els.brSec.hidden).toBe(false);
    expect(els.brRows._html).toMatch(/<span class="br-v"><span class="num">[^<]*<span class="cur">₸<\/span><\/span><span class="sub">выручка<\/span><\/span>/);
    expect((els.brRows._html.match(/>выручка</g) || []).length).toBe(2);   // у каждого филиала
    vm.runInContext('setLang("kk"); renderBr();', ctx);
    expect(els.brRows._html).toContain('<span class="sub">түсім</span>');
    expect(els.brRows._html).not.toContain('>выручка<');
    void sandbox;
  });

  it('«Тратит без записей»: одна кампания называется по имени; несколько — «2 кампании»; у CRM первая ступень «заявки»', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('cmpInsData = { best: null, dear: null, leak: { names: ["Окрашивание 39 990"], count: 1, req: 1, spend: 45000 } }; cmpRenderIns({ cpl_crm: 3000 });', ctx);
    expect(/class="ins-n">([^<]*)</.exec(els.cmpInsRow._html)![1]).toBe('Окрашивание 39 990, 1 обращение, записей нет');
    vm.runInContext('VOCAB = null; cmpRenderIns({ cpl_crm: 3000 }); VOCAB = "salon";', ctx);
    expect(/class="ins-n">([^<]*)</.exec(els.cmpInsRow._html)![1]).toBe('Окрашивание 39 990, 1 заявка, квалов нет');
  });

  it('F12: у группы с одним объявлением строка метрик группы не повторяет строку объявления', async () => {
    const { sandbox } = runDashboard();
    await sleep(50);
    const ad = (id: string) => ({ ad_id: id, ad_name: 'Объявление ' + id, spend_kzt: 1000, crm_leads: 4, qualified: 1, sales: 0, revenue: 0, romi: -100, platform: 'fb' });
    const node = { adsets: [
      { name: 'Группа с одним', agg: ad('a'), ads: [ad('a')] },
      { name: 'Группа с двумя', agg: ad('b'), ads: [ad('b'), ad('c')] },
    ] };
    const h = sandbox.cmpMobTreeHtml(node, false);
    expect((h.match(/class="ad-m" style="margin:6px 0 0"/g) || []).length).toBe(1);        // метрики группы только у группы с двумя
    expect(h.indexOf('Группа с одним')).toBeGreaterThanOrEqual(0);
    expect((h.match(/class="ad-m">/g) || []).length).toBe(3);                               // метрики каждого объявления на месте
  });

  it('N4: «Не квал» нажимается — причины отказа по нажатию (на телефоне нет наведения); «Наведи» нет', async () => {
    const { sandbox, docOn, ctx } = runDashboard();
    await sleep(50);
    expect(INDEX).not.toMatch(/Наведи/);
    vm.runInContext('VOCAB = null;', ctx);
    const cell = vm.runInContext('M.not_qual.f(5, ' + JSON.stringify({ crm_leads: 9, qualified: 2, in_work: 2, lost_reasons: { 'Дорого': 3, 'Не отвечает': 2 } }) + ')', ctx);
    expect(cell).toContain('class="rsn js-rsn" role="button" tabindex="0"');
    expect(cell).toContain('title="Нажмите, чтобы увидеть причины"');
    expect(cell).not.toContain('cursor:help');
    expect(cell).toContain('data-rsn="[[&quot;Дорого&quot;,3],[&quot;Не отвечает&quot;,2]]"');
    // нажатие: всплывашка с причинами и числами
    let pop: any = null;
    const mk = sandbox.document.createElement.bind(sandbox.document);
    sandbox.document.createElement = (tag: string) => (pop = mk(tag));
    const el = sandbox.document.getElementById('rsnHost');
    el.setAttribute('data-rsn', JSON.stringify([['Дорого', 3], ['Не отвечает', 2]]));
    sandbox.rsnToggle(el);
    expect(pop._html).toContain('Причины отказа');
    expect(pop._html).toMatch(/<span>Дорого<\/span><b>3<\/b>/);
    expect(pop._html).toMatch(/<span>Не отвечает<\/span><b>2<\/b>/);
    // без причин в данных числа без кнопки; Esc глобально не падает
    expect(vm.runInContext('M.not_qual.f(5, { crm_leads: 9, qualified: 2, in_work: 2 })', ctx)).toBe('5');
    (docOn.keydown || []).forEach((fn: any) => fn({ key: 'Escape', stopPropagation() {}, preventDefault() {} }));
    vm.runInContext('VOCAB = "salon";', ctx);
  });
});

describe('UX-слой A: единый словарь этапов', () => {
  it('салон: «Обращения → Записались → Пришли → Выручка» везде, «Заявки WhatsApp» нет нигде', async () => {
    expect(INDEX).not.toContain('Заявки WhatsApp');
    const { els, ctx } = runDashboard();
    await sleep(80);
    const fv = JSON.parse(vm.runInContext('JSON.stringify(FUNNEL_VOCAB.altegio.ru)', ctx));
    expect([fv.req, fv.book, fv.came, fv.rev]).toEqual(['Обращения', 'Записались', 'Пришли', 'Выручка']);
    // подписи метрик активного словаря: ни одна первая ступень не названа заявкой
    const labs: Record<string, string> = JSON.parse(vm.runInContext('JSON.stringify(SALON_ALL.reduce(function(a,k){ a[k] = L(M[k].lab); return a; }, {}))', ctx));
    expect(labs.crm_leads).toBe('Обращения');
    expect(labs.cpl_crm).toBe('Цена обращения');
    for (const [k, v] of Object.entries(labs)) expect(v, k).not.toMatch(/заявк/i);
    // общие ключи словаря получили слова салона при applyVocab('salon'), а у CRM остались «заявки»
    const ui = JSON.parse(vm.runInContext('JSON.stringify({ a: UI.ch_a.ru, ta: UI.ch_ta_s.ru, c: UI.ch_c.ru, no: UI.ch_no_leads.ru, path: UI.cmp_path.ru, dear: UI.ins_dear.ru, creo: UI.creo_s_req.ru })', ctx));
    expect(ui).toEqual({ a: 'Обращения', ta: 'Обращения и записи', c: 'Цена обращения', no: 'нет обращений', path: 'Путь обращения', dear: 'Дороже всего обращение', creo: 'по обращениям' });
    // статичные подписи страницы перечитаны (data-i18n): заголовок панели графика и кнопка вида
    expect(els.chartSec).toBeTruthy();
    expect(vm.runInContext('FUNNEL_VOCAB.altegio.ru.p1 + "|" + FUNNEL_VOCAB.altegio.ru.p2', ctx)).toBe('записались|пришли');
  });

  it('CRM: «Заявки → Квалы → Продажи → Выручка»; «сделок» в смысле выигранных нет, остались только «сделки в CRM»', () => {
    for (const lang of ['ru', 'kk']) {
      const m = INDEX.match(new RegExp('const FUNNEL_VOCAB = \\{[\\s\\S]*?crm:\\{\\s*\\n\\s*ru:\\{([^}]*)\\},\\s*\\n\\s*kk:\\{([^}]*)\\}'));
      expect(m).toBeTruthy();
      const body = lang === 'ru' ? m![1] : m![2];
      expect(body).not.toMatch(/сделк|Сделк|мәміле|Мәміле|квалификац|Квалификац|Оплатили|Төледі/);
    }
    expect(INDEX).toMatch(/crm:\{\s*\n\s*ru:\{req:'Заявки', book:'Квалы', came:'Продажи', rev:'Выручка'/);
    expect(INDEX).toContain("hero_w_book_crm:{kk:'сатылым', ru:'продажа'}");
    expect(INDEX).toContain("lg_b_crm:{kk:'Квал, сатылымсыз', ru:'Квалы, без продажи'}");
    expect(INDEX).toContain("tour_book_gen_crm:{kk:'сатылым', ru:'продаж'}");
    expect(INDEX).toContain("rec_check_crm:{kk:'{n} <b>{x}</b> жұмсады, <b>{r}</b>, бірде-бір сатылым жоқ.', ru:'{n} {v} <b>{x}</b>, <b>{r}</b>, ни одной продажи.'}");
    // все записи CRM — «Сделки в CRM»
    expect(INDEX).toContain("ru:'Сделки в CRM без метки'");
    expect(INDEX).toContain("ru:'Показать сделки в CRM без метки (источник не проставлен)'");
    expect(INDEX).not.toContain("ru:'Сделки без метки'");
  });

  it('слова «сделка» в словарях остались только там, где это запись CRM (список разрешённых ключей)', async () => {
    const { ctx } = runDashboard();
    await sleep(50);
    const uiHits: string[] = JSON.parse(vm.runInContext('JSON.stringify(Object.keys(UI).filter(function(k){ var v = UI[k] && UI[k].ru; return typeof v === "string" && /сделк/i.test(v); }))', ctx));
    // px_note_crm: событие уходит на каждую сделку и этап; px_when_buy_crm: описывает успешно закрытую сделку;
    // crm_t_share, crm_rec_cap: «сделки в CRM» — все записи CRM, не только выигранные
    expect(uiHits.sort()).toEqual(['crm_rec_cap', 'crm_t_share', 'px_note_crm', 'px_when_buy_crm']);
    const mHits: string[] = JSON.parse(vm.runInContext('JSON.stringify(Object.keys(M).filter(function(k){ return /сделк/i.test(JSON.stringify(M[k].lab) + JSON.stringify(M[k].hint)); }))', ctx));
    // not_qual: «сделка на этапе провала» — запись CRM, не выигранная; подписи (lab) без «сделок» вовсе
    expect(mHits.sort()).toEqual(['not_qual']);
    expect(vm.runInContext('Object.keys(M).some(function(k){ return /сделк/i.test(JSON.stringify(M[k].lab)); })', ctx)).toBe(false);
  });

  it('«Продажи»: первая ступень в «Источниках» — у салона «Обращения», у CRM «Заявки»; подписи флагов по словарю', async () => {
    const { ctx } = runDashboard();
    await sleep(50);
    expect(vm.runInContext('UI.sales_h_conv_s.ru + "|" + UI.sales_h_conv_c.ru', ctx)).toBe('Обращения|Заявки');
    expect(vm.runInContext('UI.sales_f_no_result_s.ru + "|" + UI.sales_f_no_result_c.ru', ctx)).toBe('Закончилась без записи|Закончилась без продажи');
    expect(vm.runInContext('UI.sales_f_no_followup.ru + "|" + UI.sales_flags_t.ru + "|" + UI.sales_m_median.ru', ctx)).toBe('Нет повторного касания|Где клиент ждёт ответа|Типичное время ответа');
    expect(INDEX).not.toMatch(/sales_h_conv\b[^_]/);
  });
});

describe('UX-слой A: совет по итогам дня на Обзоре', () => {
  const V2 = { enabled: true, coverage: { scored: 38, eligible: 52, total: 61 }, lowData: false,
    stats: { conversations: 38, avgTotal: 6.4, criteria: {}, lossReasons: {}, errors: { conversations: 0, share: 0, byKind: {} } }, worst: [],
    report: { format: 2, day: '2026-10-22', model: 'm', createdAt: '2026-10-22T20:05:00.000Z', itemsShown: 38, worstIds: [], headline: 'Менеджеры не доводят клиента до записи', problems: ['no_reply'], actions: [{ do: 'Отвечайте сразу', example: '' }], kk: { headline: null, actions: [] } } };
  const V1 = { ...V2, report: { format: 1, day: '2026-10-22', model: 'm', createdAt: 'x', itemsShown: 38, worstIds: [], weakPoint: 'Следующий шаг с датой предлагают в трети переписок (оценка 0,8 из 2). На «дорого» чаще всего отвечают «обращайтесь».', actions: ['Пишите на следующий день.'] } };

  it('format 2: headline с датой «Совет за 22.10» и кнопкой в «Продажи»; запрос ровно один и после героя', async () => {
    const calls: string[] = [];
    const { els, ctx } = runDashboard({ quality: V2, qualityCalls: calls });
    await sleep(200);
    expect(els.hero.hidden).toBe(false);
    expect(els.ovAdv.hidden).toBe(false);
    expect(els.ovAdvT.textContent).toBe('Совет за 22.10');
    expect(els.ovAdvTxt.textContent).toBe('Менеджеры не доводят клиента до записи');
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatch(/from=\d{4}-\d\d-\d\d.*to=\d{4}-\d\d-\d\d|to=.*from=/);
    // возврат на Обзор без смены периода запроса не делает; строка на месте
    vm.runInContext('showPage("sales"); showPage("overview");', ctx);
    expect(calls.length).toBe(1);
    expect(els.ovAdv.hidden).toBe(false);
    // кнопка ведёт на страницу «Продажи»
    els.ovAdvGo._on.click[0]();
    expect(vm.runInContext('PG_CURRENT', ctx)).toBe('sales');
  });

  it('format 1: первое предложение weakPoint; день без даты — «Совет по итогам дня» без числа', async () => {
    const { els } = runDashboard({ quality: V1 });
    await sleep(200);
    expect(els.ovAdv.hidden).toBe(false);
    expect(els.ovAdvTxt.textContent).toBe('Следующий шаг с датой предлагают в трети переписок (оценка 0,8 из 2).');
    const noDay = runDashboard({ quality: { ...V1, report: { ...V1.report, day: '' } } });
    await sleep(200);
    expect(noDay.els.ovAdvT.textContent).toBe('Совет по итогам дня');
    expect(noDay.els.ovAdv.hidden).toBe(false);
  });

  it('headline null (format 2): запасная фраза словаря; kk — казахские подпись и переход', async () => {
    const { els, ctx } = runDashboard({ quality: { ...V2, report: { ...V2.report, headline: null } } });
    await sleep(200);
    expect(els.ovAdvTxt.textContent).toBe('Главное за день ниже');
    vm.runInContext('setLang("kk"); ovAdvRender();', ctx);
    expect(els.ovAdvTxt.textContent).toBe('Күннің басты қорытындысы төменде');
    expect(els.ovAdvT.textContent).toBe('22.10 бойынша кеңес');
    expect(els.ovAdvGo._html === '' ? 'Сатылымда толығырақ' : '').toBe('Сатылымда толығырақ');
    expect(vm.runInContext('L(UI.ov_adv_go)', ctx)).toBe('Сатылымда толығырақ');
  });

  it('kk-интерфейс: казахский headline из kk-блока; нет kk-блока (старая запись) — русский', async () => {
    const kk = { ...V2, report: { ...V2.report, kk: { headline: 'Менеджерлер клиентті жазылымға алып бармайды', actions: [] } } };
    const a = runDashboard({ quality: kk });
    await sleep(200);
    vm.runInContext('setLang("kk"); ovAdvRender();', a.ctx);
    expect(a.els.ovAdvTxt.textContent).toBe('Менеджерлер клиентті жазылымға алып бармайды');
    vm.runInContext('setLang("ru"); ovAdvRender();', a.ctx);
    expect(a.els.ovAdvTxt.textContent).toBe('Менеджеры не доводят клиента до записи');
    // старая запись без kk-блока: kk-интерфейс показывает русский headline
    const b = runDashboard({ quality: { ...V2, report: { ...V2.report, kk: null } } });
    await sleep(200);
    vm.runInContext('setLang("kk"); ovAdvRender();', b.ctx);
    expect(b.els.ovAdvTxt.textContent).toBe('Менеджеры не доводят клиента до записи');
  });

  it('нет сводки, оценка выключена, старый сервер без эндпоинта, ошибка — строки нет; героя это не ломает', async () => {
    for (const q of [{ ...V2, report: null }, { enabled: false }, null, { enabled: true }]) {
      const { els, state } = runDashboard({ quality: q });
      await sleep(200);
      expect(state.errors).toEqual([]);
      expect(els.hero.hidden, JSON.stringify(q)).toBe(false);
      expect(els.ovAdv.hidden, JSON.stringify(q)).toBe(true);
    }
    // тот же ответ у «Продаж»: проверка длины и запретов применяется и к строке на Обзоре — headline с цифрой не показывается, берётся запасная фраза
    const { els } = runDashboard({ quality: { ...V2, report: { ...V2.report, headline: 'Теряем 40% клиентов' } } });
    await sleep(200);
    expect(els.ovAdvTxt.textContent).toBe('Главное за день ниже');
  });

  it('оценка в пути: герой и рекомендации уже на экране, строки совета ещё нет', async () => {
    const { els } = runDashboard({ quality: 'pending' });
    await sleep(200);
    expect(els.hero.hidden).toBe(false);
    expect(els.ovAdv.hidden).toBe(true);
  });

  it('разметка: ovAdv на странице «Обзор» между рекомендациями и плитками; в PG_MAP', () => {
    expect(INDEX).toMatch(/id="recSec"[\s\S]*?<section class="ov-adv" id="ovAdv" data-page="overview"[^>]*hidden>[\s\S]*?id="recTilesSec"/);
    expect(INDEX).toContain("overview: ['hero','aiRecSec','tlSec','recSec','ovAdv',");   // «Рекомендации ИИ» — сразу после героя
  });
});

// «Рекомендации ИИ» (Обзор и «Продажи»): ответ /api/tenant/ai-recommendations рисуется группами, тексты
// проверяются до показа; нет ответа (404 старого сервера) или пусто — блоки скрыты.
describe('рекомендации ИИ', () => {
  const item = (id: string, o: any = {}) => ({ id, priority: 'medium', title: 'Заголовок ' + id, text: 'Пояснение ' + id + ' с цифрой 42%.', effect: '+5% квалов', ...o });
  const DATA = {
    period: { from: '2026-10-01', to: '2026-10-31' }, generatedAt: '2026-11-04T16:10:00Z',
    groups: [
      { key: 'ads', items: [item('a1', { priority: 'high', kk: { title: 'Тақырып a1', text: 'Түсіндірме a1.', effect: '+5% квал' } }), item('a2', { title: 'x'.repeat(121) }), item('a3'), item('a4'), item('a5'), item('a6')] },
      { key: 'leads', items: [item('l1', { priority: 'low', effect: null })] },
      { key: 'issues', items: [item('i1')] },
      { key: 'other', items: [item('o1')] },
    ],
  };

  it('нет эндпоинта (404) — блоки на «Обзоре» и в «Продажах» скрыты, рендер не падает', async () => {
    const { els, state } = runDashboard();
    await sleep(50);
    expect(state.errors).toEqual([]);
    expect(els.aiRecSec.hidden).toBe(true);
    expect(els.slAi.hidden).toBe(true);
  });

  it('пустой список групп — блоки скрыты', async () => {
    const { els } = runDashboard({ aiRec: { period: {}, generatedAt: null, groups: [] } });
    await sleep(50);
    expect(els.aiRecSec.hidden).toBe(true);
    expect(els.slAi.hidden).toBe(true);
  });

  it('группы, метки приоритета, эффект; длинный заголовок не показан, в группе не больше 4, чужая группа пропущена', async () => {
    const { els } = runDashboard({ aiRec: DATA });
    await sleep(50);
    expect(els.aiRecSec.hidden).toBe(false);
    const h = els.aiRecGrid._html;
    expect(h).toContain('Реклама');
    expect(h).toContain('Обработка обращений');   // стенд — салон: свои слова
    expect(h).toContain('Найденные проблемы');
    expect(h).toContain('Важно');
    expect(h).toContain('Можно позже');
    expect(h).toContain('+5% квалов');
    expect(h).not.toContain('x'.repeat(121));
    expect(h).toContain('Заголовок a5');
    expect(h).not.toContain('Заголовок a6');        // a2 отброшен, из оставшихся показаны 4: a1 a3 a4 a5
    expect(h).not.toContain('Заголовок o1');
    expect(els.aiRecNote.textContent).toContain('обновлено 04.11, 21:10');
    // «Продажи»: только обработка заявок и найденные проблемы
    expect(els.slAi.hidden).toBe(false);
    expect(els.slAi._html).toContain('Заголовок l1');
    expect(els.slAi._html).toContain('Заголовок i1');
    expect(els.slAi._html).not.toContain('Заголовок a1');
  });

  it('kk: казахский текст карточки, если он есть; иначе русский', async () => {
    const { els, ctx } = runDashboard({ aiRec: DATA });
    await sleep(50);
    vm.runInContext('setLang("kk"); renderAiRec();', ctx);
    expect(els.aiRecGrid._html).toContain('Тақырып a1');
    expect(els.aiRecGrid._html).toContain('Заголовок a3');
    expect(els.aiRecGrid._html).toContain('Жарнама');
  });

  it('шаг тура «Рекомендации» указывает на блок ИИ, если он показан', async () => {
    const { els, ctx } = runDashboard({ aiRec: DATA, lsSeed: { 'dz-tour': '1' } });
    await sleep(50);
    vm.runInContext('tourShow(3, 1);', ctx);
    expect(els.tourT.textContent).toBe('Рекомендации');
    expect(vm.runInContext('TOUR_EL && TOUR_EL.id', ctx)).toBe('aiRecSec');
  });
});

// «Продажи» говорят о точках роста, а не об ошибках продавцов (решение владельца): подписи оценки
// переписок, проблем и флагов — нейтрально-помогающие в ru и kk; советов сводки — до 6.
describe('«Продажи»: помогающие формулировки', () => {
  it('подписи sales_* без обвинений («ошибки менеджеров», «худшие», «не предлагают», «грубость»…)', async () => {
    const { ctx } = runDashboard();
    await sleep(50);
    const all = JSON.parse(vm.runInContext('JSON.stringify(Object.keys(UI).filter(function(k){ return k.indexOf("sales_") === 0; }).map(function(k){ return [k, UI[k].ru, UI[k].kk]; }))', ctx));
    const bad = /ошибк|худш|менеджер не|не предлагают|не отвечают|не выясняют|не работают|не пишут|обещают и не|грубост|нашар|қател|дөрекі|жазбады/i;
    for (const [k, ru, kk] of all) {
      expect(String(typeof ru === 'string' ? ru : ''), k + ' ru').not.toMatch(bad);
      expect(String(typeof kk === 'string' ? kk : ''), k + ' kk').not.toMatch(bad);
    }
    expect(vm.runInContext('UI.sales_q_err_t.ru + "|" + UI.sales_q_worst_t.ru + "|" + UI.sales_q_pb_next_step_c.ru', ctx))
      .toBe('Точки роста в переписках|Переписки, где можно помочь клиенту|Без следующего шага');
  });

  it('советов сводки дня — до 6 (было 3)', () => {
    expect(INDEX).toContain('}).filter(function(a){ return a.d; }).slice(0, 6);');
  });
});
