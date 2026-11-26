// Графики «Обзора» (воронка героя, спарклайны недели, вид «Цена заявки», пули прогноза):
// каждый рисуется на фикстурах salon и crm, ru и kk; в SVG-атрибутах и текстах нет
// NaN/undefined/Infinity; ширины полос воронки пропорциональны шагам; день без заявок —
// разрыв линии цены заявки, а не ноль; у пули прогноза факт ≤ прогноз, A ≤ M ≤ B.
// Каркас (vm-песочница, fetch-фейк, минимальный DOM) — из dashboard-crm-render.test.ts.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(resolve(here, '../public/dashboard.html'), 'utf8');

const AD1 = '120210000000000001';
const AD2 = '120210000000000002';
const C1 = '120210000000000101';
const zero = { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 };

// salon: заявки 23 (12+4 атрибуцированных + 7 без источника), квал 4, продажи 2, выручка 90 000 ₸.
// crm: заявки 20 (12+8), квалы 5 (3+2), сделки 3, выручка 150 000 ₸ — Σ byAdDay === byAd.
// 07.10 — расход без заявок (byAdDay leads 0): день с деньгами, но без цены заявки.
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
  const byAdDay: Record<string, any> = salon
    ? {
        [AD1]: { '2026-10-05': { leads: 8, qualified: 2 }, '2026-10-06': { leads: 4, qualified: 1 }, '2026-10-07': { leads: 0, qualified: 0 } },
        [AD2]: { '2026-10-05': { leads: 4, qualified: 1 } },
      }
    : {
        [AD1]: { '2026-10-05': { leads: 8, qualified: 2 }, '2026-10-06': { leads: 4, qualified: 1 }, '2026-10-07': { leads: 0, qualified: 0 } },
        [AD2]: { '2026-10-05': { leads: 8, qualified: 2 } },
      };
  const fx: Record<string, any> = {
    'fb/insights': { data: [
      { ad_id: AD1, ad_name: 'Видео', campaign_id: C1, campaign_name: 'Маникюр', adset_id: 's1', adset_name: 'Алматы', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-05', spend: 75, spend_kzt: 36000, impressions: 7200, clicks: 180, actions: [] },
      { ad_id: AD1, ad_name: 'Видео', campaign_id: C1, campaign_name: 'Маникюр', adset_id: 's1', adset_name: 'Алматы', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-06', spend: 50, spend_kzt: 24000, impressions: 4800, clicks: 120, actions: [] },
      { ad_id: AD1, ad_name: 'Видео', campaign_id: C1, campaign_name: 'Маникюр', adset_id: 's1', adset_name: 'Алматы', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-07', spend: 20.83, spend_kzt: 10000, impressions: 2000, clicks: 50, actions: [] },
      { ad_id: AD2, ad_name: 'Карусель', campaign_id: C1, campaign_name: 'Маникюр', adset_id: 's1', adset_name: 'Алматы', account_id: 'act_1', account_name: 'Каб A', date_start: '2026-10-05', spend: 41.7, spend_kzt: 20000, impressions: 5000, clicks: 80, actions: [] },
    ] },
    'funnel': { data: [] },
    'quiz-funnel': { data: {} },
    'tiktok/insights': { data: [] },
    'campaign-classes': { classes: {} },
    'tiktok-funnel': { data: {}, byAd: {} },
    'crm-leads': {
      ...(salon ? { vocab: 'salon' } : {}),
      ...(salon ? { total: 23, qualified: 4, won: 2, revenue: 90000 } : { total: 20, qualified: 5, won: 3, revenue: 150000 }),
      bySource: salon
        ? { facebook: zero, whatsapp: { leads: 23, qualified: 4, notQual: 0, inWork: 0, won: 2, revenue: 90000 }, tiktok: zero, untagged: zero }
        : { facebook: { leads: 20, qualified: 5, notQual: 1, inWork: 2, won: 3, revenue: 150000 }, whatsapp: zero, tiktok: zero, untagged: zero },
      byAd,
      byAdDay,
      notReachedQual: 0, inWork: 0, stages: [], lostReasons: [],
    },
    'statuses': { campaigns: { [C1]: 'ACTIVE' }, adsets: {}, ads: {} },
    'accounts/health': { fb: [{ status: 1 }], tiktok: null },
  };
  if (salon) {
    fx['crm-leads'].recordsSummary = { total: 14, adNew: 4, adRepeat: 2, organic: 6, unmatched: 2 };
  }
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

function runDashboard(opts: { salon: boolean; lang?: 'ru' | 'kk' }) {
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
    scrollTo() {},   // showPage (страницы) прокручивает вверх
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
  return { state, els, sandbox };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Один прогон = все графики на экране; скан на NaN/undefined/Infinity — общий для всех кейсов
const CHART_NODES = ['wkGrid', 'wkTable', 'plotA', 'plotB', 'plotC', 'fcRows', 'chartTable', 'funnel'];

async function chartsRun(opts: { salon: boolean; lang?: 'ru' | 'kk' }) {
  const { state, els, sandbox } = runDashboard(opts);
  await sleep(50);
  expect(state.errors, 'страница бросила исключение: ' + state.errors.join(' | ')).toEqual([]);
  // период фиксированный, чтобы buckets не зависели от «сегодня»: 01.10–23.10 покрывает фикстуру
  els.from.value = '2026-10-01';
  els.to.value = '2026-10-23';
  sandbox.renderChart();
  return { els, sandbox };
}

describe('графики «Обзора» рисуются на salon и crm, ru и kk', () => {
  for (const salon of [true, false]) {
    for (const lang of ['ru', 'kk'] as const) {
      it(`${salon ? 'salon (Altegio)' : 'crm (Bitrix24)'} / ${lang}: воронка, спарклайны, три вида графика, пули — без NaN/undefined/Infinity`, async () => {
        const { els } = await chartsRun({ salon, lang });
        expect(els.funnel._html).toContain('class="pill"');     // доли — пилюли перехода между шагами (диаграммы полос в герое больше нет)
        expect(els.wkGrid._html).toContain('gr-spark-line');    // спарклайны недели
        expect(els.plotA._html).toContain('ch-bar');            // столбики заявок
        expect(els.plotB._html).toContain('ch-bar');            // столбики расхода
        expect(els.plotC._html).toContain('gr-ch-line');        // линия цены заявки
        expect(els.fcRows._html).toContain('gr-fc-bullet');     // пули прогноза
        for (const id of CHART_NODES) {
          expect(els[id]._html).not.toMatch(/NaN|undefined|Infinity/);
        }
      });
    }
  }

  it('kk: слова графиков из казахского словаря, не русские', async () => {
    const { els } = await chartsRun({ salon: true, lang: 'kk' });
    expect(els.funnel._html).toContain('Өтінімдер');
    expect(els.plotC._html).toContain('Күн бойынша өтінім құны');
    expect(els.fcRows._html).toContain('Қазір');             // «Сейчас N · прогноз ≈ M»
    expect(els.wkGrid._html).toContain('күн бойынша');       // aria спарклайн-кнопки
  });
});

describe('воронка героя: одна подача, доли пилюлями между шагами', () => {
  // UX-слой A (F5): полосы дублировали ряд шагов с теми же числами и теми же долями — убраны на всех ширинах
  it('диаграммы полос нет ни в разметке, ни в стилях, ни в коде', async () => {
    const { els } = await chartsRun({ salon: true });
    expect(els['hero-fd']).toBeUndefined();       // герой не создаёт узла диаграммы
    expect(els.funnel._html).not.toContain('gr-fd');
    expect(PAGE).not.toMatch(/gr-fd|hero-fd/);
  });

  it('salon: заявки 23 → записались 4 → пришли 2: 17% и 50%, между шагами, со стрелкой', async () => {
    const { els } = await chartsRun({ salon: true });
    const pills = [...els.funnel._html.matchAll(/<span class="pill"><svg[^>]*><use href="#i-down"\/><\/svg><span><b>([^<]+)<\/b> ([^<]+)<\/span>/g)].map((m) => m[1] + ' ' + m[2]);
    expect(pills).toEqual(['17% записались', '50% пришли']);
    const order = [...els.funnel._html.matchAll(/class="lbl">([^<]+)<|class="pill"/g)].map((m) => m[1] || 'pill');
    expect(order).toEqual(['Расход', 'Обращения', 'pill', 'Записались', 'pill', 'Пришли', 'Выручка']);   // пилюля стоит между шагами, а не под последним
  });

  it('crm: заявки 20 → квалы 5 → продажи 3: 25% и 60%', async () => {
    const { els } = await chartsRun({ salon: false });
    const pills = [...els.funnel._html.matchAll(/<span class="pill"><svg[^>]*><use href="#i-down"\/><\/svg><span><b>([^<]+)<\/b> ([^<]+)<\/span>/g)].map((m) => m[1] + ' ' + m[2]);
    expect(pills).toEqual(['25% стали квалами', '60% стали продажами']);
  });

  it('crm: «Квалы» с расшифровкой «подходящая заявка» там, где слово встречается первым', async () => {
    const { els } = await chartsRun({ salon: false });
    expect(els.funnel._html).toMatch(/>Квалы<[^]*?подходящая заявка/);
  });
});

describe('переключатель «По дням» на телефоне', () => {
  // Регресс 23.10: три кнопки в одной строке с заголовком выходили за карточку (390), а подпись
  // «Өтінім құны» (kk) резалась. Теперь две строки, кнопки делят ширину, подпись переносится.
  it('переносится на вторую строку, кнопки делят ширину поровну, подпись не режется', () => {
    expect(PAGE).toMatch(/\.dz \.chart \.card-hd\{[^}]*flex-wrap:wrap/);
    expect(PAGE).toMatch(/\.dz \.ch-segview\{[^}]*flex:1 1 100%/);
    expect(PAGE).toMatch(/\.dz \.ch-segview button\{[^}]*flex:1 1 0[^}]*white-space:normal/);
  });
});

describe('вид «Цена заявки»: день без заявок — разрыв линии, не ноль', () => {
  it('в plotting 01.10–23.10 заявки только 05.10 и 06.10: две точки, один сегмент', async () => {
    const { els } = await chartsRun({ salon: true });
    const d = /gr-ch-line" d="([^"]+)"/.exec(els.plotC._html)?.[1] || '';
    const cmds = d.match(/[ML]/g) || [];
    expect(cmds.length).toBe(2);          // M (старт) + L (вторая точка); остальные дни — разрыв
    // 07.10: расход есть, заявок нет → точки в линии нет, а в подсказке и таблице — причина
    expect(els.plotC._html).toContain('ch-hit');
    expect(els.chartTable._html).toContain('—');
    expect(els.chartTable._html).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('подсказка дня без заявок называет причину, а не цену «0 ₸»', async () => {
    const { els, sandbox } = await chartsRun({ salon: true });
    const buckets = 23; // дней в периоде 01.10–23.10 включительно
    expect((els.plotC._html.match(/ch-hit/g) || []).length).toBe(buckets);
    const tip = sandbox.chartTipHtml(6); // индекс 06.10 при старте 01.10
    expect(tip).toContain('нет обращений');   // салон: первая ступень — «обращения»
    expect(tip).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('вид C в разметке: панель и своя область с подсказкой существуют', async () => {
    const { els } = await chartsRun({ salon: true });
    expect(els.plotC.id).toBe('plotC');
    expect(els.plotC._html).toContain('id="chartArea-C"');
    expect(els.plotC._html).toContain('id="chartTip-C"');
  });
});

describe('спарклайны «Итогов недели»', () => {
  it('три ячейки с цифрами по дням (расход, заявки, квалы), у выручки спарклайна нет', async () => {
    const { els } = await chartsRun({ salon: true });
    expect((els.wkGrid._html.match(/gr-spark-line/g) || []).length).toBe(3);
    expect((els.wkGrid._html.match(/gr-wk-hit/g) || []).length).toBe(3);
    expect((els.wkGrid._html.match(/gr-spark-dot/g) || []).length).toBe(3); // последняя точка выделена
    // скринридеру — та же неделя таблицей
    expect(els.wkTable._html).toContain('<caption>');
    expect((els.wkTable._html.match(/<th scope="row">/g) || []).length).toBe(3);
    expect(els.wkTable._html).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('у спарклайна 7 точек — по числу дней недели', async () => {
    const { els } = await chartsRun({ salon: true });
    const d = /class="gr-spark-line" d="([^"]+)"/.exec(els.wkGrid._html)?.[1] || '';
    expect((d.match(/M|L/g) || []).length).toBe(7);
  });
});

describe('полоса-пуля прогноза: факт ≤ прогноз, диапазон A ≤ M ≤ B', () => {
  it('fcForecast: lo ≤ факт ≤ booked ≤ hi, выручка внутри своего диапазона', () => {
    const { sandbox } = runDashboard({ salon: true });
    const fc = sandbox.fcForecast(40, 900000, [1, 2, 0, 1, 1, 0, 2], 8);
    expect(fc.lo).toBeGreaterThanOrEqual(40);
    expect(fc.booked).toBeGreaterThanOrEqual(40);
    expect(fc.lo).toBeLessThanOrEqual(fc.booked);
    expect(fc.booked).toBeLessThanOrEqual(fc.hi);
    expect(fc.rev).toBe(Math.round(fc.booked * 900000 / 40));
    expect(fc.revLo).toBeLessThanOrEqual(fc.rev!);
    expect(fc.rev!).toBeLessThanOrEqual(fc.revHi);
  });

  it('нарисованная пуля: факт меньше добора прогноза по ширине, диапазон внутри шкалы', async () => {
    const { els } = await chartsRun({ salon: true });
    const h = els.fcRows._html;
    const fact = Number(/gr-fc-fact" style="width:([\d.]+)%/.exec(h)?.[1]);
    const more = Number(/gr-fc-more" style="left:[\d.]+%;width:([\d.]+)%/.exec(h)?.[1]);
    const rngL = Number(/gr-fc-rng" style="left:([\d.]+)%/.exec(h)?.[1]);
    const rngW = Number(/gr-fc-rng" style="left:[\d.]+%;width:([\d.]+)%/.exec(h)?.[1]);
    expect(more).toBeGreaterThanOrEqual(0);
    expect(rngL + rngW).toBeLessThanOrEqual(100.01);
    expect(fact).toBeLessThanOrEqual(100.01);
    // подпись «Сейчас N · прогноз ≈ M» на месте
    expect(h).toContain('Сейчас');
    expect(h).toContain('≈');
  });
});

// ── «Как посчитан прогноз» (замечание владельца 23.10: «кто занимается прогнозом, агент или алгоритм?
//    Надо писать, на основе чего решения по прогнозам»). Числа блока — те же, что у прогноза выше. ──
describe('«Как посчитан прогноз»: строки с числами этого прогноза, салон и CRM, ru и kk', () => {
  const NOW = Date.UTC(2026, 9, 23, 6);               // 23.10.2026 11:00 по Алматы
  const PACE = [1, 2, 1, 2, 1, 2, 1];                  // темп 10/7 = 1,43 в день
  const norm = (s: string) => s.replace(/[  ]/g, ' ');
  const lines = (html: string) => [...html.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((m) => norm(m[1]));

  /** Прогноз с фактом 31 запись на 573 500 ₸ (чек 18 500) на 23.10 — те же числа, что в примере владельца. */
  async function render(salon: boolean, lang: 'ru' | 'kk', fact = 31, revenue = 573500, pace = PACE, now = NOW) {
    const { els, sandbox } = runDashboard({ salon, lang });
    await sleep(50);   // словарь (салон/CRM) выбирается по ответу crm-leads
    const r = sandbox.cmpFcRange(now, '');
    const fc = sandbox.fcForecast(fact, revenue, pace, r.remaining);
    sandbox.fcHowRender(fc, { qualified: fact, revenue }, r);
    return { els, fc, r, sandbox };
  }

  const CASES = [
    ['салон, ru', true, 'ru', ['Факт с 1 по 22 октября: 31 запись', 'Данных меньше двух недель: считаем по среднему за 7 дней, 1,4 в день', 'Осталось 9 дней: ещё ≈ 13', 'Выручка: прогноз × средний чек 18 500 ₸', 'Проверка точности появится 1 ноября', 'Считает формула по вашим данным. Ни человек, ни нейросеть цифру не ставят.'], 'Как посчитан прогноз'],
    ['CRM, ru', false, 'ru', ['Факт с 1 по 22 октября: 31 квал', 'Данных меньше двух недель: считаем по среднему за 7 дней, 1,4 в день', 'Осталось 9 дней: ещё ≈ 13', 'Выручка: прогноз × выручка на один квал 18 500 ₸', 'Проверка точности появится 1 ноября', 'Считает формула по вашим данным. Ни человек, ни нейросеть цифру не ставят.'], 'Как посчитан прогноз'],
    ['салон, kk', true, 'kk', ['Нақты дерек, 1–22 қазан: 31 жазылу', 'Дерек екі аптадан аз: соңғы 7 күн орташасы бойынша, күніне 1,4', 'Қалды 9 күн: тағы ≈ 13', 'Түсім: болжам × орташа чек 18 500 ₸', 'Дәлдік тексерісі 1 қараша күні пайда болады', 'Санды формула сіздің деректеріңіз бойынша есептейді. Оны адам да, нейрожелі де қоймайды.'], 'Болжам қалай есептелген'],
    ['CRM, kk', false, 'kk', ['Нақты дерек, 1–22 қазан: 31 квал', 'Дерек екі аптадан аз: соңғы 7 күн орташасы бойынша, күніне 1,4', 'Қалды 9 күн: тағы ≈ 13', 'Түсім: болжам × бір квалға түсетін түсім 18 500 ₸', 'Дәлдік тексерісі 1 қараша күні пайда болады', 'Санды формула сіздің деректеріңіз бойынша есептейді. Оны адам да, нейрожелі де қоймайды.'], 'Болжам қалай есептелген'],
  ] as const;

  it.each(CASES)('%s: строки с числами и последняя строка про формулу', async (_n, salon, lang, expected, title) => {
    const { els } = await render(salon, lang);
    const html = els.fcHow._html;
    expect(lines(html)).toEqual(expected);
    expect(els.fcHow.hidden).toBe(false);
    expect(html).toContain(title);
    expect(norm(html)).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('числа в строках сходятся с прогнозом: факт + «ещё» = прогноз, выручка = прогноз × чек', async () => {
    const { fc } = await render(true, 'ru');
    expect(31 + (fc.booked - 31)).toBe(fc.booked);
    expect(fc.booked).toBe(44);
    expect(fc.pace).toBeCloseTo(10 / 7, 6);
    expect(fc.per).toBeCloseTo(18500, 6);
    expect(fc.rev).toBe(Math.round(fc.booked * 18500));
  });

  it('раскрытие: кнопка с aria-expanded и aria-controls, список скрыт, нажатие раскрывает и сворачивает; перерисовка не сбрасывает', async () => {
    const { els, sandbox, fc, r } = await render(true, 'ru');
    const html = () => els.fcHow._html;
    expect(html()).toContain('<button type="button" class="fc-how-b" id="fcHowB" aria-expanded="false" aria-controls="fcHowP">');
    expect(html()).toMatch(/<ul class="fc-how-p" id="fcHowP" hidden>/);
    const click = () => (els.fcHow._on.click || []).forEach((fn: any) => fn({ target: { closest: (s: string) => (s === '.fc-how-b' ? {} : null) } }));
    expect((els.fcHow._on.click || []).length, 'обработчик нажатия навешан').toBeGreaterThan(0);
    click();
    expect(els.fcHowB.getAttribute('aria-expanded')).toBe('true');
    expect(els.fcHowP.hidden).toBe(false);
    // прогноз перерисовался (пришёл второй ответ) — открытое состояние на месте
    sandbox.fcHowRender(fc, { qualified: 31, revenue: 573500 }, r);
    expect(html()).toContain('aria-expanded="true"');
    expect(html()).not.toMatch(/<ul class="fc-how-p" id="fcHowP" hidden>/);
    click();
    expect(els.fcHowB.getAttribute('aria-expanded')).toBe('false');
    expect(els.fcHowP.hidden).toBe(true);
  });

  it('нет данных: ни факта, ни темпа — блока нет; нет факта, но есть темп — без строк факта и выручки', async () => {
    const empty = await render(true, 'ru', 0, 0, [0, 0, 0, 0, 0, 0, 0]);
    expect(empty.els.fcHow.hidden).toBe(true);
    expect(empty.els.fcHow._html).toBe('');
    // 1-е число: факта «с 1-го по вчера» не существует, прогноз идёт от темпа
    const first = await render(true, 'ru', 0, 0, PACE, Date.UTC(2026, 10, 1, 6));
    const got = lines(first.els.fcHow._html);
    expect(first.els.fcHow.hidden).toBe(false);
    expect(got.some((x) => x.startsWith('Факт'))).toBe(false);
    expect(got.some((x) => x.startsWith('Выручка'))).toBe(false);
    expect(got[0]).toBe('Данных меньше двух недель: считаем по среднему за 7 дней, 1,4 в день');
    expect(norm(first.els.fcHow._html)).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('первый день аналитики: «Факт за 22 октября», темп из короткого окна — «за последние 2 дня»', async () => {
    const { els } = await render(true, 'ru', 3, 55500, [1, 2], NOW);
    const got = lines(els.fcHow._html);
    expect(got[1]).toBe('Данных меньше двух недель: считаем по среднему за 2 дня, 1,5 в день');
    const r1 = runDashboard({ salon: true, lang: 'ru' });
    await sleep(50);
    const r = r1.sandbox.cmpFcRange(NOW, '2026-10-22');   // данные с 22.10: факт один день
    const fc = r1.sandbox.fcForecast(3, 55500, [1, 2], r.remaining);
    r1.sandbox.fcHowRender(fc, { qualified: 3, revenue: 55500 }, r);
    expect(lines(r1.els.fcHow._html)[0]).toBe('Факт за 22 октября: 3 записи');
  });
});
