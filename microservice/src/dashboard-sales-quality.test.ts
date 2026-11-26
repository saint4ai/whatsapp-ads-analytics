// Страница «Продажи», карточка «Качество переписок» (#slQual) и блок «Оценка» в панели переписки.
//   - карточка рисуется на фикстуре салона и CRM, ru и kk, без «undefined» / «NaN» / «null»;
//   - enabled:false и 404 (старый сервер) прячут карточку, остальная страница живёт; ошибка после успеха — «Повторить»;
//   - lowData: одна строка про N и M без цифр критериев; M сверен с MIN_SAMPLE сервера;
//   - converted в причины потерь не входит; критерий с n=0 — «нет случаев» без полосы;
//   - строка худших открывает панель переписки по id; в панели блок «Оценка» есть при quality и нет при null;
//   - смена периода перезапрашивает оценку, смена «рабочие часы / календарные» нет;
//   - «Советы по итогам дня»: сводка format 2 (Главное, Что мешает с числами из stats, Что делать) и прежний format 1;
//   - «Точки роста в переписках» строками, а не чипами; «Переписки, где можно помочь клиенту» без обрезки совета;
//   - совет на Обзоре: одна строка с датой и переходом в «Продажи»; нет сводки или оценка выключена — строки нет.
// Каркас (vm-песочница, fetch-фейк, минимальный DOM) — из dashboard-sales.test.ts.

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
function summary(crmType: string, over60 = 11, total = 40, organicLow = false) {   // сигнатура как в dashboard-sales.test.ts
  return {
    period: { from: '2026-09-23', to: '2026-10-23', timezone: 'Asia/Almaty (UTC+5)' }, clock: 'work', workHours: { start: '09:00', end: '21:00' },
    crmType, stageLabels: crmType === 'altegio' ? STAGE_SALON : STAGE_CRM, truncated: false,
    totals: { conversations: total, withIncoming: total, qualified: 17, outcomes: { closed: 10, open: 27, lost: 3 }, revenue: { KZT: 306000 }, pending: 1 },
    sources: [
      { source: 'ad', share: 0.6, ...conv(24, 9, 4), revenue: { KZT: 92500 } },
      { source: 'organic', share: 0.3, ...(organicLow ? conv(4, 1, 1) : conv(12, 5, 4)), revenue: { KZT: 118500 } },
      { source: 'other', share: 0.1, ...conv(4, 1, 1), revenue: { KZT: 41000 } },
    ],
    speed: {
      period: {}, workHours: { start: '09:00', end: '21:00' }, truncated: false, excluded: { managerInitiated: 2, noIncoming: 0 },
      overall: pair(37, 12), bySource: { ad: pair(22, 15), organic: pair(11, 11), other: pair(4, 20) }, byDay: [],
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


const PERIOD = { from: '2026-09-23', to: '2026-10-23', timezone: 'Asia/Almaty (UTC+5)' };
const CRIT_FULL = {
  answer: { avg: 1.62, n: 38 }, discovery: { avg: 1.08, n: 38 }, next_step: { avg: 0.84, n: 38 },
  objections: { avg: 0.95, n: 17 }, follow_up: { avg: 0.41, n: 12 },
};
const WORST = [
  { id: 'w101', total: 1, advice: 'На «дорого» предложите услугу покороче и время записи.', adviceKk: '«Қымбат» дегенге қысқа қызмет пен жазылым уақытын ұсыныңыз.', lossReason: 'price', flags: [] },
  { id: 'w102', total: 2, advice: 'Коротко.', adviceKk: 'Қысқаша.', lossReason: 'no_reply', flags: [] },
  { id: 'w103', total: 2, advice: '', adviceKk: '', lossReason: null, flags: [] },
  { id: 'w104', total: 3, advice: 'Ответили общими словами.', adviceKk: 'Жалпы сөзбен жауап берді.', lossReason: 'converted', flags: [] },
  { id: 'w105', total: 3, advice: 'Назовите цену.', adviceKk: 'Бағаны атаңыз.', lossReason: 'time', flags: [] },
];
/** Ответ /api/tenant/sales/quality в формате QualityOverview (quality-overview.ts). */
function quality(mode: QMode, scored = 38, eligible = 52) {
  if (mode === 'off') return { period: PERIOD, enabled: false };
  if (mode === 'low') {
    return { period: PERIOD, enabled: true, coverage: { scored: 6, eligible: 41, total: 61 }, lowData: true,
      stats: { conversations: 6, avgTotal: 6.7, criteria: CRIT_FULL, lossReasons: { price: 3 }, errors: { conversations: 1, share: 0.167, byKind: { rude: 1 } } },
      worst: WORST, report: null };
  }
  const criteria = mode === 'no-followup' ? { ...CRIT_FULL, follow_up: { avg: null, n: 0 } } : CRIT_FULL;
  const lossReasons = mode === 'no-losses' ? { converted: 14 } : { price: 9, time: 5, no_reply: 11, competitor: 3, not_target: 2, other: 1, converted: 14 };
  const errors = mode === 'no-errors' ? { conversations: 0, share: 0, byKind: {} } : { conversations: 5, share: 0.132, byKind: { rude: 1, wrong_info: 1, broken_promise: 3, other: 1 } };
  const worst = mode === 'dirty' ? [{ ...WORST[0], advice: '<img src=x onerror=alert(1)> ' + WORST[0].advice }, ...WORST.slice(1)] : WORST;
  return {
    period: PERIOD, enabled: true, coverage: { scored, eligible, total: 61 }, lowData: false,
    stats: { conversations: scored, avgTotal: 6.4, criteria, lossReasons, errors },
    worst,
    report: reportFor(mode),
  };
}
/** Сводка дня: format 2 по умолчанию (контракт quality-overview.ts ReportV2), прежняя — режимы v1 и v1-long. */
const ACTIONS_V2 = [
  { do: 'Отвечайте на первый вопрос сразу', example: 'цена, свободные окна' },
  { do: 'Предложите время в конце ответа', example: '«Завтра в 15:00 подойдёт?»' },
  { do: 'Замолчавшему клиенту пишите в тот же день', example: '«Вам удобно в 15:00 или 17:00?»' },
];
/** kk-блок сводки (v4): те же тезисы по-казахски; у режима no-headline kk.headline тоже null. */
const KK_HEADLINE = 'Менеджерлер клиентті жазылымға алып бармайды';
const KK_ACTIONS = [
  { do: 'Бағаны бірінші жауапта ұсыныңыз', example: 'қысқа қызмет бағасы' },
  { do: 'Жауаптың соңында уақытты ұсыныңыз', example: '«Ертең сағат 15:00 бола ма?»' },
  { do: 'Үнсіз қалған клиентке сол күні жазыңыз', example: '«Сізге ыңғайлы ма, сағат 15:00 ме, 17:00 ме?»' },
];
function reportFor(mode: QMode): any {
  if (mode === 'no-report') return null;
  const base = { day: '2026-10-22', model: 'm', createdAt: '2026-10-22T20:05:00.000Z', itemsShown: 38, worstIds: ['w101'] };
  if (mode === 'v1' || mode === 'v1-long') {
    return { ...base, format: 1,
      weakPoint: mode === 'v1-long'
        ? 'Следующий шаг с датой предлагают в трети переписок. На «дорого» чаще всего отвечают «обращайтесь», не предлагая ничего взамен. Клиенты, которым не ответили за час, до записи почти не доходят.'
        : 'Следующий шаг с датой предлагают в трети переписок.',
      actions: ['Называйте дату и время записи.', 'На «дорого» предлагайте короткую услугу.', 'Пишите на следующий день.'] };
  }
  if (mode === 'dirty-report') {
    return { ...base, format: 2, headline: 'Менеджеры теряют 40% клиентов на этапе цены и не доводят их до записи',   // длиннее 70 и с цифрами
      problems: ['no_reply', 'discovery', 'nonsense'],
      actions: [{ do: 'Отвечайте на первый вопрос сразу и называйте цену, дату и время записи', example: 'x' },        // do длиннее 60
        { do: 'Пишите в тот же день', example: '«Вам удобно в 15:00 или в 17:00, как вам лучше записаться?»' },         // example длиннее 40
        { do: 'Предложите время записи', example: 'Завтра в 15:00…' },                                                   // «…» в примере
        { do: 'Ответьте за 5 минут', example: '' }] };                                                                   // цифра в do
  }
  const kk = mode === 'no-kk' ? null : { headline: mode === 'no-headline' ? null : KK_HEADLINE, actions: KK_ACTIONS };
  return { ...base, format: 2, headline: mode === 'no-headline' ? null : 'Менеджеры не доводят клиента до записи',
    problems: mode === 'errors-problems' ? ['wrong_info', 'broken_promise', 'price'] : ['no_reply', 'discovery', 'next_step'],
    actions: ACTIONS_V2, kk };
}
/** quality в ответе getSalesConversation (ConversationQuality). */
const CONV_QUALITY = {
  total: 3, scores: { answer: 2, discovery: 1, next_step: 0, objections: null, follow_up: 0 }, lossReason: 'price',
  errors: [{ kind: 'broken_promise', quote: 'Сейчас уточню и напишу', comment: 'Обещала написать, но не написала.', comment_kk: 'Жазамын деп уәде берді, жазбады.' }],
  advice: 'Предложите дату записи в первом ответе.', adviceKk: 'Бірінші жауапта жазылым күні мен уақытын ұсыныңыз.',
  evidence: {}, scoredAt: '2026-10-22T20:00:00.000Z', promptVersion: 'v1',
};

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
];
const CONVERSATION = {
  crmType: 'amocrm', clock: 'work', conversation: ROW('cv1'), flagLabels: {}, nextCursor: null,
  messages: [
    { id: 'm1', at: '2026-10-20T14:05:12+05:00', from: 'client', mediaType: 'text', text: 'Здравствуйте, мой номер +7 701 123 45 67' },
    { id: 'm2', at: '2026-10-20T15:40:00+05:00', from: 'manager', mediaType: 'text', text: 'Добрый день!' },
    { id: 'm3', at: '2026-10-20T15:41:00+05:00', from: 'client', mediaType: 'image', text: null },
  ],
};

type QMode = 'ok' | 'low' | 'off' | '404' | 'fail-after-first' | 'no-report' | 'no-losses' | 'no-errors' | 'no-followup' | 'dirty'
  | 'v1' | 'v1-long' | 'no-headline' | 'dirty-report' | 'errors-problems' | 'no-kk';
interface Opts { crmType?: string; lang?: 'ru' | 'kk'; quality?: QMode; convQuality?: 'ok' | 'null'; scored?: number; eligible?: number; }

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
  const qMode: QMode = o.quality || 'ok';
  const calls: string[] = [];
  let qualityCalls = 0;
  async function stubFetch(url: string) {
    if (url.includes('/api/tenant/me')) return json(200, { tenant: { name: 'Тест', crmType, analyticsSince: '2026-10-01' } });
    if (url.includes('open.er-api.com')) return json(200, { rates: { KZT: 480 }, time_last_update_utc: 'x' });
    if (url.includes('/api/tenant/sales/')) {
      calls.push(url);
      if (url.includes('/sales/quality')) {
        qualityCalls++;
        if (qMode === '404') return json(404, { error: 'not found' });
        if (qMode === 'fail-after-first' && qualityCalls > 1) return json(500, { error: 'boom' });
        return json(200, quality(qMode, o.scored, o.eligible));
      }
      if (url.includes('/sales/summary')) return json(200, summary(crmType));
      if (url.includes('/sales/attention')) return json(200, { crmType, total: 16, items: LIST.map((r) => ({ ...r, reasons: r.flags, waitMin: 120 })) });
      if (url.includes('/sales/conversations')) return json(200, { crmType, total: 3, items: LIST, nextCursor: null });
      if (url.includes('/sales/conversation/')) return json(200, { ...CONVERSATION, quality: o.convQuality === 'null' ? null : CONV_QUALITY });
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


const MIN_SAMPLE_SERVER = Number(readFileSync(resolve(here, 'services/conversation-analytics.ts'), 'utf8').match(/export const MIN_SAMPLE\s*=\s*(\d+)/)?.[1]);
const BAD = ['undefined', 'NaN', 'Infinity', 'null'];
const qualCalls = (calls: string[]) => calls.filter((u) => u.includes('/sales/quality'));
const noBad = (text: string, where: string) => { for (const bad of BAD) expect(text, `«${bad}» в ${where}`).not.toContain(bad); };

describe('карточка «Качество переписок»: рисуется на салоне и CRM, ru и kk', () => {
  const cases: Array<[string, string, 'ru' | 'kk']> = [
    ['салон', 'altegio', 'ru'], ['салон', 'altegio', 'kk'], ['CRM (amo)', 'amocrm', 'ru'], ['CRM (amo)', 'amocrm', 'kk'], ['CRM (Bitrix)', 'bitrix24', 'ru'],
  ];
  it.each(cases)('%s, %s, %s: все блоки на месте, без «undefined», «NaN» и «null»', async (_n, crmType, lang) => {
    const { state, els, calls } = await openSales({ crmType, lang });
    expect(state.errors, state.errors.join(' | ')).toEqual([]);
    expect(els.slQual.hidden).toBe(false);
    const html = els.slQual._html;
    expect(html.length).toBeGreaterThan(500);
    noBad(html, '#slQual');
    noBad(allHtml(els), 'странице');
    // запрос ушёл с периодом страницы и без clock: оценка от времени ответа не зависит
    expect(qualCalls(calls).length).toBe(1);
    expect(qualCalls(calls)[0]).toMatch(/from=\d{4}-\d\d-\d\d/);
    expect(qualCalls(calls)[0]).not.toContain('clock=');
    expect(html).toContain('<b class="num">6,4</b>');                   // средний балл
    expect((html.match(/class="sl-q-r sl-q-cr"/g) || []).length).toBe(5);   // пять критериев с полосой
    expect((html.match(/js-sl-q-open/g) || []).length).toBe(5);             // пять худших
    if (lang === 'ru') {
      expect(html).toContain('Оценка переписок нейросетью');
      expect(html).toContain('Оценено 38 из 52 переписок за период');
      expect(html).toContain('Оценка нейросети по тексту переписки. Телефоны ей не передаются.');
      for (const t of ['Ответ по сути', 'Выяснили потребность', 'Предложили следующий шаг', 'Работа с возражениями', 'Вернули молчащего клиента', 'Точки роста в переписках', 'Советы по итогам дня', 'Переписки, где можно помочь клиенту', 'из 10', 'из 2']) {
        expect(html, t).toContain(t);
      }
    } else {
      expect(html).toContain('Кезең ішінде бағаланды: 38 / 52 хат алмасу');
      expect(html).toContain('Күн қорытындысы бойынша кеңестер');
      expect(html).toContain('Басты');
      expect(html).toContain('Не кедергі келтіреді');
      expect(html).toContain('Хат алмасуда не көмектеседі');
      expect(html).not.toContain('Оценено');
      expect(html).not.toMatch(/Советы по итогам дня|Что мешает|Что делать|Главное/);
    }
  });

  it('слова словаря: у салона «Почему не записались», у CRM «Почему не купили»', async () => {
    const salon = await openSales({ crmType: 'altegio' });
    expect(salon.els.slQual._html).toContain('Почему не записались');
    expect(salon.els.slQual._html).not.toContain('Почему не купили');
    const crm = await openSales({ crmType: 'amocrm' });
    expect(crm.els.slQual._html).toContain('Почему не купили');
    expect(crm.els.slQual._html).not.toContain('Почему не записались');
    const kk = await openSales({ crmType: 'altegio', lang: 'kk' });
    expect(kk.els.slQual._html).toContain('Неге жазылмады');
  });

  it('карточка стоит сразу после главного блока и внутри #slBody', () => {
    const page = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');
    expect(page).toMatch(/id="slHero"[^>]*><\/section>\s*<section class="card sl-qual" id="slQual"[^>]*hidden><\/section>/);
  });

  it('критерии: доля полосы = балл / 2, у критерия без случаев «нет случаев» и полосы нет', async () => {
    const { els } = await openSales({ crmType: 'altegio', quality: 'no-followup' });
    const html = els.slQual._html;
    expect(html).toContain('width:81.0%');   // 1,62 из 2
    expect(html).toContain('<b>1,6</b>');
    expect(html).toContain('<b>0,8</b>');
    expect(html).toContain('<b>1</b>');      // 0,95 → «1»
    expect(html).toContain('38 переписок');
    expect(html).toContain('17 переписок');
    expect(html).toContain('нет случаев');
    expect((html.match(/class="sl-q-r sl-q-cr"/g) || []).length).toBe(4);
    expect(html).toMatch(/Вернули молчащего клиента<\/b><\/span><span class="sl-q-rv"><small>нет случаев<\/small>/);
  });

  it('причины потерь: по убыванию, доли от суммы потерь, converted в разбор не входит', async () => {
    const { els } = await openSales({ crmType: 'altegio' });
    const html = els.slQual._html;
    const block = html.slice(html.indexOf('Почему не записались'), html.indexOf('Точки роста в переписках'));
    const order = ['Пропал без ответа', 'Дорого', 'Не подошло время', 'Ушёл к другим', 'Не целевой', 'Другое'].map((t) => block.indexOf(t));
    expect(order.every((i) => i >= 0), String(order)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(block).toContain('<b>35%</b>');    // 11 из 31 (converted 14 не в сумме)
    expect(block).toContain('<b>29%</b>');    // 9 из 31
    expect(block).toContain('11 переписок');
    expect(block).toContain('1 переписка');
    expect(block).not.toContain('Договорились о записи');
    expect(block).not.toContain('Договорились о покупке');
    expect(block).not.toContain('converted');
    expect((block.match(/class="sl-q-r /g) || []).length).toBe(6);
  });

  it('только converted: «Потерь с понятной причиной нет», без полос потерь', async () => {
    const { els } = await openSales({ crmType: 'altegio', quality: 'no-losses' });
    const html = els.slQual._html;
    expect(html).toContain('Потерь с понятной причиной нет');
    const block = html.slice(html.indexOf('Почему не записались'), html.indexOf('Точки роста в переписках'));
    expect(block).not.toContain('sl-q-t');
  });

  it('ошибки: доля, «5 из 38», разбивка по видам; без ошибок — «Точек роста не нашли»', async () => {
    const t = await openSales({ crmType: 'altegio' });
    const html = t.els.slQual._html;
    expect(html).toContain('<b class="num">13%</b>');
    expect(html).toContain('Переписок, где можно лучше: 5 из 38');
    const kinds = html.slice(html.indexOf('sl-q-ek'));
    expect(kinds.indexOf('Обещание осталось без продолжения')).toBeLessThan(kinds.indexOf('Резкий тон'));   // 3 раньше 1
    expect(kinds).toContain('Неточная информация');
    // виды ошибок — строки (метка слева, число справа), не чипы: чипы ничего не фильтровали
    expect(html).not.toContain('sl-chip');
    expect(kinds).toMatch(/Обещание осталось без продолжения<\/b><\/span><span class="sl-q-rv"><b>3<\/b><\/span>/);
    // заголовок раздела — тем же классом, что у «Советов по итогам дня»
    expect(html).toMatch(/<h3 class="sl-q-sec">Точки роста в переписках<\/h3>/);
    expect(html).toMatch(/<h3 class="sl-q-sec">Советы по итогам дня<\/h3>/);
    const none = await openSales({ crmType: 'altegio', quality: 'no-errors' });
    expect(none.els.slQual._html).toContain('Точек роста не нашли');
    expect(none.els.slQual._html).not.toContain('sl-q-ek');
  });

  it('«Советы по итогам дня» format 2: заголовок + дата, Главное, Что мешает (3 строки), Что делать (нумерованный список)', async () => {
    const { els } = await openSales({ crmType: 'altegio' });
    const html = els.slQual._html;
    const adv = html.slice(html.indexOf('class="sl-q-adv"'), html.indexOf('Переписки, где можно помочь клиенту'));
    expect(adv).toContain('<h3 class="sl-q-sec">Советы по итогам дня</h3><time datetime="2026-10-22">22.10.2026</time>');
    expect(adv).toContain('<p class="sl-q-hl">Менеджеры не доводят клиента до записи</p>');
    // порядок блоков: Главное → Что мешает → Что делать
    const at = ['Главное', 'Что мешает', 'Что поможет в переписках'].map((t) => adv.indexOf(t));
    expect(at.every((i) => i >= 0) && at[0] < at[1] && at[1] < at[2], String(at)).toBe(true);
    // подписи проблем — из словаря по ключу, служебных кодов на экране нет
    for (const code of ['no_reply', 'discovery', 'next_step', 'answer', 'objections', 'wrong_info']) expect(adv, code).not.toContain(code);
    const rows = [...adv.matchAll(/<li><span>([^<]+)<\/span><span class="sl-q-pv">([^]*?)<\/span><\/li>/g)].map((m) => [m[1], m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()]);
    expect(rows).toEqual([['Клиент пропал без ответа', '11 из 38'], ['Потребность клиента не уточнена', '1,1 из 2'], ['Нет даты и времени записи', '0,8 из 2']]);
    // действия: do 14/600, example под ним; пример необязателен
    const acts = [...adv.matchAll(/<li><span class="sl-q-d">([^<]+)<\/span>(?:<span class="sl-q-x">([^<]+)<\/span>)?<\/li>/g)].map((m) => [m[1], m[2]]);
    expect(acts).toEqual([['Отвечайте на первый вопрос сразу', 'цена, свободные окна'], ['Предложите время в конце ответа', '«Завтра в 15:00 подойдёт?»'], ['Замолчавшему клиенту пишите в тот же день', '«Вам удобно в 15:00 или 17:00?»']]);
    expect(adv).not.toContain('sl-q-wp');       // абзаца «слабого места» в новом формате нет
    expect(adv).not.toContain('…');             // обрезки с многоточием нет нигде
    // текст нейросети без чисел внутри предложений: числа рядом выводит интерфейс отдельными элементами
    expect(adv.match(/<p class="sl-q-hl">([^<]*)</)![1]).not.toMatch(/\d/);
    for (const [d] of acts) expect(d).not.toMatch(/[\d%]/);
  });

  it('«Что мешает» берёт числа из stats: критерий «из 2», потери «из N», ошибки «N переписок»', async () => {
    const t = await openSales({ crmType: 'altegio', quality: 'errors-problems' });
    const pv = (html: string) => [...html.matchAll(/<li><span>([^<]+)<\/span><span class="sl-q-pv">([^]*?)<\/span><\/li>/g)].map((m) => [m[1], m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()]);
    expect(pv(t.els.slQual._html)).toEqual([['Неточная информация в ответах', '1 переписка'], ['Обещания без продолжения', '3 переписки'], ['Клиента останавливает цена', '9 из 38']]);
    // другие числа в stats — другие числа на экране (интерфейс не держит своих копий)
    t.run('SL.q.data.stats.errors.byKind.wrong_info = 39; SL.q.data.stats.lossReasons.price = 62; SL.q.data.stats.conversations = 414; slQualRender()');
    expect(pv(t.els.slQual._html)).toEqual([['Неточная информация в ответах', '39 переписок'], ['Обещания без продолжения', '3 переписки'], ['Клиента останавливает цена', '62 из 414']]);
    // у CRM подпись шага по словарю CRM
    const crm = await openSales({ crmType: 'amocrm' });
    expect(crm.els.slQual._html).toContain('<span>Без следующего шага</span>');
    expect(crm.els.slQual._html).not.toContain('Нет даты и времени записи');
    // kk: те же числа, подписи казахские
    const kk = await openSales({ crmType: 'altegio', lang: 'kk' });
    expect(kk.els.slQual._html).toContain('<span>Клиент жауапсыз жоғалды</span>');
    expect(kk.els.slQual._html).toContain('<b>11</b><small>/ 38</small>');
  });

  it('нет headline: запасная фраза словаря; проблема без числа в stats — подпись без числа', async () => {
    const { els, run } = await openSales({ crmType: 'altegio', quality: 'no-headline' });
    expect(els.slQual._html).toContain('<p class="sl-q-hl">Главное за день ниже</p>');
    run('SL.q.data.stats.criteria.discovery = { avg: null, n: 0 }; slQualRender()');
    expect(els.slQual._html).toContain('<li><span>Потребность клиента не уточнена</span><span class="sl-q-pv"></span></li>');
    const kk = await openSales({ crmType: 'altegio', quality: 'no-headline', lang: 'kk' });
    expect(kk.els.slQual._html).toContain('Күннің басты қорытындысы төменде');
  });

  it('проверка текста нейросети до показа: длина, цифры, «…» — нарушивший не показывается и не обрезается', async () => {
    const { els } = await openSales({ crmType: 'altegio', quality: 'dirty-report' });
    const html = els.slQual._html;
    const adv = html.slice(html.indexOf('class="sl-q-adv"'), html.indexOf('Переписки, где можно помочь клиенту'));
    expect(adv).toContain('<p class="sl-q-hl">Главное за день ниже</p>');     // headline длиннее 70 и с «40%» → запасная фраза
    expect(adv).not.toContain('теряют');
    expect(adv).not.toContain('Менеджеры теряют');
    // do длиннее 60 и do с цифрой не показаны; example длиннее 40 и example с «…» отброшены, действие осталось без примера
    const acts = [...adv.matchAll(/<li><span class="sl-q-d">([^<]+)<\/span>(?:<span class="sl-q-x">([^<]+)<\/span>)?<\/li>/g)].map((m) => [m[1], m[2]]);
    expect(acts).toEqual([['Пишите в тот же день', undefined], ['Предложите время записи', undefined]]);
    // неизвестный ключ проблемы не рисуется, остальные на месте
    expect(adv).not.toContain('nonsense');
    expect((adv.match(/class="sl-q-pv"/g) || []).length).toBe(2);
    expect(adv).not.toContain('…');
  });

  it('format 1 (старая сводка): слабое место 14/500 не больше трёх строк, «Показать полностью», действия списком', async () => {
    const { els } = await openSales({ crmType: 'altegio', quality: 'v1-long' });
    const html = els.slQual._html;
    expect(html).toContain('Советы по итогам дня');
    expect(html).toContain('<p class="sl-q-wp" id="slQWp">Следующий шаг с датой предлагают в трети переписок. На «дорого»');
    expect(html).toMatch(/class="sl-q-more js-sl-q-more" hidden>Показать полностью<\/button>/);   // кнопку показывает измерение высоты в браузере
    expect((html.match(/<li>Называйте|<li>На «дорого»|<li>Пишите/g) || []).length).toBe(3);
    expect(html).toContain('22.10.2026');
    expect(html).not.toContain('sl-q-hl');
    // нажатие раскрывает абзац и убирает кнопку
    const btn: any = { hidden: false };
    clickIn(els, 'slSec', { '.js-sl-q-more': btn });
    expect(btn.hidden).toBe(true);
    // без сводки блока нет вовсе
    const none = await openSales({ crmType: 'altegio', quality: 'no-report' });
    expect(none.els.slQual._html).not.toContain('Советы по итогам дня');
    expect(none.els.slQual._html).toContain('Переписки, где можно помочь клиенту');
  });

  it('CSS карточки: заголовки разделов 18/800 обычным регистром; headline 16/700; do 14/600; example 13/400 muted; не больше двух весов в блоке', () => {
    const page = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');
    const rule = (sel: string) => (page.match(new RegExp('\\.dz ' + sel.replace(/\./g, '\\.') + '\\{([^}]*)\\}')) || [])[1] || '';
    expect(rule('.sl-q-sec')).toMatch(/font-size:var\(--t-18\)[^}]*font-weight:800/);
    expect(rule('.sl-q-sec')).not.toMatch(/uppercase/);
    expect(page).toMatch(/--t-18:18px/);
    expect(rule('.sl-q-hl')).toMatch(/font-size:var\(--t-16\)[^}]*font-weight:700/);
    expect(rule('.sl-q-d')).toMatch(/font-size:var\(--t-14\)[^}]*font-weight:600/);
    expect(rule('.sl-q-x')).toMatch(/font-size:var\(--t-13\)[^}]*font-weight:400[^}]*color:var\(--muted\)/);
    expect(rule('.sl-q-wp')).toMatch(/font-size:var\(--t-14\)[^}]*font-weight:500/);
    expect(rule('.sl-q-wp')).toMatch(/-webkit-line-clamp:3/);
    // вес 800 у слабого места в новой карточке больше нет
    expect(rule('.sl-q-wp')).not.toMatch(/font-weight:800/);
  });

  it('худшие: балл, причина, совет целиком (сервер ограничивает его 110 знаками); converted — итогом словаря; чужой HTML экранируется', async () => {
    const { els, run } = await openSales({ crmType: 'altegio' });
    const html = els.slQual._html;
    const first = html.slice(html.indexOf('data-id="w101"'));
    expect(first).toContain('<b class="num">1</b>');
    expect(first).toContain('Дорого');
    expect(first).toContain('На «дорого» предложите услугу покороче и время записи.');   // без обрезки и без «…»
    expect(first.slice(0, first.indexOf('</button>'))).not.toContain('…');
    run('SL.q.data.worst[0].advice = "Назовите цену и свободное время записи в первом же ответе клиенту, не откладывая на потом ни на минуту"; slQualRender()');
    expect(els.slQual._html).toContain('Назовите цену и свободное время записи в первом же ответе клиенту, не откладывая на потом ни на минуту');
    expect(html).toContain('Договорились о записи');                                // w104: converted, у салона «Записался»
    const crm = await openSales({ crmType: 'amocrm' });
    expect(crm.els.slQual._html).toContain('Договорились о покупке');
    const dirty = await openSales({ crmType: 'altegio', quality: 'dirty' });
    expect(dirty.els.slQual._html).not.toContain('<img');
    expect(dirty.els.slQual._html).toContain('&lt;img');
  });

  it('склонение: «из 21 переписки», «из 52 переписок»; «1 переписка»', async () => {
    const a = await openSales({ crmType: 'altegio', scored: 12, eligible: 21 });
    expect(a.els.slQual._html).toContain('Оценено 12 из 21 переписки за период');
    const b = await openSales({ crmType: 'altegio', scored: 12, eligible: 22 });
    expect(b.els.slQual._html).toContain('Оценено 12 из 22 переписок за период');
    expect(a.run('unit(1, "q_conv")')).toBe('1 переписка');
    expect(a.run('unit(2, "q_conv")')).toBe('2 переписки');
    expect(a.run('unit(11, "q_conv")')).toBe('11 переписок');
  });
});

describe('карточка «Качество переписок»: мало данных, выключено, старый сервер, ошибка', () => {
  it('lowData: одна строка «Оценено N … наберётся M», без цифр критериев, причин, ошибок и худших', async () => {
    const { els, state } = await openSales({ crmType: 'altegio', quality: 'low' });
    expect(state.errors).toEqual([]);
    expect(els.slQual.hidden).toBe(false);
    const html = els.slQual._html;
    expect(html).toContain('Оценено 6 переписок. Выводы появятся, когда наберётся 10.');
    expect(html).toContain('Оценка нейросети по тексту переписки.');   // подсказка остаётся
    for (const gone of ['sl-q-r', 'sl-q-w', 'sl-q-adv', 'sl-q-big', 'sl-q-cov', 'Ответ по сути', '6,7']) expect(html, gone).not.toContain(gone);
    noBad(html, 'lowData');
  });

  it('lowData на казахском: N и M подставлены', async () => {
    const { els } = await openSales({ crmType: 'altegio', quality: 'low', lang: 'kk' });
    expect(els.slQual._html).toContain('Бағаланды: 6 хат алмасу. Қорытындылар 10 жиналғанда пайда болады.');
  });

  it('M в строке — MIN_SAMPLE сервера (одна константа на странице, сверена с conversation-analytics.ts)', async () => {
    expect(Number.isInteger(MIN_SAMPLE_SERVER), 'MIN_SAMPLE не прочитан из conversation-analytics.ts').toBe(true);
    const { run, els } = await openSales({ crmType: 'altegio', quality: 'low' });
    expect(run('SL_Q_MIN')).toBe(MIN_SAMPLE_SERVER);
    expect(els.slQual._html).toContain('наберётся ' + MIN_SAMPLE_SERVER + '.');
    const page = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');
    expect(page.match(/sales_q_low:\{[^\n]*\}/)![0]).not.toMatch(/\b10\b/);   // в словаре числа нет: только {m}
  });

  it('enabled:false: карточка скрыта целиком, ни заглушки, ни текста; страница рисуется', async () => {
    const { els, state } = await openSales({ crmType: 'altegio', quality: 'off' });
    expect(state.errors).toEqual([]);
    expect(els.slQual.hidden).toBe(true);
    expect(els.slQual._html).toBe('');
    expect(els.slBody.hidden).toBe(false);
    expect(els.slHero._html.length).toBeGreaterThan(50);
    expect(allHtml(els)).not.toContain('нейросет');
  });

  it('404 (старый сервер без эндпоинта): карточка скрыта, остальная страница рисуется', async () => {
    const { els, state } = await openSales({ crmType: 'amocrm', quality: '404' });
    expect(state.errors).toEqual([]);
    expect(els.slQual.hidden).toBe(true);
    expect(els.slQual._html).toBe('');
    expect(els.slBody.hidden).toBe(false);
    for (const id of ['slHero', 'slSpeed', 'slAttn', 'slFlags', 'slSrc']) expect(els[id]._html.length, id).toBeGreaterThan(50);
    expect(els.slState._html).toBe('');                   // страница не показывает ошибку: «Повторить» у карточки нет
  });

  it('до ответа сервера — скелетон внутри карточки', async () => {
    const t = runDashboard({ crmType: 'altegio' });
    await sleep(100);
    t.run('SL.q.key = ""; SL.q.state = "ok"; salesFetchQual("2026-09-23", "2026-10-23", "k")');
    expect(t.els.slQual.hidden).toBe(false);
    expect(t.els.slQual._html).toContain('wk-skel');
    expect(t.els.slQual._html).toContain('Оценка переписок нейросетью');
    await sleep(100);
    expect(t.els.slQual._html).not.toContain('wk-skel');
  });

  it('ошибка после успешной загрузки: причина и «Повторить»; повтор возвращает карточку', async () => {
    const { els, run, calls } = await openSales({ crmType: 'altegio', quality: 'fail-after-first' });
    expect(els.slQual._html).toContain('sl-q-cr');
    els.from.value = '2026-10-01';   // смена периода
    run('salesFetch(false)');
    await sleep(150);
    expect(run('SL.q.state')).toBe('err');
    expect(els.slQual.hidden).toBe(false);
    expect(els.slQual._html).toContain('Оценка не загрузилась. Проверьте интернет и нажмите «Повторить»');
    expect(els.slQual._html).toContain('js-sl-q-retry');
    expect(els.slQual._html).toContain('Повторить');
    expect(els.slBody.hidden).toBe(false);                      // остальная страница на месте
    expect(els.slHero._html.length).toBeGreaterThan(50);
    expect(qualCalls(calls).length).toBe(2);
    // повтор: сервер снова падает (fail-after-first), но запрос ушёл и экран не завис
    clickIn(els, 'slSec', { '.js-sl-q-retry': {} });
    await sleep(150);
    expect(qualCalls(calls).length).toBe(3);
    expect(run('SL.q.state')).toBe('err');
  });

  it('повтор после сбоя возвращает карточку, когда сервер ответил', async () => {
    const { els, run, calls } = await openSales({ crmType: 'altegio' });
    run('SL.q.state = "err"; SL.q.data = null; slQualRender()');
    expect(els.slQual._html).toContain('js-sl-q-retry');
    clickIn(els, 'slSec', { '.js-sl-q-retry': {} });
    await sleep(150);
    expect(run('SL.q.state')).toBe('ok');
    expect(els.slQual._html).toContain('sl-q-cr');
    expect(qualCalls(calls).length).toBe(2);
  });
});

describe('оценка: когда перезапрашивается', () => {
  it('смена периода — новый запрос с новым from; смена часов («Календарные») — нет', async () => {
    const { els, run, calls } = await openSales({ crmType: 'altegio' });
    expect(qualCalls(calls).length).toBe(1);
    clickIn(els, 'slSec', { '.js-sl-clock': elWith({ 'data-clock': 'calendar' }) });
    await sleep(150);
    expect(run('SL.clock')).toBe('calendar');
    expect(qualCalls(calls).length).toBe(1);
    expect(calls.filter((u) => u.includes('/sales/summary')).length).toBe(2);   // а сводка при смене часов обновилась
    els.from.value = '2026-10-05';
    run('salesFetch(false)');
    await sleep(150);
    expect(qualCalls(calls).length).toBe(2);
    expect(qualCalls(calls)[1]).toContain('from=2026-10-05');
  });

  it('повторный вход на страницу без смены периода запроса не делает', async () => {
    const { run, calls } = await openSales({ crmType: 'altegio' });
    run('salesOnShow()');
    await sleep(100);
    expect(qualCalls(calls).length).toBe(1);
  });

  it('выключенная оценка: смена периода не показывает скелетон (карточка не мигает)', async () => {
    const { els, run } = await openSales({ crmType: 'altegio', quality: 'off' });
    els.from.value = '2026-10-05';
    run('salesFetch(false)');
    expect(els.slQual.hidden).toBe(true);
    expect(els.slQual._html).toBe('');
    await sleep(100);
    expect(els.slQual.hidden).toBe(true);
  });
});

describe('худшие переписки открывают панель; в панели блок «Оценка»', () => {
  it('нажатие на строку зовёт getSalesConversation с её id, панель открыта, «Назад к списку» скрыт', async () => {
    const { els, calls, run } = await openSales({ crmType: 'amocrm' });
    clickIn(els, 'slSec', { '.js-sl-q-open': elWith({ 'data-id': 'w102' }) });
    await sleep(150);
    expect(calls.some((u) => u.includes('/sales/conversation/w102'))).toBe(true);
    expect(run('SL.pn.open')).toBe(true);
    expect(run('SL.pn.view')).toBe('conv');
    expect(run('SL.pn.id')).toBe('w102');
    expect(els.slBack.hidden).toBe(true);                 // списка за этой перепиской нет
    expect(els.slPnBody._html).toContain('sl-msgs');      // сообщения на месте
  });

  it('строка кликабельна: кнопка с шевроном и подписью для экранного диктора', async () => {
    const { els } = await openSales({ crmType: 'altegio' });
    const row = els.slQual._html.slice(els.slQual._html.indexOf('<button type="button" class="sl-q-w'));
    expect(row).toContain('aria-label="Открыть переписку: оценка 1 из 10"');
    expect(row.slice(0, row.indexOf('</button>'))).toContain('#i-chevr');
  });

  it('есть quality: блок «Оценка нейросети» над сообщениями, балл, пять критериев словом, причина, ошибка с цитатой, совет', async () => {
    const { els } = await openSales({ crmType: 'altegio' });
    clickIn(els, 'slSec', { '.js-sl-q-open': elWith({ 'data-id': 'w101' }) });
    await sleep(150);
    const html = els.slPnBody._html;
    noBad(html, 'панели');
    expect(html).toContain('Оценка нейросети');
    expect(html.indexOf('sl-qb')).toBeLessThan(html.indexOf('sl-msgs'));    // над сообщениями
    expect(html).toContain('<b class="num">3</b><span>из 10</span>');
    const crit = html.slice(html.indexOf('sl-qb-cr'), html.indexOf('</ul>', html.indexOf('sl-qb-cr')));
    expect(crit).toMatch(/Ответ по сути<\/span><span class="sl-qb-v">[^]*?да<\/span>/);
    expect(crit).toMatch(/Выяснили потребность<\/span><span class="sl-qb-v">[^]*?частично<\/span>/);
    expect(crit).toMatch(/Предложили следующий шаг<\/span><span class="sl-qb-v">[^]*?нет<\/span>/);
    expect(crit).toMatch(/Работа с возражениями<\/span><span class="sl-qb-v sl-na">не было<\/span>/);   // null = неприменимо
    expect(crit).toMatch(/Вернули молчащего клиента<\/span><span class="sl-qb-v">[^]*?нет<\/span>/);
    expect(html).toContain('Почему не записались');
    expect(html).toContain('Дорого');
    expect(html).toContain('Что можно улучшить');
    expect(html).toContain('«Сейчас уточню и напишу»');
    expect(html).toContain('Обещала написать, но не написала.');
    expect(html).toContain('Обещание осталось без продолжения');
    expect(html).toContain('Совет менеджеру');
    expect(html).toContain('Предложите дату записи в первом ответе.');
  });

  it('quality: null — блока «Оценка» нет, остальная переписка рисуется', async () => {
    const { els } = await openSales({ crmType: 'altegio', convQuality: 'null' });
    clickIn(els, 'slSec', { '.js-sl-q-open': elWith({ 'data-id': 'w101' }) });
    await sleep(150);
    const html = els.slPnBody._html;
    expect(html).not.toContain('sl-qb');
    expect(html).not.toContain('Оценка нейросети');
    expect(html).toContain('sl-msgs');
    expect(html).toContain('sl-ch');
  });

  it('блок «Оценка» и из обычного списка переписок; converted показан итогом словаря', async () => {
    const { els, run } = await openSales({ crmType: 'amocrm' });
    clickIn(els, 'slSec', { '.js-sl-speed': elWith({ 'data-speed': 'under5' }) });
    await sleep(150);
    run('SL.pn.items = SL.pn.items');   // список открыт
    clickIn(els, 'slPn', { '.js-sl-open': elWith({ 'data-id': 'cv1' }) });
    await sleep(150);
    expect(els.slPnBody._html).toContain('sl-qb');
    expect(els.slBack.hidden).toBe(false);   // это путь из списка: «Назад к списку» на месте
    expect(run('SL.pn.direct')).toBe(false);
    // converted: «Итог» + «Купил» у CRM
    run('SL.pn.quality = Object.assign({}, SL.pn.quality, { lossReason: "converted" }); slPnRender()');
    expect(els.slPnBody._html).toContain('Итог');
    expect(els.slPnBody._html).toContain('Договорились о покупке');
    expect(els.slPnBody._html).not.toContain('Почему не купили');
  });

  it('kk: блок «Оценка» на казахском, без русских слов шкалы', async () => {
    const { els } = await openSales({ crmType: 'altegio', lang: 'kk' });
    clickIn(els, 'slSec', { '.js-sl-q-open': elWith({ 'data-id': 'w101' }) });
    await sleep(150);
    const html = els.slPnBody._html;
    expect(html).toContain('Нейрожелі бағасы');
    expect(html).toContain('ішінара');
    expect(html).toContain('болмады');
    expect(html).not.toContain('частично');
    expect(html).not.toContain('Оценка нейросети');
  });
});

describe('казахские тексты нейросети: kk показывает kk, ru всегда русский', () => {
  it('kk-интерфейс: казахские headline и действия, казахские советы худших; в панели казахский совет и комментарий ошибки', async () => {
    const { els } = await openSales({ crmType: 'altegio', lang: 'kk' });
    const html = els.slQual._html;
    expect(html).toContain('<p class="sl-q-hl">' + KK_HEADLINE + '</p>');
    expect(html).toContain('Бағаны бірінші жауапта ұсыныңыз');
    expect(html).toContain('қысқа қызмет бағасы');
    expect(html).not.toContain('Отвечайте на первый вопрос сразу');
    expect(html).not.toContain('Менеджеры не доводят клиента до записи');
    const worst = html.slice(html.indexOf('data-id="w101"'));
    expect(worst).toContain('«Қымбат» дегенге қысқа қызмет пен жазылым уақытын ұсыныңыз.');
    expect(worst).not.toContain('покороче');
    clickIn(els, 'slSec', { '.js-sl-q-open': elWith({ 'data-id': 'w101' }) });
    await sleep(150);
    const panel = els.slPnBody._html;
    expect(panel).toContain('Бірінші жауапта жазылым күні мен уақытын ұсыныңыз.');
    expect(panel).toContain('Жазамын деп уәде берді, жазбады.');
    expect(panel).not.toContain('Обещала написать');
    expect(panel).not.toContain('Предложите дату записи');
  });

  it('kk-интерфейс без kk-блока (старая запись): русский текст нейросети', async () => {
    const { els, run } = await openSales({ crmType: 'altegio', lang: 'kk', quality: 'no-kk' });
    let html = els.slQual._html;
    expect(html).toContain('<p class="sl-q-hl">Менеджеры не доводят клиента до записи</p>');
    expect(html).toContain('Отвечайте на первый вопрос сразу');
    expect(html).not.toContain(KK_HEADLINE);
    // у старых оценок нет и adviceKk: худшие показывают русский совет
    run('SL.q.data.worst.forEach(function(w){ delete w.adviceKk; }); slQualRender()');
    html = els.slQual._html;
    const worst = html.slice(html.indexOf('data-id="w105"'));
    expect(worst).toContain('Назовите цену.');
    expect(worst).not.toContain('атаңыз');
  });

  it('ru-интерфейс: русский текст нейросети, даже когда kk-блок есть', async () => {
    const { els } = await openSales({ crmType: 'altegio' });
    const html = els.slQual._html;
    expect(html).toContain('<p class="sl-q-hl">Менеджеры не доводят клиента до записи</p>');
    expect(html).toContain('Отвечайте на первый вопрос сразу');
    expect(html).not.toContain(KK_HEADLINE);
    expect(html).not.toContain('Қымбат');
  });
});

describe('словарь: ключи sales_q_', () => {
  it('у каждого ключа есть ru и kk, без длинного тире; старые sales_q_s / sales_q_c на месте', async () => {
    const { run } = runDashboard();
    const keys: string[] = JSON.parse(run('JSON.stringify(Object.keys(UI).filter(function(k){ return k.indexOf("sales_q_") === 0; }))'));
    expect(keys.length).toBeGreaterThan(40);
    for (const k of keys) {
      const v = JSON.parse(run(`JSON.stringify(UI.${k})`));
      expect(typeof v.ru === 'string' && v.ru.trim().length > 0, `${k}: ru`).toBe(true);
      expect(typeof v.kk === 'string' && v.kk.trim().length > 0, `${k}: kk`).toBe(true);
      expect(v.ru + v.kk, `${k}: длинное тире`).not.toMatch(/[—–]/);
    }
    // слова этапов воронки («Записались» / «Квалы») живут под ключами sales_q_s / sales_q_c: новые ключи их не перекрыли
    expect(run('UI.sales_q_s.ru')).toBe('Записались');
    expect(run('UI.sales_q_c.ru')).toBe('Квалы');
  });
});
