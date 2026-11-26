// Рендер дашборда на Bitrix-тенанте (crmType bitrix24, crm-leads без vocab:'salon') —
// исправления ревью 23.10, находки 1, 2, 4: клиент на amoCRM/Bitrix не должен видеть
// салонные слова («Запись», «Визит», «Записи») и подменённые числа:
//   1) строка-итог героя: «продаж» = t.sales, а не t.qualified (шаг «Квалы»);
//   2) ROAS героя без сделок — «Недостаточно данных», не «0%»;
//   4) пиксель и прогноз — слова из активного словаря: «Квал (Lead)», «Сделка (Purchase)»,
//      «Квалы» в прогнозе.
// Каркас (vm-песочница, fetch-фейк, минимальный DOM) — из dashboard-salon-render.test.ts.
// Фикстура endпоинтов — контракт countBitrixLeads (bitrix-funnel.ts): total/qualified/won/
// revenue, bySource, byAd, byAdDay, inWork/notReachedQual, stages/lostReasons, без vocab.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(resolve(here, '../public/dashboard.html'), 'utf8');

const AD1 = '239100000000000001';
const AD2 = '239100000000000002';
const C1 = '239100000000000101';
const zero = { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 };

// Σ по byAd === CRM: заявки 20 (12+8), квалы 5 (3+2), сделки 3, выручка 150 000 ₸.
// Расход строк: 80 000 + 40 000 = 120 000 ₸ → ROAS периода 150/120 = 125%.
const BITRIX_FIXTURES: Record<string, any> = {
  'fb/insights': { data: [
    { ad_id: AD1, ad_name: 'Рotate КП', campaign_id: C1, campaign_name: 'Карго_Доставка', adset_id: '239100000000000201', adset_name: 'Алматы', account_id: 'act_9', account_name: 'Каб Карго', date_start: '2026-10-05', spend: 166.7, spend_kzt: 80000, impressions: 12000, clicks: 300, actions: [] },
    { ad_id: AD2, ad_name: 'Тарифы', campaign_id: C1, campaign_name: 'Карго_Доставка', adset_id: '239100000000000201', adset_name: 'Алматы', account_id: 'act_9', account_name: 'Каб Карго', date_start: '2026-10-05', spend: 83.3, spend_kzt: 40000, impressions: 9000, clicks: 210, actions: [] },
  ] },
  'funnel': { data: [] },
  'quiz-funnel': { data: {} },
  'tiktok/insights': { data: [] },
  'campaign-classes': { classes: {} },
  'tiktok-funnel': { data: {}, byAd: {} },
  'crm-leads': {
    total: 20, qualified: 5, won: 3, revenue: 150000,
    bySource: {
      facebook: { leads: 20, qualified: 5, notQual: 1, inWork: 2, won: 3, revenue: 150000 },
      tiktok: zero, whatsapp: zero, untagged: zero,
    },
    byAccount: {},
    byAd: {
      [AD1]: { leads: 12, qualified: 3, notQual: 1, inWork: 1, won: 2, revenue: 100000, source: 'facebook' },
      [AD2]: { leads: 8, qualified: 2, notQual: 0, inWork: 1, won: 1, revenue: 50000, source: 'facebook' },
    },
    byAdDay: {
      [AD1]: { '2026-10-05': { leads: 12, qualified: 3 } },
      [AD2]: { '2026-10-05': { leads: 8, qualified: 2 } },
    },
    bySourceDay: { facebook: { '2026-10-05': { leads: 20, qualified: 5 } } },
    inWork: 2, notReachedQual: 1, stages: [], lostReasons: [],
  },
  'statuses': { campaigns: { [C1]: 'ACTIVE' }, adsets: {}, ads: {} },
  'accounts/health': { fb: [{ status: 1 }], tiktok: null },
};

function json200(body: any) {
  return { status: 200, ok: true, async json() { return body; }, async text() { return JSON.stringify(body); } };
}

