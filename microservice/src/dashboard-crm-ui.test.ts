// Экраны дашборда для клиентов на CRM (amoCRM, Bitrix24) и блок Параплана. У салона Altegio они
// были, у CRM нет. Здесь проверяем РИСОВАНИЕ по ответам сервера (поля crmSummary, byPipeline,
// lostReasons, tiles и /api/tenant/paraplan/summary): страница исполняется в vm-песочнице с fetch-фейком.
//   - «Обзор»: плитки CRM («8 из 9 · 89%», null → «—»), воронки, блок «Параплан: ученики и оплаты»;
//   - «Кампании»: причины отказа (одна причина 100% → карточки нет);
//   - «Сверка»: все сделки периода по источникам (у CRM страница открыта);
//   - Параплан: два филиала, просрочена оплата → причина ru/kk; null → «нет данных»;
//   - ни «undefined», ни «NaN»; ключи словаря с префиксами crm_ и pp_, без длинных тире.
// Каркас (vm-песочница, fetch-фейк, минимальный DOM) — из dashboard-crm-render.test.ts. Страница
// берётся из СОБРАННОГО public/dashboard.html: перед тестом `make build-dashboard`.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(resolve(here, '../public/dashboard.html'), 'utf8');
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

const AD1 = '239100000000000001';
const C1 = '239100000000000101';
const zero = { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 };

/** Ответ /crm-leads CRM-тенанта (форма — как у настоящего сервера этой ветки). Девять сделок периода:
 *  реклама WhatsApp 5, сайт 2, TikTok 1, без метки 1; рекламных 8 из 9 → «8 из 9 · 89%». */
function crmLeads(over: Record<string, any> = {}) {
  return {
    total: 9, qualified: 3, won: 2, revenue: 90000,
    bySource: { facebook: { leads: 9, qualified: 3, notQual: 1, inWork: 4, won: 2, revenue: 90000 }, tiktok: zero, whatsapp: zero, untagged: zero },
    byAccount: {},
    byAd: { [AD1]: { leads: 9, qualified: 3, notQual: 1, inWork: 4, won: 2, revenue: 90000, source: 'facebook' } },
    byAdDay: { [AD1]: { '2026-10-05': { leads: 9, qualified: 3 } } },
    bySourceDay: { facebook: { '2026-10-05': { leads: 9, qualified: 3 } } },
    inWork: 4, notReachedQual: 4, stages: [],
    lostReasons: [{ name: 'Не отвечает', count: 2, share: 0.5 }, { name: 'Дорого', count: 1, share: 0.25 }, { name: 'Спам', count: 1, share: 0.25 }],
    crmSummary: {
      total: { deals: 9, qualified: 3, won: 2, revenue: 90000 },
      sources: {
        whatsapp: { deals: 5, qualified: 2, won: 1, revenue: 50000 },
        site: { deals: 2, qualified: 1, won: 1, revenue: 40000 },
        tiktok: { deals: 1, qualified: 0, won: 0, revenue: 0 },
        untagged: { deals: 1, qualified: 0, won: 0, revenue: 0 },
      },
    },
    byPipeline: [
      { id: '1', name: 'Продажи', leads: 6, qualified: 3, won: 2, revenue: 90000 },
      { id: '2', name: 'Повторные', leads: 4, qualified: 0, won: 0, revenue: 0 },
    ],
    tiles: { avgCheck: 45000, qualRate: 0.3333, inWork: 4, lost: 4, adDeals: 8, allDeals: 9, adShare: 8 / 9 },
    ...over,
  };
}

const PP_OK = {
  companyId: 'c1', branch: 'Алтын',
  status: { ok: true, reason: null, lastSyncAt: '2026-10-22T09:12:00.000Z', throttledUntil: null, lastTick: null },
  leads: 40, newStudents: 12, subscriptionSales: 7, subscriptionSalesSum: 245000, payments: 31, paymentsSum: 612000,
  paymentsByCategory: { 'Абонементы': { count: 18, sum: 420000 }, 'Пробное занятие': { count: 7, sum: 95000 }, 'Разовое посещение': { count: 4, sum: 60000 }, 'Допродажи': { count: 2, sum: 37000 } },
  fromAds: { students: 5, sales: 3, salesSum: 105000 },
};
const NULLS = { leads: null, newStudents: null, subscriptionSales: null, subscriptionSalesSum: null, payments: null, paymentsSum: null, paymentsByCategory: null, fromAds: null };
const PP_OVERDUE = {
  companyId: 'c2', branch: 'Жулдыз',
  status: { ok: false, reason: 'paraplan_payment_overdue', lastSyncAt: '2026-10-22T09:12:00.000Z', throttledUntil: null, lastTick: null },
  ...NULLS,
};

interface Opts { crmType?: string; crm?: any; paraplan?: any; dataSince?: string }

function json200(body: any) {
  return { status: 200, ok: true, async json() { return body; }, async text() { return JSON.stringify(body); } };
}

