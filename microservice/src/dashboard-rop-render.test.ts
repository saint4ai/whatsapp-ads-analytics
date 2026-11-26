// Страница «ИИ-РОП» дашборда: пункт меню виден только при ответе с данными (404 — раздела нет, страница уводит
// на «Обзор»), карточки «В работе» и «Дожать сейчас» на ru и kk без undefined/NaN/null, срочные первыми с меткой,
// «Открыть в WhatsApp» — wa.me/<цифры>?text=<текст> в новой вкладке, действия уходят POST-ом и убирают карточку,
// автообновление без мигания (одинаковые данные DOM не трогают), «Итоги», шаг тура.
// Каркас (vm-песочница, fetch-фейк, минимальный DOM) — как в dashboard-sales.test.ts.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(resolve(here, '../public/dashboard.html'), 'utf8');

const item = (id: string, group: 'waiting' | 'push', over: any = {}) => ({
  id, name: `Клиентка ${id}`, phone: '87011234567', source: 'ad', campaign: 'Окрашивание', silentMin: 1560, waitingMin: group === 'waiting' ? 40 : null,
  stage: 'price_sent', temperature: 'warm', summary: `Хочет тотал блонд, цена названа (${id})`, wants: 'тотал блонд',
  blockers: ['не поняла цену на свою длину'], unansweredQuestion: group === 'waiting' ? 'Сколько стоит на длинные?' : null,
  lastClientText: 'А на длинные сколько?', lastClientAt: '2026-11-06T13:20:00+05:00',
  nextAction: { kind: group === 'waiting' ? 'answer_question' : 'follow_up', text: `Добрый день 🌷 Текст & <${id}>`, reason: 'Касание с окошком возвращает', dueAt: '2026-11-06T12:00:00+05:00', priority: 1, urgent: false, by: 'model' },
  group, ...over,
});
const QUEUE = {
  items: [
    item('u1', 'waiting', { nextAction: { ...item('u1', 'waiting').nextAction, kind: 'reply_now', urgent: true, priority: 0 } }),
    item('w1', 'waiting'),
    item('p1', 'push', { phone: '+7 702 000 00 01' }),
    item('p2', 'push', { name: null, nextAction: { ...item('p2', 'push').nextAction, text: '' } }),
  ],
  upcoming: 3, generatedAt: '2026-11-06T09:00:00Z',
};
const STATS = { period: { from: '2026-10-07', to: '2026-11-06' }, hints: 120, actions: { copied: 30, opened: 25, done: 20 }, worked: 31, replied: 14, booked: 6, bookedSum: 214940, usage: { calls: 900, costUsd: 0.3 } };

function json(status: number, body: any) {
  return { status, ok: status === 200, async json() { return body; }, async text() { return JSON.stringify(body); } };
}
function makeEl(id: string): any {
  const attrs: Record<string, string> = {};
  const handlers: Record<string, any[]> = {};
  const el: any = {
    id, style: {}, dataset: {}, options: [], selectedIndex: -1, value: '', textContent: '', title: '', hidden: false, disabled: false, checked: false,
    offsetWidth: 0, offsetHeight: 0, scrollWidth: 0, clientWidth: 0, scrollTop: 0, scrollLeft: 0, offsetParent: null, _html: '', _on: handlers, className: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute(k: string, v: any) { attrs[k] = String(v); }, getAttribute(k: string) { return attrs[k] != null ? attrs[k] : null; },
    removeAttribute(k: string) { delete attrs[k]; }, hasAttribute(k: string) { return attrs[k] != null; },
    appendChild() {}, removeChild() {}, focus() {}, blur() {}, select() {},
    addEventListener(type: string, fn: any) { (handlers[type] = handlers[type] || []).push(fn); }, removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }, contains() { return false; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }, scrollIntoView() {}, click() {},
  };
  Object.defineProperty(el, 'innerHTML', { get() { return el._html; }, set(v: any) { el._html = String(v); } });
  return el;
}

