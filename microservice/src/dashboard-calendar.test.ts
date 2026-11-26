// Календарь периода (замечание владельца 23.10: «не могу выбирать диапазоны дат в самом календаре»).
//
// Причина на компьютере (поповер #dpop), воспроизведена в Playwright до правки: клик по дню зовёт
// pick() → render(), и render() пересоздаёт кнопки дней через innerHTML. Обработчик click на
// document получает событие уже С ОТСОЕДИНЁННЫМ e.target: dpop.contains(e.target) = false, поповер
// решает, что клик был снаружи, и закрывается. Итог: первый же клик по дню закрывает календарь,
// выбрать вторую дату нельзя.
//
// Тест исполняет САМ код календаря из Index.html (точка правды рендера) над минимальным DOM, где
// всплытие события и отсоединение узлов при замене innerHTML устроены, как в браузере: путь
// события фиксируется в момент отправки, contains() идёт по текущему родителю. Один и тот же
// сценарий гоняется на поповере (компьютер) и на листе (телефон).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

/** Код календаря: от комментария «Период: фирменный календарь» до закрывающей `})();` в первой колонке. */
const CAL_SRC = INDEX.match(/\/\/ ── Период: фирменный календарь диапазона[\s\S]*?\n\}\)\(\);/)?.[0] ?? '';
/** Однострочные помощники дат из Index.html — берём настоящие, а не копии. */
const dzHelper = (name: string) => INDEX.match(new RegExp(`^function ${name}\\(.*$`, 'm'))?.[0] ?? '';

type Fn = (e: any) => void;

class Node_ {
  parent: Node_ | null = null;
  kids: Node_[] = [];
  ls: Record<string, Fn[]> = {};
  attrs: Record<string, string> = {};
  cls = new Set<string>();
  hidden = false;
  disabled = false;
  value = '';
  textContent = '';
  offsetWidth = 600;
  constructor(public id = '', classes = '') { classes.split(' ').filter(Boolean).forEach((c) => this.cls.add(c)); }
  add(n: Node_) { n.parent = this; this.kids.push(n); return n; }
  classList = {
    add: (c: string) => this.cls.add(c), remove: (c: string) => this.cls.delete(c),
    contains: (c: string) => this.cls.has(c), toggle: () => {},
  };
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  addEventListener(t: string, fn: Fn) { (this.ls[t] ||= []).push(fn); }
  dispatchEvent(ev: any) { (this.ls[ev.type] || []).forEach((fn) => fn(ev)); return true; }
  focus() {}
  getBoundingClientRect() { return { left: 0, right: 100, top: 0, bottom: 0 }; }
  contains(n: Node_ | null) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  /** Простой селектор: .класс[атрибут][атрибут="значение"]:not([disabled]) — ровно то, что нужно календарю. */
  is(sel: string) {
    const rest = sel.replace(/:not\(\[disabled\]\)/, '');
    if (rest !== sel && this.disabled) return false;
    for (const m of rest.matchAll(/\.([\w-]+)/g)) if (!this.cls.has(m[1])) return false;
    for (const m of rest.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      const v = this.attrs[m[1]];
      if (v === undefined || (m[2] !== undefined && v !== m[2])) return false;
    }
    return true;
  }
  closest(sel: string): Node_ | null { for (let x: Node_ | null = this; x; x = x.parent) if (x.is(sel)) return x; return null; }
  querySelector(sel: string): Node_ | null {
    for (const k of this.kids) { if (k.is(sel)) return k; const d = k.querySelector(sel); if (d) return d; }
    return null;
  }
  /** Замена содержимого: старые узлы отсоединяются (parent = null), как в браузере. */
  set innerHTML(html: string) {
    this.kids.forEach((k) => { k.parent = null; });
    this.kids = [];
    for (const m of html.matchAll(/<(button|span)\s([^>]*?)>/g)) {
      const n = new Node_();
      const cl = m[2].match(/class="([^"]*)"/)?.[1] ?? '';
      cl.split(' ').filter(Boolean).forEach((c) => n.cls.add(c));
      for (const a of m[2].matchAll(/([\w-]+)="([^"]*)"/g)) n.attrs[a[1]] = a[2];
      if (/\sdisabled(\s|$)/.test(m[2])) n.disabled = true;
      this.add(n);
    }
  }
}