function makeFetch(o: Opts) {
  const fixtures: Record<string, any> = {
    'fb/insights': { data: [
      { ad_id: AD1, ad_name: 'Тарифы', campaign_id: C1, campaign_name: 'Доставка', adset_id: '239100000000000201', adset_name: 'Алматы', account_id: 'act_9', account_name: 'Каб', date_start: '2026-10-05', spend: 100, spend_kzt: 48000, impressions: 12000, clicks: 300, actions: [] },
    ] },
    'funnel': { data: [] }, 'quiz-funnel': { data: {} }, 'tiktok/insights': { data: [] }, 'campaign-classes': { classes: {} },
    'tiktok-funnel': { data: {}, byAd: {} }, 'crm-leads': o.crm || crmLeads(),
    'statuses': { campaigns: { [C1]: 'ACTIVE' }, adsets: {}, ads: {} }, 'accounts/health': { fb: [{ status: 1 }], tiktok: null },
  };
  return async function (url: string) {
    if (url.includes('/api/tenant/me')) return json200({ tenant: { name: 'Тест', crmType: o.crmType || 'bitrix24', analyticsSince: '2026-10-01', ...(o.dataSince ? { dataSince: o.dataSince } : {}) } });
    if (url.includes('open.er-api.com')) return json200({ rates: { KZT: 480 }, time_last_update_utc: 'x' });
    if (url.includes('/api/tenant/paraplan/summary')) {
      return o.paraplan === undefined ? { status: 404, async json() { return null; }, async text() { return ''; } } : json200(o.paraplan);
    }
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
  const els: Record<string, any> = {};
  const state = { errors: [] as string[] };
  const documentStub: any = {
    documentElement: makeEl('html'), body: makeEl('body'), title: '', activeElement: null,
    getElementById(id: string) { if (!els[id]) els[id] = makeEl(id); return els[id]; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    createElement(tag: string) { return makeEl('dyn-' + tag); },
    addEventListener() {}, removeEventListener() {},
  };
  const sandbox: any = {
    console, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, RegExp, Error,
    encodeURIComponent, decodeURIComponent, isFinite, isNaN, parseInt, parseFloat,
    Set, Map, Symbol, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams,
    document: documentStub,
    location: { pathname: '/d/test', reload() {} },
    history: { replaceState() {} },
    navigator: { userAgent: 'vitest' },
    localStorage: (() => { const m = new Map<string, string>(); return {
      getItem: (k: string) => (m.has(k) ? m.get(k) : null),
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
      removeItem: (k: string) => { m.delete(k); },
    }; })(),
    MutationObserver: function () { (this as any).observe = () => {}; (this as any).disconnect = () => {}; },
    Event: function (type: string) { (this as any).type = type; },
    fetch: makeFetch(o),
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
  return { state, els, sandbox, ctx };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = (code: string, ctx: any) => vm.runInContext(code, ctx);
const SPACE = '[\\s\\u00a0\\u202f]';
const pctsOf = (html: string) => [...html.matchAll(/<span class="sub">(\d+)%<\/span>/g)].map((m) => Number(m[1]));

/** Весь видимый текст страницы: любой блок, в который что-то записали. */
function allText(els: Record<string, any>) {
  return Object.keys(els).map((id) => String(els[id]._html || '') + ' ' + String(els[id].textContent || '')).join(' ');
}

describe('CRM (Bitrix24): плитки «Обзора»', () => {
  it('пять плиток; доля рекламы «8 из 9 · 89%» с одной подсказкой «i»', async () => {
    const { state, els } = runDashboard();
    await sleep(250);
    expect(state.errors, 'страница бросила исключение: ' + state.errors.join(' | ')).toEqual([]);
    expect(els.recTilesSec.hidden).toBe(false);
    const h = els.recTiles._html;
    for (const t of ['Средний чек', 'Конверсия в квал', 'В работе', 'Провалены', 'Доля рекламы в сделках CRM']) expect(h, t).toContain(t);
    expect(h).toMatch(new RegExp('45' + SPACE + '000<span class="cur">₸</span>'));   // средний чек
    expect(h).toContain('33,3%');                                   // конверсия в квал (0,3333)
    expect(h).toContain('<span class="num num-m">4</span>');        // в работе / провалены
    expect(h).toContain('8 из 9 · 89%');
    expect(h.match(/class="info"/g)?.length).toBe(1);               // одна подсказка, у доли
    expect(h).not.toContain('Визиты');                              // салонных слов нет
    expect(h).not.toContain('в записях');
    // подсказка «i» открывается и говорит про сделки CRM (а не про записи салона)
    els.crmSharePop.hidden = true;   // в разметке поповер закрыт (стаб атрибута hidden не знает)
    els['info-crmshare'].onclick();
    expect(els.crmSharePop.textContent).toBe('Какая часть всех сделок CRM за период пришла с рекламы. Остальные созданы без рекламной метки.');
    expect(els.crmSharePop.hidden).toBe(false);
  });

  it('null в tiles (нечего делить) → «—» без валюты и без «из»', async () => {
    const { els, ctx } = runDashboard();
    await sleep(250);
    run('window.CRM.tiles = { avgCheck: null, qualRate: null, inWork: 0, lost: 0, adDeals: 0, allDeals: 0, adShare: null }; renderTiles(LAST_TOT);', ctx);
    const h = els.recTiles._html;
    expect(h.match(/<span class="num num-m">—<\/span>/g)?.length).toBe(3);   // чек, конверсия, доля
    expect(h).not.toContain('—<span class="cur"');
    expect(h).toContain('<span class="num num-m">0</span>');
    expect(h).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('старый сервер без tiles: плиток нет, блок скрыт, страница живая', async () => {
    const { state, els } = runDashboard({ crm: crmLeads({ tiles: null, crmSummary: null, byPipeline: [], lostReasons: [] }) });
    await sleep(250);
    expect(state.errors).toEqual([]);
    expect(els.recTilesSec.hidden).toBe(true);
    expect(els.crmPipeSec.hidden).toBe(true);
    expect(els.lossreasons.hidden).toBe(true);
  });

  it('kk: подписи и «{a} / {t} · {p}%»', async () => {
    const { els, ctx } = runDashboard();
    await sleep(250);
    run('setLang("kk");', ctx);
    const h = els.recTiles._html;
    for (const t of ['Орташа чек', 'Квалға конверсия', 'Жұмыста', 'Сәтсіз', 'CRM мәмілелеріндегі жарнама үлесі', '8 / 9 · 89%']) expect(h, t).toContain(t);
  });
});

describe('CRM: «Сверка с CRM» (все сделки периода по источникам)', () => {
  it('«Сверка» открывается у CRM: меню видно, страница recon, блок Altegio скрыт', async () => {
    const { els, ctx } = runDashboard();
    await sleep(250);
    run('syncReconNav(); showPage("recon");', ctx);
    expect(els['side-recon'].hidden).toBe(false);
    expect(els['more-recon'].hidden).toBe(false);
    expect(run('document.body.getAttribute("data-pg")', ctx)).toBe('recon');
    expect(els.crmRecSec.hidden).toBe(false);
    expect(els.altSec.hidden).toBe(true);
  });

  it('четыре источника, всего, доли в сумме 100; подпись про все сделки CRM', async () => {
    const { els, ctx } = runDashboard();
    await sleep(250);
    expect(els.crmRecN.textContent).toBe('Сделок в CRM за период: 9');
    const h = els.crmRecList._html;
    for (const t of ['Реклама WhatsApp', 'Сайт', 'TikTok', 'Без метки', 'Всего']) expect(h, t).toContain(t);
    expect(h).toMatch(new RegExp('Квалы 2 · Продажи 1 · Выручка 50' + SPACE + '000 ₸'));
    expect(h).toMatch(new RegExp('Квалы 3 · Продажи 2 · Выручка 90' + SPACE + '000 ₸'));   // «Всего»
    const p = pctsOf(h);
    expect(p).toEqual([56, 22, 11, 11]);
    expect(p.reduce((s, x) => s + x, 0)).toBe(100);
    expect(els.crmRecStrip._html.match(/<i /g)?.length).toBe(4);
    expect(els.crmRecStrip.getAttribute('aria-label')).toContain('Реклама WhatsApp 5');
    // подпись над блоком: все сделки в CRM, не только с рекламы (без длинного тире); «сделки» тут все записи CRM, выигранные зовутся «продажи»
    expect(run('UI.crm_rec_cap.ru', ctx)).toBe('Здесь все сделки в CRM за период, не только с рекламы. Поэтому их больше, чем заявок на «Обзоре».');
    expect(INDEX).toMatch(/id="crmRecSec" data-page="recon"/);
  });

  it('расхождение Σ источников и total — отдельной строкой, а не молчаливой подгонкой', async () => {
    const crm = crmLeads();
    crm.crmSummary.total.deals = 10;
    const { els } = runDashboard({ crm });
    await sleep(250);
    expect(els.crmRecList._html).toContain('Расхождение');
  });

  it('сделок за период нет / сервер не прислал crmSummary → «Нет данных за период», без исключений', async () => {
    for (const crm of [crmLeads({ crmSummary: null }), crmLeads({ crmSummary: { total: { deals: 0, qualified: 0, won: 0, revenue: 0 }, sources: {} } })]) {
      const { state, els } = runDashboard({ crm });
      await sleep(250);
      expect(state.errors).toEqual([]);
      expect(els.crmRecSec.hidden).toBe(false);
      expect(els.crmRecN.textContent).toBe('Нет данных за период');
      expect(els.crmRecList._html).toBe('');
    }
  });

  it('kk: подписи источников', async () => {
    const { els, ctx } = runDashboard();
    await sleep(250);
    run('setLang("kk");', ctx);
    expect(els.crmRecN.textContent).toBe('Кезеңдегі CRM мәмілелері: 9');
    for (const t of ['WhatsApp жарнамасы', 'Белгісіз', 'Барлығы', 'Квалдар 2 · Сатылымдар 1']) expect(els.crmRecList._html, t).toContain(t);
  });
});

describe('CRM: воронки вместо «Филиалов»', () => {
  it('две воронки: заявки, квалы, продажи, выручка, полоса доли; без нажатия и без «Нажмите»', async () => {
    const { els } = runDashboard();
    await sleep(250);
    expect(els.crmPipeSec.hidden).toBe(false);
    expect(els.brSec.hidden).toBe(true);                      // «Филиалов» у CRM нет
    const h = els.crmPipeRows._html;
    expect(h).toContain('Продажи');
    expect(h).toContain('Повторные');
    expect(h).toContain('Заявки 6 · Квалы 3 · Продажи 2');
    expect(h).toContain('Заявки 4 · Квалы 0 · Продажи 0');
    expect(h).toMatch(new RegExp('90' + SPACE + '000'));       // выручка воронки
    expect(h).toContain('6 из 10');
    expect(pctsOf('')).toEqual([]);
    expect([...h.matchAll(/class="br-fill" style="width:(\d+)%"/g)].map((m) => Number(m[1]))).toEqual([60, 40]);
    expect(h).not.toContain('<button');
    expect(h).not.toContain('js-br');
    const sec = INDEX.match(/<section[^>]*id="crmPipeSec"[\s\S]*?<\/section>/)![0];
    expect(sec).not.toMatch(/Нажмите|hint/);
  });

  it('одна воронка (byPipeline пуст) → карточки нет', async () => {
    const { els } = runDashboard({ crm: crmLeads({ byPipeline: [] }) });
    await sleep(250);
    expect(els.crmPipeSec.hidden).toBe(true);
  });
});

describe('CRM: причины отказа на «Кампаниях»', () => {
  it('Bitrix: причина, количество, доля; Σ долей 100', async () => {
    const { els } = runDashboard();
    await sleep(250);
    expect(els.lossreasons.hidden).toBe(false);
    const h = els.lossRows._html;
    for (const t of ['Не отвечает', 'Дорого', 'Спам']) expect(h, t).toContain(t);
    expect(pctsOf(h)).toEqual([50, 25, 25]);
    expect(els.lossN.textContent).toBe('Отказов: 4');
  });

  it('amoCRM: одна причина 100% (нет справочника причин) → карточки нет; остальное рисуется', async () => {
    const { state, els } = runDashboard({
      crmType: 'amocrm',
      crm: crmLeads({ lostReasons: [{ name: 'Закрыто и не реализовано', count: 4, share: 1 }], byPipeline: [] }),
    });
    await sleep(250);
    expect(state.errors).toEqual([]);
    expect(els.lossreasons.hidden).toBe(true);
    expect(els.recTilesSec.hidden).toBe(false);
    expect(els.crmRecSec.hidden).toBe(false);
    expect(els.recTiles._html).toContain('8 из 9 · 89%');
  });
});

describe('Параплан: блок «Параплан: ученики и оплаты»', () => {
  it('два филиала, у второго просрочена оплата: цифры, категории, «с рекламы», причина ru', async () => {
    const { state, els } = runDashboard({ paraplan: { branches: [PP_OK, PP_OVERDUE] } });
    await sleep(300);
    expect(state.errors).toEqual([]);
    expect(els.ppSec.hidden).toBe(false);
    const h = els.ppBody._html;
    // ячейки «Ученик заведён» больше нет: заявками клиент не пользуется, там всегда 0
    for (const t of ['Алтын', 'Жулдыз', 'Купил абонемент', 'Оплаты', 'Выручка по категориям', 'С рекламы', 'Абонементы', 'Пробное занятие']) expect(h, t).toContain(t);
    expect(h).not.toContain('<span class="micro">Ученик заведён</span>');
    expect(h).not.toContain('<span class="num">12</span>');              // newStudents больше не рисуем
    expect(INDEX).toContain('.dz .pp-m{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));margin-top:16px}');
    expect(h).toContain('Данные на 22.10, 14:12');                       // последняя синхронизация по Алматы
    expect(h).toMatch(new RegExp('245' + SPACE + '000 ₸'));              // сумма абонементов
    expect(h).toMatch(new RegExp('612' + SPACE + '000 ₸'));              // сумма оплат
    expect(h).toContain('18 оплат');
    expect(h).toContain('Ученик заведён 5 · Купил абонемент 3 · 105');   // срез «с рекламы»
    // просрочен платёж Параплана: подпись из ТЗ дословно, у филиала две «нет данных»
    expect(h).toContain('Продажи абонементов временно недоступны: подписка Параплана не оплачена');
    const overdue = h.slice(h.indexOf('Жулдыз'));
    expect(overdue.match(/нет данных/g)?.length).toBe(2);
    expect(overdue).not.toMatch(/>0</);                                  // нули вместо данных не ставим
  });

  it('kk: подпись просроченной оплаты и «дерек жоқ»', async () => {
    const { els, ctx } = runDashboard({ paraplan: { branches: [PP_OK, PP_OVERDUE] } });
    await sleep(300);
    run('setLang("kk");', ctx);
    const h = els.ppBody._html;
    expect(h).toContain('Абонемент сатылымдары уақытша қолжетімсіз: Параплан жазылымы төленбеген');
    expect(h).toContain('дерек жоқ');
    expect(h).toContain('Оқушы тіркелді');
    expect(h).toContain('Санаттар бойынша түсім');
    expect(h).toContain('Деректер: 22.10, 14:12');
  });

  it('null в отдельных полях (филиал ок) → «нет данных» там, где пусто, цифры там, где есть', async () => {
    const part = { ...PP_OK, subscriptionSales: null, subscriptionSalesSum: null, paymentsByCategory: null, fromAds: null };
    const { els } = runDashboard({ paraplan: { branches: [part] } });
    await sleep(300);
    const h = els.ppBody._html;
    expect(h.match(/нет данных/g)?.length).toBe(3);   // абонементы, категории, «с рекламы»
    expect(h).toContain('<span class="num">31</span>');   // оплаты (newStudents больше не рисуем)
    expect(h).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('причина не из списка и остановка с действием: не показываем код, показываем текст', async () => {
    const odd = { ...PP_OVERDUE, status: { ok: false, reason: 'something_new', lastSyncAt: null } };
    const cap = { ...PP_OVERDUE, branch: 'Капча', status: { ok: false, reason: 'captcha', lastSyncAt: null } };
    const { els } = runDashboard({ paraplan: { branches: [odd, cap] } });
    await sleep(300);
    const h = els.ppBody._html;
    expect(h).toContain('Данные из Параплана временно недоступны');
    expect(h).not.toContain('something_new');
    expect(h).toContain('Параплан запросил проверку на робота');
    expect(h.match(/pp-why-bad/g)?.length).toBe(1);   // капча требует действий менеджера (красный)
    expect(h.match(/pp-why apiwarn/g)?.length).toBe(1);   // неизвестная причина: временная, жёлтая
  });

  it('тенант без Параплана (пустой список), старый сервер (404), ошибка: блока нет', async () => {
    for (const paraplan of [{ branches: [] }, undefined]) {
      const { state, els } = runDashboard({ paraplan });
      await sleep(300);
      expect(state.errors).toEqual([]);
      expect(els.ppSec.hidden).toBe(true);
    }
  });

  it('у Altegio блока Параплана нет, даже если ответ пришёл', async () => {
    const { els, ctx } = runDashboard({ paraplan: { branches: [PP_OK] } });
    await sleep(300);
    expect(els.ppSec.hidden).toBe(false);
    run('TENANT = { crmType: "altegio" }; renderPp();', ctx);
    expect(els.ppSec.hidden).toBe(true);
  });

  it('смена периода — новый запрос; тот же период (язык, фильтры) — без запроса', async () => {
    const { sandbox, ctx } = runDashboard({ paraplan: { branches: [PP_OK] } });
    await sleep(300);
    const urls: string[] = [];
    const real = sandbox.fetch;
    sandbox.fetch = (u: string, i: any) => { urls.push(u); return real(u, i); };
    run('setLang("kk"); render();', ctx);
    await sleep(100);
    expect(urls.filter((u) => u.includes('paraplan/summary'))).toEqual([]);
    run('document.getElementById("from").value = "2026-09-01"; render();', ctx);
    await sleep(100);
    expect(urls.filter((u) => u.includes('paraplan/summary?from=2026-09-01')).length).toBe(1);
  });
});

describe('Параплан: подписи героя «Воронка рекламы»', () => {
  const lbl = (h: string) => [...h.matchAll(/<span class="lbl">([^<]*)<\/span>/g)].map((m) => m[1]);

  it('CRM без Параплана: единый словарь этапов («Заявки», «Квалы», «Продажи», «Выручка»)', async () => {
    const { state, els } = runDashboard();
    await sleep(300);
    expect(state.errors).toEqual([]);
    expect(lbl(els.funnel._html)).toEqual(['Расход', 'Заявки', 'Квалы', 'Продажи', 'Выручка']);
    expect(els.funnel._html).not.toContain('Ученик заведён');
  });

  it('филиалы Параплана пришли: «Ученик заведён», «Купил абонемент», «Выручка»; цифры шагов те же', async () => {
    const plain = runDashboard();
    await sleep(300);
    const nums = (h: string) => [...h.matchAll(/<span class="num[^"]*">([^<]*)(?:<span class="cur">[^<]*<\/span>)?<\/span>/g)].map((m) => m[1]);
    const before = nums(plain.els.funnel._html);

    const { state, els } = runDashboard({ paraplan: { branches: [PP_OK, PP_OVERDUE] } });
    await sleep(300);
    expect(state.errors).toEqual([]);
    expect(lbl(els.funnel._html)).toEqual(['Расход', 'Заявки', 'Ученик заведён', 'Купил абонемент', 'Выручка']);
    expect(els.funnel._html).not.toMatch(/Квалы|Квалифицированы|>Сделки<|>Продажи<|Оплатили/);
    expect(nums(els.funnel._html)).toEqual(before);   // меняются только подписи, не расчёт
  });

  it('kk: «Оқушы тіркелді», «Абонемент алды», «Түсім»', async () => {
    const { els, ctx } = runDashboard({ paraplan: { branches: [PP_OK] } });
    await sleep(300);
    run('setLang("kk");', ctx);
    expect(lbl(els.funnel._html)).toEqual(['Шығын', 'Өтінімдер', 'Оқушы тіркелді', 'Абонемент алды', 'Түсім']);
  });

  it('смена периода не возвращает героя к словам CRM; у Altegio словарь свой, даже с ответом Параплана', async () => {
    const { els, ctx } = runDashboard({ paraplan: { branches: [PP_OK] } });
    await sleep(300);
    run('document.getElementById("from").value = "2026-09-01"; render();', ctx);   // ответ Параплана за новый период ещё в пути
    expect(lbl(els.funnel._html)).toContain('Ученик заведён');
    await sleep(100);
    run('TENANT = { crmType: "altegio" }; renderHero(LAST_TOT);', ctx);
    expect(lbl(els.funnel._html)).toEqual(['Расход', 'Обращения', 'Записались', 'Пришли', 'Выручка']);
  });

  it('словарь paraplan: те же ключи, что у crm, без длинных тире', () => {
    const grab = (name: string) => {
      const m = INDEX.match(new RegExp('\\n  ' + name + ':\\{\\s*\\n    ru:\\{([^}]*)\\},\\s*\\n    kk:\\{([^}]*)\\}'));
      expect(m, name).toBeTruthy();
      return { ru: m![1], kk: m![2] };
    };
    const keys = (s: string) => [...s.matchAll(/(\w+):'/g)].map((x) => x[1]);
    const crm = grab('crm'), pp = grab('paraplan');
    expect(keys(pp.ru)).toEqual(keys(crm.ru));
    expect(keys(pp.kk)).toEqual(keys(crm.ru));
    expect(pp.ru + pp.kk).not.toMatch(/[—–]/);
  });
});

describe('Тенант с Парапланом: цифры Bitrix не показываем', () => {
  it('crmTilesHtml: у Параплана пустая строка, у CRM плитки на месте', async () => {
    const { ctx } = runDashboard({ paraplan: { branches: [PP_OK] } });
    await sleep(300);
    expect(run('TENANT = { paraplan: true }; crmTilesHtml()', ctx)).toBe('');
    expect(run('TENANT = { crmType: "bitrix24" }; PP_SEEN = false; crmTilesHtml()', ctx)).not.toBe('');
  });

  it('«Сверка с CRM»: у Параплана нет «Квалы · Продажи · Выручка», есть одна строка про Параплан; у CRM как раньше', async () => {
    const { els, ctx } = runDashboard({ paraplan: { branches: [PP_OK] } });
    await sleep(300);
    run('showPage("recon"); TENANT = { crmType: "bitrix24" }; PP_SEEN = false; renderCrmRec();', ctx);
    expect(els.crmRecList._html).toContain('Квалы 2 · Продажи 1 · Выручка 50');   // до Параплана — как раньше
    run('TENANT = { paraplan: true }; renderCrmRec();', ctx);
    const h = els.crmRecList._html;
    expect(h).not.toContain('Квалы');
    expect(h).not.toContain('Выручка');
    for (const t of ['Реклама WhatsApp', 'Сайт', 'TikTok', 'Без метки', 'Всего']) expect(h, t).toContain(t);   // сделки по источникам остались
    expect(h).toContain('Ученики и продажи считаются по Параплану: блок «Параплан» на «Обзоре» и страница «Продажи».');
    run('setLang("kk"); renderCrmRec();', ctx);
    expect(els.crmRecList._html).toContain('Оқушылар мен сатылымдар Параплан бойынша');
  });

  it('баннер «Аналитика с …»: у салона слова салона дословно, у Параплана — ученики и абонементы', async () => {
    const { els, ctx } = runDashboard({ crmType: 'altegio' });
    await sleep(300);
    run('ANALYTICS_SINCE = "2026-10-01"; document.getElementById("from").value = "2026-10-01"; renderSince();', ctx);
    expect(els.since.title).toBe('В этот день подключили WhatsApp: с него обращения, записи и визиты считаются полностью');
    expect(els.sincewarn._html).toContain('обращения, записи и визиты считаются полностью.');
    run('TENANT = { paraplan: true }; renderSince();', ctx);
    expect(els.since.title).toContain('заявки, ученики и абонементы считаются полностью');
    expect(els.sincewarn._html).toContain('заявки, ученики и абонементы считаются полностью.');
    run('setLang("kk"); renderSince();', ctx);
    expect(els.since.title).toContain('өтінімдер, оқушылар мен абонементтер');
    run('setLang("ru"); TENANT = {}; renderSince();', ctx);   // CRM: заявки, квалы и продажи
    expect(els.since.title).toContain('заявки, квалы и продажи');
  });
});

describe('нет «undefined» / «NaN» / «Infinity» ни в одном блоке', () => {
  for (const [name, o] of [
    ['bitrix + параплан', { paraplan: { branches: [PP_OK, PP_OVERDUE] } }],
    ['amo, одна причина', { crmType: 'amocrm', crm: crmLeads({ lostReasons: [{ name: 'x', count: 4, share: 1 }], byPipeline: [] }) }],
    ['старый сервер', { crm: crmLeads({ tiles: null, crmSummary: null, byPipeline: [], lostReasons: [] }) }],
    ['нули и null', { crm: crmLeads({ tiles: { avgCheck: null, qualRate: null, inWork: 0, lost: 0, adDeals: 0, allDeals: 0, adShare: null }, crmSummary: { total: { deals: 0, qualified: 0, won: 0, revenue: 0 }, sources: {} }, lostReasons: [], byPipeline: [] }), paraplan: { branches: [{ ...PP_OK, ...NULLS }] } }],
  ] as Array<[string, Opts]>) {
    for (const lang of ['ru', 'kk']) {
      it(`${name}, ${lang}`, async () => {
        const { state, els, ctx } = runDashboard(o);
        await sleep(300);
        if (lang === 'kk') { run('setLang("kk");', ctx); await sleep(20); }
        run('showPage("recon");', ctx);
        expect(state.errors).toEqual([]);
        const text = allText(els);
        for (const bad of ['undefined', 'NaN', 'Infinity']) expect(text, `"${bad}" на экране (${name}, ${lang})`).not.toContain(bad);
      });
    }
  }
});

describe('словарь: ключи crm_ и pp_', () => {
  const keys = (ctx: any): string[] => JSON.parse(run('JSON.stringify(Object.keys(UI))', ctx));
  const REASONS = ['captcha', 'login_failed', 'unauthorized', 'company_mismatch', 'shape_changed', 'stale', 'not_synced', 'partial', 'period_not_covered', 'throttled', 'paraplan_payment_overdue', 'other'];

  it('все ключи, которые использует код, есть в UI; у каждого непустые ru и kk без длинных тире', () => {
    const { ctx } = runDashboard();
    const all = keys(ctx);
    const own = all.filter((k) => k.startsWith('crm_') || k.startsWith('pp_'));
    expect(own.filter((k) => k.startsWith('crm_')).length).toBeGreaterThanOrEqual(20);
    expect(own.filter((k) => k.startsWith('pp_')).length).toBeGreaterThanOrEqual(20);
    const used = new Set<string>();
    for (const m of INDEX.matchAll(/\bUI\.((?:crm|pp)_\w+)/g)) used.add(m[1]);
    for (const m of INDEX.matchAll(/L\(UI\[lab\]\)|tile\('((?:crm|pp)_\w+)'/g)) if (m[1]) used.add(m[1]);
    for (const m of INDEX.matchAll(/(?:cell|tile)\('((?:crm|pp)_\w+)'/g)) used.add(m[1]);
    for (const m of INDEX.matchAll(/'((?:crm_src|pp_r)_\w+)'/g)) used.add(m[1]);
    for (const k of used) expect(all, 'ключ ' + k + ' используется, но не объявлен').toContain(k);
    for (const k of own) {
      const v = JSON.parse(run(`JSON.stringify(UI[${JSON.stringify(k)}])`, ctx));
      for (const lang of ['ru', 'kk']) {
        expect(typeof v[lang], `${k}.${lang}`).toBe('string');
        expect(v[lang].trim().length, `${k}.${lang} пусто`).toBeGreaterThan(0);
        expect(v[lang], `${k}.${lang}: длинное тире`).not.toMatch(/[—–]/);
      }
    }
  });

  it('у каждой причины статуса Параплана есть подпись ru и kk; просрочка оплаты дословно из протокола', () => {
    const { ctx } = runDashboard();
    const all = keys(ctx);
    for (const r of REASONS) expect(all, 'pp_r_' + r).toContain('pp_r_' + r);
    expect(run('UI.pp_r_paraplan_payment_overdue.ru', ctx)).toBe('Продажи абонементов временно недоступны: подписка Параплана не оплачена');
    expect(run('UI.pp_r_paraplan_payment_overdue.kk', ctx)).toBe('Абонемент сатылымдары уақытша қолжетімсіз: Параплан жазылымы төленбеген');
    expect(run('UI.pp_students.ru', ctx)).toBe('Ученик заведён');
    expect(run('UI.pp_sub.ru', ctx)).toBe('Купил абонемент');
    expect(run('UI.pp_t.ru', ctx)).toBe('Параплан: ученики и оплаты');
  });

  it('разметка новых секций: страница в PG_MAP, CSS-классы с префиксами crm- / pp-', () => {
    const { ctx } = runDashboard();
    const map = JSON.parse(run('JSON.stringify(PG_MAP)', ctx));
    expect(map.overview).toEqual(expect.arrayContaining(['crmPipeSec', 'ppSec']));
    expect(map.recon).toEqual(expect.arrayContaining(['altSec', 'crmRecSec']));
    expect(map.camps).toContain('lossreasons');
    // новые классы: только crm-* и pp-* (остальные — существующие br-*, alt-*, tile, info)
    const css = INDEX.match(/\/\* ── CRM \(amoCRM, Bitrix24\) и Параплан[\s\S]*?(?=\/\* ── «Выводы»)/)![0];
    const classes = [...css.matchAll(/\.dz \.([a-z][\w-]*)/g)].map((m) => m[1]);
    expect(classes.length).toBeGreaterThan(10);
    for (const c of new Set(classes)) {
      if (['sw', 'k', 'v', 'sub', 'micro', 'num', 'ic', 'br-meta'].includes(c)) continue;   // вложенные существующие классы
      expect(c, 'класс ' + c).toMatch(/^(crm|pp)-/);
    }
  });
});

// Тенант с Парапланом: все экраны говорят «Ученики» и «Абонементы» (решение владельца 27.10).
describe('словарь Параплана на всех экранах', () => {
  it('у Параплана метрики и «Продажи» говорят словами Параплана', async () => {
    const { state, ctx } = runDashboard({ paraplan: { branches: [PP_OK] } });
    await sleep(60);
    expect(state.errors).toEqual([]);
    run('applyVocab("paraplan"); PP_SEEN = true;', ctx);
    expect(run('[M.qualified.lab.ru, M.sales.lab.ru, M.cpl_qual.lab.ru, M.cpl_sale.lab.ru]', ctx)).toEqual(['Ученики', 'Абонементы', 'Цена ученика', 'Цена абонемента']);
    expect(run('[slWord("q"), slWord("z"), slWord("to"), slWord("h_conv")]', ctx)).toEqual(['Ученики', 'Абонементы', 'абонемента', 'Заявки']);
    // ни одна подпись словарей, которые видит тенант с Парапланом, не говорит «квал»
    const kval = run('Object.keys(UI_PARAPLAN).concat(Object.keys(PARAPLAN_M)).map(function(k){ var x = UI[k] && UI[k].ru !== undefined ? UI[k].ru : (M[k] && M[k].lab ? M[k].lab.ru + " " + (M[k].hint ? M[k].hint.ru : "") : ""); return typeof x === "string" ? x : ""; }).filter(function(s){ return /квал/i.test(s); })', ctx);
    expect(kval).toEqual([]);
    expect(run('[L(UI.lg_b_crm), L(UI.lg_r_crm), L(UI.romi_few_crm)]', ctx)).toEqual(['Ученики, без абонемента', 'Не стали учениками', 'Мало данных: учеников {n}, для ROAS нужно 2']);
  });

  // «Креативы» (решение владельца 28.10): у Параплана на карточке абонементы и «Заявки» без «CRM»;
  // объявление без расхода, но с заявкой или учеником, видно, иначе сумма карточек не сходится с героем.
  const CREO_ROWS = `[
    {ad_id:"1", ad_name:"A", campaign:"WPP", spend_kzt:1000, crm_leads:2, qualified:1, sales:1, cpl_crm:500},
    {ad_id:"2", ad_name:"B", campaign:"WPP", spend_kzt:0, crm_leads:1, qualified:1, sales:0},
    {ad_id:"3", ad_name:"C", campaign:"T", spend_kzt:0, impressions:10, crm_leads:0, qualified:0, sales:0},
    {ad_id:"__noad_whatsapp__", ad_name:"WA_NOAD", campaign_id:"noad_whatsapp", spend_kzt:0, crm_leads:4},
    {ad_id:"u", ad_name:"CRM_NOATTR", campaign_id:"crm_noattr", spend_kzt:0, crm_leads:5}
  ]`;
  it('«Креативы» у Параплана: абонементы на карточке, «Заявки» без CRM, объявление без расхода с заявкой видно', async () => {
    const { state, ctx } = runDashboard({ paraplan: { branches: [PP_OK] } });
    await sleep(60);
    expect(state.errors).toEqual([]);
    const html: string = run(`applyVocab("paraplan"); renderCreo(${CREO_ROWS}); document.getElementById("creoGrid").innerHTML`, ctx);
    expect(html).toContain('data-cr="1"');
    expect(html, 'расхода нет, но заявка и ученик есть').toContain('data-cr="2"');
    expect(html, 'ни расхода, ни результата').not.toContain('data-cr="3"');
    expect(html, 'служебные строки не креативы').not.toMatch(/WA_NOAD|CRM_NOATTR/);
    expect(html).toMatch(/Абонементы <b>1<\/b>/);
    expect(html).toMatch(/Заявки <b>2<\/b>/);
    expect(html).not.toMatch(/Заявки CRM|квал/i);
  });

  it('«Креативы» у CRM без Параплана: подписи прежние, абонементов нет', async () => {
    const { ctx } = runDashboard();
    await sleep(60);
    const html: string = run(`renderCreo(${CREO_ROWS}); document.getElementById("creoGrid").innerHTML`, ctx);
    expect(html).toMatch(/Заявки CRM <b>2<\/b>/);
    expect(html).not.toMatch(/Абонемент|Продажи <b>/);
    expect(html).toContain('data-cr="2"');
  });

  it('у CRM без Параплана слова прежние', async () => {
    const { ctx } = runDashboard();
    await sleep(60);
    expect(run('[M.qualified.lab.ru, M.sales.lab.ru, slWord("q"), slWord("z")]', ctx)).toEqual(['Квалы', 'Продажи', 'Квалы', 'Продажи']);
  });

  it('«Дороже всего заявка» только если кампаний с ценой больше одной и она правда дороже средней', () => {
    const { ctx } = runDashboard();
    const one = run('cmpInsights([{name:"A", agg:{crm_leads:11, qualified:1, spend_kzt:40000, cpl_crm:3783}}], 9178).dear', ctx);
    expect(one).toBeNull();
    const two = run('cmpInsights([{name:"A", agg:{crm_leads:5, spend_kzt:50000, cpl_crm:10000}}, {name:"B", agg:{crm_leads:10, spend_kzt:30000, cpl_crm:3000}}], 5333).dear', ctx);
    expect(two && two.name).toBe('A');
  });
});

// Календарь не даёт выбрать дни раньше начала данных клиента (решение владельца 28.10.2026).
describe('период не раньше начала данных клиента', () => {
  it('«30 дней» и ссылка с ранней датой подтягиваются к dataSince', async () => {
    const since = run('(function(){ var d = new Date(almatyYmd(new Date()) + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - 5); return iso(d); })()', runDashboard().ctx);
    const { ctx } = runDashboard({ dataSince: since });
    await sleep(80);
    expect(run('DATA_SINCE', ctx)).toBe(since);
    expect(run('document.getElementById("from").value', ctx)).toBe(since);
    run('document.getElementById("from").value = "2026-01-01"; load();', ctx);
    expect(run('document.getElementById("from").value', ctx)).toBe(since);
  });

  it('без dataSince период не трогаем', async () => {
    const { ctx } = runDashboard();
    await sleep(80);
    run('document.getElementById("from").value = "2026-01-01"; load();', ctx);
    expect(run('document.getElementById("from").value', ctx)).toBe('2026-01-01');
  });
});