interface Opts { lang?: 'ru' | 'kk'; rop?: 'ok' | 'off'; hash?: string; night?: any; sendResult?: { status: number; body: any } }
function runDashboard(o: Opts = {}) {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  let queue: any = QUEUE;
  async function stubFetch(url: string, init: any = {}) {
    if (url.includes('/api/tenant/me')) return json(200, { tenant: { name: 'Тест', crmType: 'altegio', analyticsSince: '2026-10-01' } });
    if (url.includes('/api/tenant/rop/')) {
      calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (o.rop === 'off') return json(404, { error: 'ai-rop is not enabled' });
      if (url.includes('/rop/night')) {
        if (!o.night) return json(404, { error: 'night assistant is not configured' });
        if (url.endsWith('/rop/night')) return json(200, o.night);
        if (url.endsWith('/send') && o.sendResult) return json(o.sendResult.status, o.sendResult.body);
        return json(200, { ok: true });
      }
      if (url.includes('/rop/queue')) return json(200, queue);
      if (url.includes('/rop/stats')) return json(200, STATS);
      if (url.includes('/action')) return json(200, { ok: true });
    }
    return { status: 404, ok: false, async json() { return null; }, async text() { return ''; } };
  }
  const els: Record<string, any> = {};
  const state = { errors: [] as string[], copied: [] as string[] };
  const documentStub: any = {
    documentElement: makeEl('html'), body: makeEl('body'), title: '', activeElement: null, hidden: false,
    getElementById(id: string) { if (!els[id]) els[id] = makeEl(id); return els[id]; },
    querySelector() { return null; }, querySelectorAll() { return []; }, createElement() { return makeEl('dyn'); },
    addEventListener() {}, removeEventListener() {}, execCommand() { return true; },
  };
  const store = new Map<string, string>([['lang', o.lang || 'ru'], ['dz-tour', 'done']]);
  const sandbox: any = {
    console, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, RegExp, Error,
    encodeURIComponent, decodeURIComponent, isFinite, isNaN, parseInt, parseFloat, Set, Map, Symbol,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, URL, URLSearchParams,
    document: documentStub,
    location: { pathname: '/d/test', hash: o.hash || '', search: '', reload() {} },
    history: { replaceState() {}, pushState() {} },
    navigator: { userAgent: 'vitest', clipboard: { writeText: async (t: string) => { state.copied.push(t); } } },
    localStorage: { getItem: (k: string) => (store.has(k) ? store.get(k) : null), setItem: (k: string, v: string) => { store.set(k, String(v)); }, removeItem: (k: string) => { store.delete(k); } },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    MutationObserver: function () { (this as any).observe = () => {}; (this as any).disconnect = () => {}; },
    Event: function (type: string) { (this as any).type = type; },
    fetch: stubFetch, addEventListener() {}, removeEventListener() {}, scrollTo() {},
    matchMedia: () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  const scripts = [...PAGE.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  scripts.forEach((s, i) => {
    try { vm.runInContext(s, ctx, { filename: 'dashboard-script-' + (i + 1) }); }
    catch (e: any) { state.errors.push('script #' + (i + 1) + ': ' + ((e && e.message) || e)); }
  });
  const run = (code: string) => vm.runInContext(code, ctx);
  return { state, els, calls, run, setQueue: (q: any) => { queue = q; } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function openRop(o: Opts = {}) {
  const t = runDashboard(o);
  await sleep(150);
  t.run('showPage("rop")');
  await sleep(150);
  return t;
}
/** Клик через делегат секции: target.closest отвечает только переданным селекторам. */
function clickIn(els: Record<string, any>, id: string, matches: Record<string, any>) {
  const handlers = els[id]._on.click || [];
  expect(handlers.length, `делегат #${id} не зарегистрирован`).toBeGreaterThan(0);
  const target = { closest: (sel: string) => (sel in matches ? matches[sel] : null) };
  handlers.forEach((fn: any) => fn({ target }));
}
const card = (id: string) => ({ getAttribute: (k: string) => (k === 'data-id' ? id : null) });
const btn = (attrs: Record<string, string>) => ({ getAttribute: (k: string) => (attrs[k] != null ? attrs[k] : null) });

describe('раздел выключен (404)', () => {
  it('пункт меню скрыт, страница уводит на «Обзор», ошибок нет', async () => {
    const t = await openRop({ rop: 'off' });
    expect(t.state.errors).toEqual([]);
    expect(t.els['side-rop-li'].hidden).toBe(true);
    expect(t.els['more-rop'].hidden).toBe(true);
    expect(t.run('PG_CURRENT')).toBe('overview');
    expect(t.run('tourPageOk("rop")')).toBe(false);
  });
});

describe('карточки', () => {
  it.each(['ru', 'kk'] as const)('%s: «В работе» и «Дожать сейчас», без undefined/NaN/null', async (lang) => {
    const t = await openRop({ lang });
    expect(t.state.errors, t.state.errors.join(' | ')).toEqual([]);
    expect(t.els['side-rop-li'].hidden).toBe(false);
    expect(t.run('PG_CURRENT')).toBe('rop');
    const w = t.els.ropWait._html; const n = t.els.ropNow._html;
    expect(w).toContain('data-id="u1"');
    expect(w).toContain('data-id="w1"');
    expect(n).toContain('data-id="p1"');
    expect(n).not.toContain('data-id="u1"');
    for (const bad of ['undefined', 'NaN', 'null']) expect(w + n + t.els.ropSum._html, bad).not.toContain(bad);
    if (lang === 'kk') { expect(w).toContain('Шұғыл'); expect(w).toContain('Көшіру'); }
    else { expect(w).toContain('Срочно'); expect(w).toContain('Скопировать'); expect(n).toContain('Позже появятся ещё подсказки: 3.'); }
  });

  it('срочные первыми с меткой; ждёт ответа N мин; что мешает; вопрос без ответа; текст экранирован', async () => {
    const t = await openRop();
    const w = t.els.ropWait._html;
    expect(w.indexOf('data-id="u1"')).toBeLessThan(w.indexOf('data-id="w1"'));
    expect(w).toContain('rop-card rop-hot" data-id="u1"');
    expect(w).toContain('ждёт ответа 40 мин');
    expect(w).toContain('не поняла цену на свою длину');
    expect(w).toContain('Сколько стоит на длинные?');
    expect(w).toContain('Текст &amp; &lt;u1&gt;');
    expect(t.els.ropNow._html).toContain('молчит 1 д 2 ч');
  });

  it('«Открыть в WhatsApp»: wa.me/<цифры>?text=<текст>, новая вкладка; без текста — без кнопки «Скопировать»', async () => {
    const t = await openRop();
    const w = t.els.ropWait._html;
    expect(w).toContain('href="https://wa.me/77011234567?text=' + encodeURIComponent('Добрый день 🌷 Текст & <u1>').replace(/&/g, '&amp;') + '"');
    expect(w).toContain('target="_blank" rel="noopener noreferrer"');
    expect(t.els.ropNow._html).toContain('https://wa.me/77020000001?text=');
    const p2 = t.els.ropNow._html.split('data-id="p2"')[1];
    expect(p2).not.toContain('js-rop-copy');
    expect(p2).toContain('https://wa.me/77011234567"');   // без текста — просто чат
  });
});

describe('действия', () => {
  it('«Сделано» — POST done, карточка исчезает; «Позже» — snooze с часами; «Скопировать» — буфер + событие', async () => {
    const t = await openRop();
    clickIn(t.els, 'ropSec', { '.rop-card': card('w1'), '.js-rop-act': btn({ 'data-act': 'done' }) });
    await sleep(50);
    expect(t.els.ropWait._html).not.toContain('data-id="w1"');
    clickIn(t.els, 'ropSec', { '.rop-card': card('p1'), '.js-rop-act': btn({ 'data-act': 'snooze', 'data-h': '3' }) });
    clickIn(t.els, 'ropSec', { '.rop-card': card('u1'), '.js-rop-copy': btn({}) });
    await sleep(50);
    const posts = t.calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => [c.url.split('/rop/')[1], c.body])).toEqual([
      ['w1/action', { action: 'done' }], ['p1/action', { action: 'snooze', hours: 3 }], ['u1/action', { action: 'copied' }],
    ]);
    expect(t.state.copied).toEqual(['Добрый день 🌷 Текст & <u1>']);
    expect(t.els.ropWait._html).toContain('Скопировано ✓');
  });
});

describe('автообновление и итоги', () => {
  it('те же данные — DOM не трогаем; новые — перерисовка', async () => {
    const t = await openRop();
    t.els.ropWait._html = 'МЕТКА';
    t.run('ropTick()');
    await sleep(100);
    expect(t.els.ropWait._html).toBe('МЕТКА');
    t.setQueue({ ...QUEUE, items: QUEUE.items.slice(1) });
    t.run('ropTick()');
    await sleep(100);
    expect(t.els.ropWait._html).toContain('data-id="w1"');
    expect(t.els.ropWait._html).not.toContain('data-id="u1"');
  });
  it('«Итоги»: подсказки, взяли в работу, ответили, записались, сумма; расход модели клиенту не показываем', async () => {
    const t = await openRop();
    const s = t.els.ropSum._html;
    expect(t.els.ropSum.hidden).toBe(false);
    expect(s).toContain('записались после подсказки');
    expect(s).toContain('214');
    expect(s).toContain('Скопировано: 30');
    expect(s).not.toMatch(/\$|costUsd|0\.3\b/);
  });
  it('шаг тура доступен, когда раздел включён', async () => {
    const t = await openRop();
    expect(t.run('tourPageOk("rop")')).toBe(true);
    expect(t.run('TOUR_STEPS.some(function(s){ return s.pg === "rop"; })')).toBe(true);
  });
});

// Разбор 06.11 (Luma): вопрос после визита неделю без ответа — без «Срочно», с меткой «Давно ждёт ответа»,
// вопрос клиента виден (а не начало благодарности), вместо «ответьте своими словами» — «Готовим текст…».
describe('клиент давно ждёт, текста ещё нет', () => {
  it('метка «Давно ждёт ответа», вопрос и конец реплики, «Готовим текст…», «Открыть диалог» на месте', async () => {
    const t = await openRop();
    t.setQueue({ items: [item('late1', 'waiting', {
      waitingMin: 11 * 1440, unansweredQuestion: '…можете пожалуйста у Гаухар спросить, какой шампунью и масками она мыла мне голову…',
      lastClientText: '…после моих шампуней пахнут химией, умоляю · здравствуйте, ну пожалуйста 🥹', visitedAt: '2026-10-26T07:00:00Z',
      nextAction: { kind: 'answer_question', text: '', reason: 'давно ждёт ответа 11 дн.', dueAt: '2026-10-26T14:34:10Z', priority: 1, urgent: false, late: true, preparing: true, by: 'rules' },
    })], upcoming: 0, preparing: 4, generatedAt: 'x' });
    t.run('ropTick()');
    await sleep(100);
    const w = t.els.ropWait._html;
    expect(w).toContain('Давно ждёт ответа');
    expect(w).toContain('Уже был(а) на визите');
    expect(w).not.toContain('Срочно');
    expect(w).toContain('шампунью и масками');
    expect(w).toContain('ну пожалуйста');
    expect(w).toContain('Готовим текст ответа');
    expect(w).not.toContain('своими словами');
    expect(w).not.toContain('js-rop-copy');
    expect(w).toContain('js-rop-chat');
    expect(t.els.ropNow._html).toContain('Ещё готовятся подсказки: 4.');
  });
});

// «Ночной ассистент 🌙» (решение владельца 06.11): вкладка видна только если ассистент настроен у проекта; режим
// простыми словами; «Отвечать клиентам» — только после подтверждения; 👍/👎 с комментарием; «Отправить клиенту» —
// с подтверждением и только пока салон не ответил («Салон уже ответил в 09:12»); ru/kk без undefined/NaN/null.
const NIGHT = {
  mode: 'dry', hours: { from: 21, to: 9 },
  stats7: { replies: 12, good: 4, bad: 1, manualSent: 2, booked: 3, dialogs: 7 },
  nights: [{ night: '2026-11-05', dialogs: [
    { id: 'c1', name: 'Аружан', phone: '+7 700 000 00 11', booked: false, salon: null,
      client: [{ at: '2026-11-05T18:14:00Z', text: 'Сколько стоит airtouch?' }],
      replies: [{ index: 0, at: '2026-11-05T18:26:00Z', text: 'Добрый вечер 🌷 Airtouch <от 59 990 ₸>', sent: false, manual: false, edited: false, feedback: null, canSend: true }] },
    { id: 'c2', name: null, phone: '+7 700 000 00 12', booked: true, salon: { at: '2026-11-06T04:12:00Z', text: 'Записали вас на субботу' },
      client: [{ at: '2026-11-05T20:40:00Z', text: 'Хочу на корни' }],
      replies: [{ index: 0, at: '2026-11-05T20:51:00Z', text: 'Записала пожелание', sent: false, manual: false, edited: false, feedback: { verdict: 'bad', comment: 'не обещать' }, canSend: false }] },
  ] }],
};
async function openNight(o: Opts = {}) {
  const t = await openRop({ night: JSON.parse(JSON.stringify(NIGHT)), ...o });
  t.run('ntSetTab("night")');
  await sleep(100);
  return t;
}
const rep = (conv: string) => btn({ 'data-k': conv + '|2026-11-05|0', 'data-conv': conv, 'data-night': '2026-11-05', 'data-i': '0' });
const sends = (t: any) => t.calls.filter((c: any) => c.url.endsWith('/night/send'));

describe('ночной ассистент', () => {
  it('не настроен (404) — вкладок нет, шаг тура недоступен', async () => {
    const t = await openRop();
    expect(t.els.ropTabs.hidden).toBe(true);
    expect(t.run('NT.avail')).toBe(false);
    expect(t.run('tourAvail(TOUR_STEPS.findIndex(function(s){ return s.nt; }))')).toBe(false);
  });

  it.each(['ru', 'kk'] as const)('%s: состояние, сводка, лента — без undefined/NaN/null', async (lang) => {
    const t = await openNight({ lang });
    expect(t.state.errors).toEqual([]);
    expect(t.els.ropTabs.hidden).toBe(false);
    const h = t.els.ropNight._html;
    for (const bad of ['undefined', 'NaN', 'null']) expect(h, bad).not.toContain(bad);
    if (lang === 'ru') {
      expect(h).toContain('Пробный режим: ассистент пишет ответы, но клиентам их не отправляет');
      expect(h).toContain('Качество за 7 дней');
      expect(h).toContain('3 / 7');
      expect(h).toContain('Ночь 05.11 → 06.11');
      expect(h).toContain('Airtouch &lt;от 59 990 ₸&gt;');
      expect(h).toContain('Салон уже ответил в 09:12');
      expect(h).toContain('Ваш комментарий: не обещать');
      expect(h).toContain('Записался ✓');
    } else {
      expect(h).toContain('Сынақ режимі');
      expect(h).toContain('Клиентке жіберу');
    }
    // «Отправить» есть только у ответа, на который салон ещё не ответил
    const [c1, c2] = h.split('data-conv="c2"');
    expect(c1).toContain('js-nt-send"');
    expect(c2).not.toContain('js-nt-send"');
  });

  it('«Отвечать клиентам» — сначала вопрос, POST только после «Да, включить»; «Выключен» — сразу', async () => {
    const t = await openNight();
    const modes = () => t.calls.filter((c: any) => c.url.endsWith('/night/settings')).map((c: any) => c.body);
    clickIn(t.els, 'ropNight', { '.js-nt-mode': btn({ 'data-mode': 'live' }) });
    await sleep(30);
    expect(t.els.ropNight._html).toContain('Ассистент будет сам отвечать вашим клиентам ночью от имени салона. Включить?');
    expect(modes()).toEqual([]);
    clickIn(t.els, 'ropNight', { '.js-nt-live-yes': btn({}) });
    await sleep(50);
    expect(modes()).toEqual([{ mode: 'live' }]);
    expect(t.els.ropNight._html).toContain('Включён: отвечает клиентам ночью с 21:00 до 09:00');
    clickIn(t.els, 'ropNight', { '.js-nt-mode': btn({ 'data-mode': 'off' }) });
    await sleep(50);
    expect(modes()).toEqual([{ mode: 'live' }, { mode: 'off' }]);
    expect(t.els.ropNight._html).toContain('Выключен.');
  });

  it('«Отправить клиенту» — подтверждение, потом POST; «Отмена» ничего не шлёт', async () => {
    const t = await openNight();
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-send': btn({}) });
    await sleep(20);
    expect(t.els.ropNight._html).toContain('Этот текст уйдёт клиенту (Аружан) в WhatsApp от имени салона. Отправить?');
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-send-no': btn({}) });
    expect(sends(t)).toEqual([]);
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-send': btn({}) });
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-send-yes': btn({}) });
    await sleep(50);
    expect(sends(t).map((c: any) => c.body)).toEqual([{ conversationId: 'c1', night: '2026-11-05', index: 0, text: null }]);
    const h = t.els.ropNight._html;
    expect(h).toContain('Отправлено клиенту ✓');
    expect(h.split('data-conv="c2"')[0]).not.toContain('js-nt-send"');
  });

  it('салон успел ответить (409) — кнопка пропадает, «Салон уже ответил в …»', async () => {
    const t = await openNight({ sendResult: { status: 409, body: { error: 'salon_replied', at: '2026-11-06T03:30:00Z' } } });
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-send': btn({}) });
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-send-yes': btn({}) });
    await sleep(50);
    const c1 = t.els.ropNight._html.split('data-conv="c2"')[0];
    expect(c1).toContain('Салон уже ответил в 08:30');
    expect(c1).not.toContain('js-nt-send"');
  });

  it('👍 — сразу POST; 👎 — поле комментария, POST с комментарием', async () => {
    const t = await openNight();
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-good': btn({}) });
    await sleep(50);
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-bad': btn({}) });
    expect(t.els.ropNight._html).toContain('Что не так или как надо было ответить');
    t.run('NT.fb["c1|2026-11-05|0"] = { text: "  не называть цену " }');
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-bad-save': btn({}) });
    await sleep(50);
    expect(t.calls.filter((c: any) => c.url.endsWith('/night/feedback')).map((c: any) => c.body)).toEqual([
      { conversationId: 'c1', night: '2026-11-05', index: 0, verdict: 'good', comment: null },
      { conversationId: 'c1', night: '2026-11-05', index: 0, verdict: 'bad', comment: 'не называть цену' },
    ]);
    expect(t.els.ropNight._html).toContain('Спасибо! Ассистент учтёт это со следующей ночи.');
  });

  it('«Изменить и отправить» уходит с текстом правки; шаг тура есть', async () => {
    const t = await openNight();
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-edit-open': btn({}) });
    t.run('NT.edit["c1|2026-11-05|0"] = "Добрый вечер! Airtouch от 59 990 ₸, мастер уточнит"');
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-edit-send': btn({}) });
    expect(t.els.ropNight._html).toContain('«Добрый вечер! Airtouch от 59 990 ₸, мастер уточнит»');
    clickIn(t.els, 'ropNight', { '.nt-rep': rep('c1'), '.js-nt-send-yes': btn({}) });
    await sleep(50);
    expect(sends(t).map((c: any) => c.body.text)).toEqual(['Добрый вечер! Airtouch от 59 990 ₸, мастер уточнит']);
    expect(t.run('TOUR_STEPS.some(function(s){ return s.nt; })')).toBe(true);
  });
});

describe('ночной ассистент, этап 2 (окошки)', () => {
  it('предложенные окошки под ответом и выбор клиента — сверху карточки', async () => {
    const night = JSON.parse(JSON.stringify(NIGHT));
    night.nights[0].dialogs[0].replies[0].offers = ['завтра, сб 07.11 11:00 · Жанар Ж (топ-мастер) · ЖК Nova'];
    night.nights[0].dialogs[0].choice = 'завтра, сб 07.11 11:00 · Жанар Ж (топ-мастер) · ЖК Nova';
    const t = await openRop({ night });
    t.run('ntSetTab("night")');
    await sleep(100);
    const h = t.els.ropNight._html;
    expect(h).toContain('Предложенные окошки (из Altegio)');
    expect(h).toContain('🔥 Клиент выбрал время:</b> завтра, сб 07.11 11:00');
    expect(h).toContain('подтвердите запись и отправьте ссылку на предоплату');
  });
});
