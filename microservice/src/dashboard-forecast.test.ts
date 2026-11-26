// Прогноз до конца месяца (ТЗ 23.10: дни недели + проверка прошлым месяцем):
// fcForecastWk — профиль по дню недели (суббота загружена сильнее), fcBacktest — «прогноз
// на 15-е прошлого месяца», fcBtRange/fcBtLater — границы проверки, fcHowRender — строки
// «Как посчитан прогноз» (wk/flat/проверка/«появится») на салоне и CRM, ru и kk.
// Каркас (vm-песочница, fetch-фейк, минимальный DOM) — из dashboard-charts.test.ts.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(resolve(here, '../public/dashboard.html'), 'utf8');

const AD1 = '120210000000000001';
const AD2 = '120210000000000002';

function fixtures(salon: boolean): Record<string, any> {
  const byAd: Record<string, any> = salon
    ? {
        [AD1]: { leads: 12, qualified: 3, notQual: 0, inWork: 0, won: 2, revenue: 90000, source: 'whatsapp', awaiting: 1, noShow: 0, cancelled: 0, visits: 3 },
        [AD2]: { leads: 4, qualified: 1, notQual: 0, inWork: 0, won: 0, revenue: 0, source: 'whatsapp', awaiting: 0, noShow: 0, cancelled: 0, visits: 0 },
      }
    : {
        [AD1]: { leads: 12, qualified: 3, notQual: 0, inWork: 0, won: 2, revenue: 100000, source: 'facebook' },
        [AD2]: { leads: 8, qualified: 2, notQual: 0, inWork: 0, won: 1, revenue: 50000, source: 'facebook' },
      };
  const zero = { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 };
  const fx: Record<string, any> = {
    'fb/insights': { data: [] },
    'funnel': { data: [] },
    'quiz-funnel': { data: {} },
    'tiktok/insights': { data: [] },
    'campaign-classes': { classes: {} },
    'tiktok-funnel': { data: {}, byAd: {} },
    'crm-leads': {
      ...(salon ? { vocab: 'salon' } : {}),
      ...(salon
        ? { total: 23, qualified: 4, won: 2, revenue: 90000, bySource: { facebook: zero, whatsapp: { leads: 23, qualified: 4, notQual: 0, inWork: 0, won: 2, revenue: 90000 }, tiktok: zero, untagged: zero } }
        : { total: 20, qualified: 5, won: 3, revenue: 150000, bySource: { facebook: { leads: 20, qualified: 5, notQual: 1, inWork: 2, won: 3, revenue: 150000 }, whatsapp: zero, tiktok: zero, untagged: zero } }),
      byAd,
      byAdDay: {},
      notReachedQual: 0, inWork: 0, stages: [], lostReasons: [],
    },
    'statuses': { campaigns: {}, adsets: {}, ads: {} },
    'accounts/health': { fb: [{ status: 1 }], tiktok: null },
  };
  return fx;
}

function json200(body: any) {
  return { status: 200, ok: true, async json() { return body; }, async text() { return JSON.stringify(body); } };
}

function stubFetch(fx: Record<string, any>, crmType: string) {
  return async (url: string) => {
    if (url.includes('/api/tenant/me')) return json200({ tenant: { name: 'Т', crmType, analyticsSince: '2026-10-01' } });
    if (url.includes('open.er-api.com')) return json200({ rates: { KZT: 480 }, time_last_update_utc: 'x' });
    for (const key of Object.keys(fx)) {
      if (url.includes('/api/tenant/' + key) || url.includes(key)) return json200(fx[key]);
    }
    return { status: 404, async json() { return null; }, async text() { return ''; } };
  };
}