/** Страница: поле, поповер/лист с настоящей структурой (навигация, .cal-wrap, подвал). */
function mount(mobile: boolean, dataSince?: string) {
  const doc = new Node_('document');
  const byId: Record<string, Node_> = {};
  const reg = (n: Node_) => { byId[n.id] = n; return n; };
  const F = reg(new Node_('from')), T = reg(new Node_('to'));
  F.value = '2026-09-23'; T.value = '2026-10-23';
  const btn = reg(new Node_('rangebtn'));
  const box = (id: string) => {
    const b = reg(new Node_(id));
    b.add(new Node_('', 'cal-nav')).setAttribute('data-nav', '-1');
    b.add(new Node_('', 'cal-nav')).setAttribute('data-nav', '1');
    b.add(new Node_('', 'cal-wrap'));
    b.add(new Node_('', 'cal-st'));
    const cancel = b.add(new Node_('', 'cal-btn')); cancel.setAttribute('data-act', 'cancel');
    const ok = b.add(new Node_('', 'cal-btn ok')); ok.setAttribute('data-act', 'apply'); ok.disabled = true;
    return b;
  };
  const dpop = box('dpop'), ssheet = box('dsheet');
  dpop.hidden = true;
  const sroot = reg(new Node_('dsheet-root'));
  reg(new Node_('dsheet-scrim'));
  const events: string[] = [];
  const labels: string[] = [];
  const names = ['almatyYmd', 'dzIsMobile', 'dzP2', 'dzParse', 'dzFmt', 'dzIso', 'L', 'UI', 'esc', 'dzSyncRangeLabel', 'dzTrap', 'Event', 'document', 'window', 'DATA_SINCE'];
  const helpers = ['dzP2', 'dzParse', 'dzFmt', 'dzIso'].map(dzHelper).join('\n');
  const body = `${helpers}\n${CAL_SRC}`;
  const document_ = {
    getElementById: (id: string) => byId[id] || null,
    addEventListener: (t: string, fn: Fn) => doc.addEventListener(t, fn),
  };
  // подпись под сеткой — настоящий текст словаря из Index.html, а не копия в тесте
  const uiText = (k: string) => ({ ru: INDEX.match(new RegExp(`^  ${k}:\\{kk:'[^']*', ru:'([^']*)'\\}`, 'm'))?.[1] ?? `нет ключа ${k}` });
  const UI = { cal_pick_end: uiText('cal_pick_end'), cal_wd: { ru: ['ПН', 'ВТ', 'СР', 'ЧТ', 'ПТ', 'СБ', 'ВС'] }, cal_m: { ru: ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'] } };
  const win = { innerWidth: mobile ? 390 : 1440 };
  // dzP2/dzParse/dzIso объявлены внутри тела (из Index.html), поэтому передаём в параметры только остальное
  const params = names.filter((n) => !['dzP2', 'dzParse', 'dzFmt', 'dzIso'].includes(n));
  const args: Record<string, unknown> = {
    almatyYmd: () => '2026-10-23', dzIsMobile: () => mobile,
    L: (x: any) => x.ru, UI, esc: (s: string) => s,
    dzSyncRangeLabel: () => { labels.push(`${F.value}|${T.value}`); }, dzTrap: () => {},
    Event: function (this: any, type: string) { this.type = type; }, document: document_, window: win,
    DATA_SINCE: dataSince ?? null,
  };
  T.addEventListener('change', () => events.push('change'));
  // eslint-disable-next-line no-new-func
  new Function(...params, body)(...params.map((p) => args[p]));
  const ev = (type: string, target: Node_) => {
    const path: Node_[] = [];
    for (let n: Node_ | null = target; n; n = n.parent) path.push(n);   // путь фиксируется ДО обработчиков
    path.push(doc);
    let stopped = false;
    const e: any = { type, target, composedPath: () => path.slice(), stopPropagation() { stopped = true; }, preventDefault() {} };
    for (const n of path) { (n.ls[type] || []).forEach((fn) => fn(e)); if (stopped) break; }
  };
  const open = mobile ? ssheet : dpop;
  return {
    F, T, btn, open, events, labels, sroot,
    click: (n: Node_) => ev('click', n),
    day: (d: string) => open.querySelector(`[data-d="${d}"]:not([disabled])`)!,
    ok: () => open.querySelector('.cal-btn.ok')!,
    isOpen: () => (mobile ? sroot.cls.has('open') : !dpop.hidden),
  };
}

describe('календарь периода: код найден в Index.html', () => {
  it('исходник календаря и помощники дат на месте (тест не пустой)', () => {
    expect(CAL_SRC.length).toBeGreaterThan(2000);
    expect(CAL_SRC).toContain('function pick(');
    expect(dzHelper('dzParse')).toContain('function dzParse(');
  });
});

describe.each([
  ['компьютер: поповер', false],
  ['телефон: нижний лист', true],
])('календарь: диапазон выбирается двумя нажатиями (%s)', (_name, mobile) => {
  it('первое нажатие по дню НЕ закрывает календарь, второе даёт диапазон, «Применить» ставит период', () => {
    const p = mount(mobile);
    p.click(p.btn);
    expect(p.isOpen(), 'календарь открылся').toBe(true);

    p.click(p.day('2026-09-05'));
    expect(p.isOpen(), 'после первого дня календарь остался открытым').toBe(true);
    expect(p.btn.getAttribute('aria-expanded')).toBe('true');
    expect(p.ok().disabled, 'пока нет второй даты, «Применить» недоступна').toBe(true);

    p.click(p.day('2026-09-12'));
    expect(p.isOpen(), 'после второго дня календарь остался открытым').toBe(true);
    expect(p.ok().disabled, 'обе даты выбраны, «Применить» доступна').toBe(false);
    expect(p.day('2026-09-05').cls.has('end')).toBe(true);
    expect(p.day('2026-09-08').cls.has('mid')).toBe(true);
    expect(p.day('2026-09-12').cls.has('end')).toBe(true);

    p.click(p.ok());
    expect(p.F.value).toBe('2026-09-05');
    expect(p.T.value).toBe('2026-09-12');
    expect(p.events, 'период применён одним change').toEqual(['change']);
    expect(p.isOpen(), 'после «Применить» календарь закрыт').toBe(false);
  });

  it('нажатие вне календаря закрывает поповер, а на листе не трогает его', () => {
    const p = mount(mobile);
    p.click(p.btn);
    p.click(new Node_('снаружи'));
    // на листе закрывает скрим и «Отмена»; поповер закрывается кликом мимо
    expect(p.isOpen()).toBe(mobile);
  });

  it('подсказка под сеткой: после первого дня просит последний, после второго показывает диапазон', () => {
    const p = mount(mobile);
    p.click(p.btn);
    const st = () => p.open.querySelector('.cal-st')!.textContent;
    expect(st(), 'период уже задан: подсказка показывает его').toBe('23.09.2026 – 23.10.2026');
    p.click(p.day('2026-09-05'));
    expect(st()).toBe('Выберите последний день');
    p.click(p.day('2026-09-12'));
    expect(st()).toBe('05.09.2026 – 12.09.2026');
  });
});

// Дни раньше начала данных клиента не выбираются, и назад за этот месяц календарь не листает
// (решение владельца 28.10.2026). Стрелка «назад» на этом месяце неактивна, а не молча глохнет.
describe.each([
  ['компьютер: поповер', false],
  ['телефон: нижний лист', true],
])('календарь: не раньше начала данных (%s)', (_name, mobile) => {
  it('дни до dataSince заблокированы, «назад» на месяце начала неактивна и не листает', () => {
    const p = mount(mobile, '2026-10-10');
    p.F.value = '2026-10-12';
    p.click(p.btn);
    expect(p.day('2026-10-09'), 'день до начала данных не выбрать').toBeNull();
    expect(p.day('2026-10-10')).not.toBeNull();
    const prev = p.open.querySelector('.cal-nav[data-nav="-1"]')!;
    expect(prev.disabled, 'на месяце начала данных стрелка «назад» неактивна').toBe(true);
    p.click(prev);
    expect(p.open.querySelector('[data-d="2026-09-30"]'), 'сентябрь не открылся').toBeNull();
    p.click(p.open.querySelector('.cal-nav[data-nav="1"]')!);
    expect(prev.disabled, 'с ноября назад листать можно').toBe(false);
  });

  it('без dataSince «назад» всегда активна', () => {
    const p = mount(mobile);
    p.click(p.btn);
    expect(p.open.querySelector('.cal-nav[data-nav="-1"]')!.disabled).toBe(false);
  });
});