async function stubFetch(url: string) {
  if (url.includes('/api/tenant/me')) return json200({ tenant: { name: 'Карго Тест', crmType: 'bitrix24', analyticsSince: '2026-10-01' } });
  if (url.includes('open.er-api.com')) return json200({ rates: { KZT: 480 }, time_last_update_utc: 'x' });
  for (const key of Object.keys(BITRIX_FIXTURES)) {
    if (url.includes('/api/tenant/' + key) || url.includes(key)) return json200(BITRIX_FIXTURES[key]);
  }
  return { status: 404, async json() { return null; }, async text() { return ''; } };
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

function runDashboard() {
  const els: Record<string, any> = {};
  const state = { errors: [] as string[] };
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
    navigator: { userAgent: 'vitest' },
    localStorage: (() => { const m = new Map<string, string>(); return {
      getItem: (k: string) => (m.has(k) ? m.get(k) : null),
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
      removeItem: (k: string) => { m.delete(k); },
    }; })(),
    MutationObserver: function () { (this as any).observe = () => {}; (this as any).disconnect = () => {}; },
    Event: function (type: string) { (this as any).type = type; },
    fetch: stubFetch,
    addEventListener() {}, removeEventListener() {},
    scrollTo() {},   // showPage при старте прокручивает страницу в начало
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

describe('Bitrix-тенант: салонных слов и подменённых чисел нет', () => {
  it('находка 1: строка-итог героя — «продаж» = t.sales (3), не t.qualified (5); «сделок» у выигранных больше нет', async () => {
    const { state, els } = runDashboard();
    await sleep(80);
    expect(state.errors, 'страница бросила исключение: ' + state.errors.join(' | ')).toEqual([]);
    const sum = els['hero-sum']._html;
    expect(sum).toContain('<b>3 продажи</b>');     // won = 3 → «продажи» (единый словарь этапов: Заявки → Квалы → Продажи)
    expect(sum).not.toContain('5 прод');            // квалы (5) продажами не называются
    expect(sum).not.toMatch(/сделк/i);              // «сделки» остались только у всех записей CRM («Сделки в CRM»)
    // шаг «Квалы» при этом показывает 5 — числа героя сходятся с шагами
    expect(els.funnel._html).toContain('>Квалы<');
    expect(els.funnel._html).not.toMatch(/Квалифицированы|Оплатили|>Сделки</);
  });

  it('UX-слой A: строка-итог CRM с окупаемостью и без, ru и kk; «Квалы» с расшифровкой; $ со знаком $', async () => {
    const { els, sandbox, ctx } = runDashboard();
    await sleep(80);
    const T = { spend_kzt: 120000, crm_leads: 20, qualified: 5, sales: 3, revenue: 150000, romi: 25, awaiting: 0 };
    sandbox.renderHero(T);
    expect(els['hero-sum']._html).toContain('<b>20 заявок</b>, <b>3 продажи</b> и <b>150 000 ₸</b> выручки'.replace('150 000', (150000).toLocaleString('ru-RU')));
    expect(els['hero-sum']._html).not.toContain('hero-ret');   // «С 1 ₸ рекламы…» — дубль ROAS рядом, фразы нет
    expect(els['romi-val']._html).toContain('125');
    expect(els['romi-val']._html).toContain('%');
    expect(els.funnel._html).toMatch(/>Квалы<[^]*?подходящая заявка · /);
    // мало данных (нет продаж) и нет расхода — ROAS заменён на «мало данных»
    for (const t of [{ ...T, sales: 0 }, { ...T, spend_kzt: 0 }]) {
      sandbox.renderHero(t);
      expect(els['romi-val']._html, JSON.stringify(t)).toContain('мало данных');
      expect(els['hero-sum']._html, JSON.stringify(t)).not.toContain('hero-ret');
    }
    // kk: слова CRM — өтінім, сатылым, түсім; та же фраза
    vm.runInContext('setLang("kk");', ctx);
    sandbox.renderHero(T);
    expect(els['hero-sum']._html).toContain('<b>20 өтінім</b>, <b>3 сатылым</b>');
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['romi-val']._html).toContain('125');
    expect(els.funnel._html).toMatch(/>Квалдар<[^]*?қолайлы өтінім/);
    sandbox.renderHero({ ...T, sales: 0 });
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['romi-val']._html).toContain('дерек аз');
  });

  it('чип источника героя называет CRM по crmType: «по данным Bitrix24», не пусто', async () => {
    const { state, els } = runDashboard();
    await sleep(80);
    expect(state.errors).toEqual([]);
    expect(els['src-label'].textContent).toBe('по данным Bitrix24');
  });

  it('находка 2: ROAS героя без продаж — «Мало данных», не «0%»', async () => {
    const { els, sandbox } = runDashboard();
    await sleep(50);
    sandbox.renderHero({ spend_kzt: 50000, crm_leads: 12, qualified: 5, sales: 0, revenue: 0, romi: -100, awaiting: 0 });
    expect(els['romi-val']._html).toContain('мало данных');
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['romi-val']._html).not.toContain('0,00');
    expect(els['romi-l1'].hidden).toBe(true);
    // сделки есть → ROAS и строка «выручка при расходе» согласованы (находка 3)
    sandbox.renderHero({ spend_kzt: 120000, crm_leads: 20, qualified: 5, sales: 3, revenue: 150000, romi: 25, awaiting: 0 });
    expect(els['romi-val']._html).toContain('125');
    // подпись не повторяет число ROAS, а даёт выручку и расход, из которых оно получено
    expect(els['romi-l1'].textContent).toBe(['Выручка', (150000).toLocaleString('ru-RU'), '₸ при расходе', (120000).toLocaleString('ru-RU'), '₸'].join(' '));
    expect(els['romi-l1'].textContent).not.toContain('125');
    expect(els['hero-sum']._html).not.toContain('hero-ret');
    expect(els['hero-sum']._html).not.toMatch(/окуп/i);
  });

  it('находка 4 (прогноз): «Квалы», без «Записей»; «Дозреют квалы»', async () => {
    const { els } = runDashboard();
    await sleep(200);   // очередь отложенных: неделя → прогноз
    expect(els.fcSec.hidden).toBe(false);
    const fc = els.fcRows._html;
    expect(fc).toContain('Квалы');
    expect(fc).not.toContain('Записи');
    expect(fc).not.toContain('Визит');
    expect(fc).toContain('Дозреют квалы');
    expect(fc).toContain('30 квалов');
  });

  it('находка 4 (пиксель): события «Квал» и «Продажа» русским словом, имя Meta мелко рядом, в обоих состояниях', async () => {
    const { els, sandbox } = runDashboard();
    const setFake = (status: any) => { sandbox.google = { script: { run: (() => {
      let ok: any = null;
      const api: any = {
        withSuccessHandler(f: any) { ok = f; return api; },
        withFailureHandler() { return api; },
        getCapiStatus() { ok(status); return api; },   // синхронно — детерминированно
      };
      return api;
    })() } }; };
    setFake({ connected: true, pixel: '12345678904821', sent: { total: 7, byEvent: { Lead: 5, Purchase: 2 } }, lastSentAt: '2026-10-22T09:12:00Z' });
    await sleep(50);
    sandbox.loadPx();
    expect(els.pxBody._html).toContain('Квал <span class="px-en">Lead</span>');
    expect(els.pxBody._html).toContain('Продажа <span class="px-en">Purchase</span>');
    // строка-пояснение: почему события не равны цифрам воронки (по словарю CRM: «сделка», «этап»)
    expect(els.pxNote.textContent).toBe('Считаем по дню отправки. Каждая сделка на каждом этапе даёт одно событие. Уходят только сделки из рекламных переписок.');
    expect(els.pxNote.hidden).toBe(false);
    expect(els.pxBody._html).not.toContain('Запись');
    expect(els.pxBody._html).not.toContain('Визит');
    // не подключён: менеджер подключает пиксель — таблицы и чисел нет (правка владельца 23.10)
    setFake({ connected: false, pixel: null, sent: null, lastSentAt: null });
    sandbox.loadPx();
    expect(els.pxBody._html).toBe('<p class="px-manager">Пиксель подключает ваш менеджер</p>');
    expect(els.pxNote.hidden).toBe(true);     // не подключён: объяснять нечего
    expect(els.pxBody._html).not.toContain('Запись');
    expect(els.pxBody._html).not.toContain('Визит');
  });

  it('пиксель Radar: StageUpdate_* по этапам Bitrix — названием этапа, слова CRM, ru и kk', async () => {
    const { els, sandbox, ctx } = runDashboard();
    const setFake = (status: any) => { sandbox.google = { script: { run: (() => {
      let ok: any = null;
      const api: any = {
        withSuccessHandler(f: any) { ok = f; return api; },
        withFailureHandler() { return api; },
        getCapiStatus() { ok(status); return api; },
      };
      return api;
    })() } }; };
    await sleep(50);
    setFake({ connected: true, pixel: '12345678904821', sent: { total: 11, byEvent: { Lead: 4, Purchase: 1, StageUpdate_novaya_2023_kachestvennye_lidy: 5, StageUpdate_novaya_2023_oplata_poluchena: 1 } }, lastSentAt: null });
    sandbox.loadPx();
    let h = els.pxBody._html;
    for (const t of ['Квал <span class="px-en">Lead</span>', 'Продажа <span class="px-en">Purchase</span>', 'Когда заявка признана квалом', 'Когда сделка закрыта успешно', '>Novaya 2023 kachestvennye lidy<', '>Novaya 2023 oplata poluchena<', 'title="StageUpdate_novaya_2023_oplata_poluchena"']) expect(h, t).toContain(t);
    expect(h).not.toContain('Запись');
    expect(h).not.toContain('Визит');
    expect(h).not.toContain('Когда клиент записался');
    vm.runInContext('setLang("kk");', ctx);
    sandbox.loadPx();
    h = els.pxBody._html;
    for (const t of ['Квал <span class="px-en">Lead</span>', 'Сатылым <span class="px-en">Purchase</span>', 'Өтінім квал болғанда', 'Мәміле сәтті жабылғанда', 'Барлығы']) expect(h, t).toContain(t);
  });

  it('«Сверка» у CRM есть: пункты меню видны, страница открывается (сверка с CRM, не Altegio)', async () => {
    const { els, ctx } = runDashboard();
    await sleep(50);
    vm.runInContext('TENANT_READY = true; syncReconNav(); showPage("recon");', ctx);
    expect(els['side-recon'].hidden).toBe(false);
    expect(els['more-recon'].hidden).toBe(false);
    expect(vm.runInContext('document.body.getAttribute("data-pg")', ctx)).toBe('recon');
    expect(els.altSec.hidden).toBe(true);   // сверка записей Altegio у CRM не рисуется
  });

  it('находка 4 (поповер): подсказка «Точность низкая» — про квалы', async () => {
    const { els } = runDashboard();
    await sleep(50);
    els['info-acc'].onclick();
    expect(els.fcPop.textContent).toContain('больше квалов');
    expect(els.fcPop.textContent).not.toContain('записей');
  });
});

// Тест «ни одного мусорного значения» для Bitrix-стенда, ru и kk (критерий приёмки ТЗ §9.13).
async function noGarbage(lang: 'ru' | 'kk') {
  const { els, ctx } = runDashboard();
  await sleep(200);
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
describe('нет undefined / NaN / Infinity ни в одном блоке (bitrix)', () => {
  it('crm, ru', async () => { await noGarbage('ru'); });
  it('crm, kk', async () => { await noGarbage('kk'); });
});