function makeEl(id: string): any {
  const handlers: Record<string, any[]> = {};
  const el: any = {
    id, style: {}, dataset: {}, options: [], selectedIndex: -1,
    value: '', textContent: '', title: '', hidden: false, disabled: false, checked: false,
    offsetWidth: 0, offsetHeight: 0, scrollWidth: 0, clientWidth: 0, scrollTop: 0, scrollLeft: 0,
    offsetParent: null, _html: '', _on: handlers,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {}, hasAttribute() { return false; },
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

function runDashboard(opts: { salon: boolean; lang?: 'ru' | 'kk' }): { state: any; els: any; sandbox: any; ctx: any } {
  const fx = fixtures(opts.salon);
  const crmType = opts.salon ? 'altegio' : 'bitrix24';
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
  const store = new Map<string, string>();
  if (opts.lang) store.set('lang', opts.lang);
  const sandbox: any = {
    console, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, RegExp, Error,
    encodeURIComponent, decodeURIComponent, isFinite, isNaN, parseInt, parseFloat,
    Set, Map, Symbol,
    setTimeout, clearTimeout, setInterval, clearInterval,
    URL, URLSearchParams,
    document: documentStub,
    location: { pathname: '/d/test', reload() {} },
    history: { replaceState() {} },
    scrollTo() {},
    navigator: { userAgent: 'vitest' },
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    },
    MutationObserver: function () { (this as any).observe = () => {}; (this as any).disconnect = () => {}; },
    Event: function (type: string) { (this as any).type = type; },
    fetch: stubFetch(fx, crmType),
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
  return { state, els, sandbox, ctx };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fcSandbox(opts: { salon: boolean; lang?: 'ru' | 'kk'; since?: string }) {
  const { sandbox } = runDashboard({ salon: opts.salon, lang: opts.lang });
  await sleep(50);   // словарь (салон/CRM) выбирается по ответу crm-leads
  return sandbox;
}

// Синтетика: по субботам 3 записи, в остальные дни 1; days дней по вчерашний 22.10.2026
function dailySat(days: number): { d: string; v: number }[] {
  const arr: { d: string; v: number }[] = [];
  for (let i = days; i >= 1; i--) {
    const d = new Date(Date.UTC(2026, 9, 22) - i * 86400000);
    arr.push({ d: d.toISOString().slice(0, 10), v: d.getUTCDay() === 6 ? 3 : 1 });
  }
  return arr;
}
const remOct = (sandbox: any) => sandbox.cmpFcRange(Date.UTC(2026, 9, 23, 6), '').remDates;   // 23–31.10: сб 24, 31

const norm = (s: string) => s.replace(/[  ]/g, ' ');
const lines = (html: string) => [...html.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((m) => norm(m[1]));

describe('fcForecastWk: профиль по дням недели', () => {
  it('субботы (3) против будней (1): профиль ловит выходные, прогноз выше плоского, когда субботы в остатке', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    const daily = dailySat(28);
    const rem = remOct(sandbox);                       // 23–31.10, субботы: 24 и 31
    const fc = sandbox.fcForecastWk(31, 573500, daily, rem);
    const flat = sandbox.fcForecast(31, 573500, daily.map((x: any) => x.v), rem.length);
    expect(fc.wk).toBe(true);
    expect(fc.histDays).toBe(28);
    expect(fc.profile[5]).toBe(3);                     // 0 = понедельник, 5 = суббота
    expect(fc.best.wd).toBe(5);
    expect(fc.best.v).toBe(3);
    expect(fc.worst.v).toBe(1);
    // суббот в остатке больше, чем в среднем по неделе, → недельный прогноз строже плоского
    expect(fc.booked).toBeGreaterThan(flat.booked);
    // 31 + Σ профиля по остатку: 23–31 = пн23,вт24(сб!),… считаем прямо по профилю
    let add = 0;
    rem.forEach((d: string) => { add = add + fc.profile[(new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7]; });
    expect(fc.booked).toBe(31 + add);
  });

  it('данных меньше 14 дней: wk=false и результат совпадает с плоским fcForecast; lo/hi сходятся', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    const daily = dailySat(7);
    const rem = remOct(sandbox);
    const fc = sandbox.fcForecastWk(31, 573500, daily, rem);
    const flat = sandbox.fcForecast(31, 573500, daily.map((x: any) => x.v), rem.length);
    expect(fc.wk).toBe(false);
    expect(fc.booked).toBe(flat.booked);
    expect(fc.lo).toBe(flat.lo);
    expect(fc.hi).toBe(flat.hi);
    expect(fc.accLow).toBe(flat.accLow);
  });

  it('инварианты: lo ≥ факт, lo ≤ booked ≤ hi, выручка внутри диапазона, без NaN/Infinity', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    for (const days of [0, 5, 13, 14, 28, 40]) {
      const fc = sandbox.fcForecastWk(31, 573500, dailySat(days), remOct(sandbox));
      expect(fc.lo).toBeGreaterThanOrEqual(31);
      expect(fc.lo).toBeLessThanOrEqual(fc.booked);
      expect(fc.booked).toBeLessThanOrEqual(fc.hi);
      if (fc.rev !== null) {
        expect(fc.revLo).toBeLessThanOrEqual(fc.rev);
        expect(fc.rev).toBeLessThanOrEqual(fc.revHi);
      }
      expect(JSON.stringify(fc)).not.toMatch(/NaN|Infinity/);
    }
  });

  it('день недели без наблюдений берёт среднее всех дней (28 дней с одной субботой)', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    const daily = dailySat(28).filter((x) => new Date(x.d + 'T00:00:00Z').getUTCDay() !== 2);   // без вторников
    const fc = sandbox.fcForecastWk(31, 573500, daily, remOct(sandbox));
    expect(fc.wk).toBe(true);
    expect(fc.profile[1]).toBeCloseTo(daily.reduce((s, x) => s + x.v, 0) / daily.length, 6);
  });
});

describe('fcBacktest: проверка прошлым месяцем', () => {
  // Ровный сентябрь 2026: каждый день по 1 записи; 28 дней истории (18.08–14.09) есть
  function flatSept(): { d: string; v: number }[] {
    const arr: { d: string; v: number }[] = [];
    for (let i = 44; i >= 0; i--) {
      const d = new Date(Date.UTC(2026, 8, 30) - i * 86400000);
      arr.push({ d: d.toISOString().slice(0, 10), v: 1 });
    }
    return arr;
  }

  it('ровный месяц: факт 14, прогноз 30 (по 1 в день на 16 оставшихся), факт месяца 30, ошибка 0%', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    const bt = sandbox.fcBacktest(flatSept(), '2026-09');
    expect(bt).not.toBeNull();
    expect(bt.forecast).toBe(30);
    expect(bt.actual).toBe(30);
    expect(bt.errPct).toBe(0);
  });

  it('выходной сентябрь (субботы по 3): прогноз выше ровного, факт месяца сходится', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    const daily = flatSept().map((x) => ({ d: x.d, v: new Date(x.d + 'T00:00:00Z').getUTCDay() === 6 ? 3 : 1 }));
    const bt = sandbox.fcBacktest(daily, '2026-09');
    const satsInSept = daily.filter((x) => x.d >= '2026-09-01' && new Date(x.d + 'T00:00:00Z').getUTCDay() === 6).length;
    expect(bt!.actual).toBe(30 + 2 * satsInSept);
    expect(bt!.forecast).toBeGreaterThan(30);   // субботы в остатке 15–30 тянут прогноз вверх
  });

  it('нет данных с 1-го прошлого месяца (ANALYTICS_SINCE позже) → null', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    const daily = flatSept().filter((x) => x.d >= '2026-09-10');   // сентябрь начинается с 10-го
    expect(sandbox.fcBacktest(daily, '2026-09')).toBeNull();
  });

  it('fcBtRange: 18.08–30.09 для 23.10.2026; аналитика позже 1-го прошлого → null; fcBtLater — 1 ноября', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    const bt = sandbox.fcBtRange(Date.UTC(2026, 9, 23, 6), null);
    expect(bt).toEqual({ ym: '2026-09', from: '2026-08-18', to: '2026-09-30' });
    // аналитика с 01.10 или 15.09 — позже 1-го прошлого месяца (01.09): проверки не будет
    expect(sandbox.fcBtRange(Date.UTC(2026, 9, 23, 6), '2026-10-01')).toBeNull();
    expect(sandbox.fcBtRange(Date.UTC(2026, 9, 23, 6), '2026-09-15')).toBeNull();
    const later = sandbox.fcBtLater('2026-10-23', '2026-10-01');
    expect(later.getUTCFullYear()).toBe(2026);
    expect(later.getUTCMonth()).toBe(10);              // ноябрь
    expect(later.getUTCDate()).toBe(1);
    const later2 = sandbox.fcBtLater('2026-10-23', '2026-10-15');   // аналитика с середины месяца
    expect(later2.getUTCMonth()).toBe(11);             // декабрь
    expect(later2.getUTCDate()).toBe(1);
  });
});

describe('fcHowRender: строки «Как посчитан прогноз» с профилем и проверкой', () => {
  const NOW = Date.UTC(2026, 9, 23, 6);

  it('wk-профиль: окно и «больше всего по субботам», проверка на сентябре; салон и CRM, ru и kk, без NaN', async () => {
    const CASES = [
      ['ru', true, ['Факт с 1 по 22 октября: 31 запись', 'Учитываем дни недели за последние 28 дней', 'Больше всего по субботам (3 в день), меньше всего по понедельникам (1)', 'Осталось 9 дней: ещё ≈ 13', 'Проверка на сентябре: прогноз на 15-е был ≈ 30, вышло 30']],
      ['ru', false, ['Факт с 1 по 22 октября: 31 квал', 'Учитываем дни недели за последние 28 дней', 'Больше всего по субботам (3 в день), меньше всего по понедельникам (1)', 'Осталось 9 дней: ещё ≈ 13', 'Проверка на сентябре: прогноз на 15-е был ≈ 30, вышло 30']],
      ['kk', true, ['Нақты дерек, 1–22 қазан: 31 жазылу', 'Апта күндерін ескереміз, соңғы 28 күн', 'Ең көп сенбілерде (3 күніне), ең аз дүйсенбілерде (1)', 'Қалды 9 күн: тағы ≈ 13', 'Тексеру, қыркүйекте: 15-ке болжам ≈ 30, шықты 30']],
      ['kk', false, ['Нақты дерек, 1–22 қазан: 31 квал', 'Апта күндерін ескереміз, соңғы 28 күн', 'Ең көп сенбілерде (3 күніне), ең аз дүйсенбілерде (1)', 'Қалды 9 күн: тағы ≈ 13', 'Тексеру, қыркүйекте: 15-ке болжам ≈ 30, шықты 30']],
    ] as const;
    for (const [lang, salon, expected] of CASES) {
      const sandbox = await fcSandbox({ salon, lang });
      const r = sandbox.cmpFcRange(NOW, '');
      const fc = sandbox.fcForecastWk(31, 573500, dailySat(28), r.remDates);
      const bt = sandbox.fcBacktest(flatSeptDaily(), '2026-09');
      sandbox.fcHowRender(fc, { qualified: 31, revenue: 573500 }, r, bt);
      const got = lines(sandbox.document.getElementById('fcHow')._html);
      // порядок: факт, окно, профиль, остаток, [выручка], проверка, формула
      expect(got.slice(0, 4)).toEqual(expected.slice(0, 4));
      expect(got[5]).toBe(expected[4]);
      expect(norm(sandbox.document.getElementById('fcHow')._html)).not.toMatch(/NaN|undefined|Infinity/);
      // новые строки-пункты до 80 знаков (последняя строка про формулу — до задачи)
      got.slice(0, 5).forEach((x) => expect(x.length).toBeLessThanOrEqual(80));
    }
  });

  it('нет проверки (bt null): строка «Проверка точности появится 1 ноября»', async () => {
    const sandbox = await fcSandbox({ salon: true, lang: 'ru' });
    const r = sandbox.cmpFcRange(NOW, '');
    const fc = sandbox.fcForecastWk(31, 573500, dailySat(28), r.remDates);
    sandbox.fcHowRender(fc, { qualified: 31, revenue: 573500 }, r, null);
    expect(lines(sandbox.document.getElementById('fcHow')._html)).toContain('Проверка точности появится 1 ноября');
  });

  function flatSeptDaily(): { d: string; v: number }[] {
    const arr: { d: string; v: number }[] = [];
    for (let i = 44; i >= 0; i--) {
      const d = new Date(Date.UTC(2026, 8, 30) - i * 86400000);
      arr.push({ d: d.toISOString().slice(0, 10), v: 1 });
    }
    return arr;
  }
});

describe('темп-окно 28 дней и резка по ANALYTICS_SINCE', () => {
  it('cmpFcRange: темп вчера−27…вчера, remDates с сегодня до конца месяца', () => {
    const sandbox = runDashboard({ salon: true }).sandbox;
    const r = sandbox.cmpFcRange(Date.UTC(2026, 9, 23, 6), '');
    expect(r.pace).toEqual({ from: '2026-09-25', to: '2026-10-22' });
    expect(r.remDates[0]).toBe('2026-10-23');
    expect(r.remDates[r.remDates.length - 1]).toBe('2026-10-31');
    expect(r.remDates.length).toBe(r.remaining);
    expect(r.remaining).toBe(9);
  });

  it('fcDaily/fcPaceDays: дни до начала аналитики отрезаны', () => {
    const { sandbox, ctx } = runDashboard({ salon: true });
    vm.runInContext('ANALYTICS_SINCE = "2026-10-10";', ctx);
    const daily = sandbox.fcDaily({ rows: [] }, '2026-09-25', '2026-10-22');
    expect(daily.length).toBe(13);
    expect(daily[0].d).toBe('2026-10-10');
    expect(sandbox.fcPaceDays({ rows: [] }, '2026-10-10', '2026-10-16')).toHaveLength(7);
  });
});
