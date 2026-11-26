// Причины отказа CRM на «Кампаниях» (renderLossReasons из Index.html): карточка со строкой на причину
// (название, количество, доля полосой). Исполняем функцию над фейковым DOM, а не ищем строку в исходнике:
// текстовая проверка переживает вырезание кода (мутационный аудит это ловил). Ключевое поведение:
//   - пусто (поле причины не настроено / нет провалов) → карточка СКРЫТА целиком, а не «0 причин»;
//   - причина ОДНА (100%, amoCRM без справочника причин) → карточки нет: разбивать нечего;
//   - есть причины → строки с count и % ОТ ПРОВАЛОВ (структура провала), Σ долей ровно 100;
//   - причин много → шесть первых и «Остальные», Σ количеств та же;
//   - причины считаются по видимым строкам (фильтр кампаний), без разбивки на строках → ответ сервера.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

/** Полное объявление функции `function name(param){...}` — для инъекции в scope харнесса. */
function fnOf(name: string, param = 'CR'): string {
  const m = INDEX.match(new RegExp(`(function ${name}\\(${param}\\)\\{\\n[\\s\\S]*?\\n\\})`));
  if (!m) throw new Error(`в Index.html не найдена ${name} — тест устарел вместе с кодом`);
  return m[1];
}

function bodyOf(name: string): string {
  const m = INDEX.match(new RegExp(`function ${name}\\(CR\\)\\{\\n([\\s\\S]*?)\\n\\}`));
  if (!m) throw new Error(`в Index.html не найдена ${name} — тест устарел вместе с кодом`);
  return m[1];
}

/** Прогоняет renderLossReasons(CR) над фейковыми #lossreasons/#lossN/#lossRows.
 *  rows — что вернёт visibleRows() (видимые строки таблицы с их lost_reasons). Пусто → блок
 *  падает на CR.lostReasons (разбивка сервера). crm: false — тенант Altegio. */
function run(CR: any, rows: any[] = [], crm = true) {
  const sec: any = { hidden: false };
  const n: any = { textContent: '' };
  const list: any = { innerHTML: '' };
  const document = {
    getElementById: (id: string) => ({ lossreasons: sec, lossN: n, lossRows: list } as any)[id] || {},
  };
  const helpers = `
    const esc = (s) => String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'}[c]));
    const L = (x) => (x && typeof x === 'object' ? x.ru : x);
    const fmt = (v) => Math.round(Number(v) || 0).toLocaleString('ru-RU');
    const UI = {
      crm_loss_rest: { ru: 'Остальные причины ({k})' }, crm_loss_n: { ru: 'Отказов: {n}' }, br_of: { ru: '{a} из {b}' },
    };
    const crmOn = () => ${crm};
  `;
  // aggLossReasons и crmPctSplit — те же функции из Index.html; visibleRows подставляем стабом.
  // eslint-disable-next-line no-new-func
  new Function('document', 'CR', 'visibleRows',
    `${helpers}\n${fnOf('crmPctSplit', 'weights')}\n${fnOf('aggLossReasons')}\nconst CRM_LOSS_MAX = 7;\n${bodyOf('renderLossReasons')}`)(document, CR, () => rows);
  return { sec, n, list, html: list.innerHTML as string };
}

const pctsOf = (html: string) => [...html.matchAll(/<span class="sub">(\d+)%<\/span>/g)].map((m) => Number(m[1]));
const countsOf = (html: string) => [...html.matchAll(/<span class="num">([\d\s ]+)<\/span>/g)].map((m) => Number(m[1].replace(/\D/g, '')));

describe('renderLossReasons: причины отказа CRM', () => {
  it('поле причины не настроено (пусто) → карточка скрыта, а не «0»', () => {
    expect(run({ lostReasons: [] }).sec.hidden).toBe(true);
    expect(run({}).sec.hidden).toBe(true);
  });

  it('у Altegio карточки нет, даже если причины пришли', () => {
    expect(run({ lostReasons: [{ name: 'a', count: 3, share: 0.75 }, { name: 'b', count: 1, share: 0.25 }] }, [], false).sec.hidden).toBe(true);
  });

  it('причина одна и это 100% (amoCRM без справочника причин) → карточки нет', () => {
    const r = run({ lostReasons: [{ name: 'Закрыто и не реализовано', count: 39, share: 1 }] });
    expect(r.sec.hidden).toBe(true);
    expect(r.html).toBe('');
  });

  it('есть причины → показаны все, с количеством; заголовок несёт сумму провалов', () => {
    const r = run({ lostReasons: [{ name: 'не отвечает', count: 87, share: 0.58 }, { name: 'СПАМ', count: 61, share: 0.4067 }, { name: 'дубль', count: 2, share: 0.0133 }] });
    expect(r.sec.hidden).toBe(false);
    for (const t of ['не отвечает', 'СПАМ', 'дубль']) expect(r.html).toContain(t);
    expect(countsOf(r.html)).toEqual([87, 61, 2]);
    expect(r.n.textContent).toBe('Отказов: 150');
  });

  it('доля берётся из ответа сервера и считается ОТ ПРОВАЛОВ; Σ долей ровно 100', () => {
    // 3 причины по трети: независимое округление дало бы 33+33+33 = 99
    const r = run({ lostReasons: [{ name: 'a', count: 1, share: 0.3334 }, { name: 'b', count: 1, share: 0.3333 }, { name: 'c', count: 1, share: 0.3333 }] });
    const p = pctsOf(r.html);
    expect(p.reduce((s, x) => s + x, 0)).toBe(100);
    expect(p).toEqual([34, 33, 33]);
    // полоса — та же доля
    expect([...r.html.matchAll(/class="br-fill" style="width:(\d+)%"/g)].map((m) => Number(m[1]))).toEqual(p);
    // 87 из 150 = 58%: от провалов, а не от каких-то «всех заявок»
    expect(pctsOf(run({ lostReasons: [{ name: 'x', count: 87, share: 0.58 }, { name: 'y', count: 63, share: 0.42 }] }).html)).toEqual([58, 42]);
  });

  it('в строке нет доли → считаем от количества', () => {
    expect(pctsOf(run({ lostReasons: [{ name: 'a', count: 3 }, { name: 'b', count: 1 }] }).html)).toEqual([75, 25]);
  });

  it('причин больше семи → шесть первых и «Остальные причины (k)», Σ количеств не потеряна', () => {
    const lostReasons = Array.from({ length: 9 }, (_, i) => ({ name: 'p' + (i + 1), count: 10 - i, share: (10 - i) / 54 }));   // 10+9+…+2 = 54
    const r = run({ lostReasons });
    expect(r.html).toContain('Остальные причины (3)');
    expect(r.html).not.toContain('p7');
    const c = countsOf(r.html);
    expect(c.length).toBe(7);
    expect(c.reduce((s, x) => s + x, 0)).toBe(54);
    expect(pctsOf(r.html).reduce((s, x) => s + x, 0)).toBe(100);
  });

  it('семь причин показываются все, без «Остальные»', () => {
    const lostReasons = Array.from({ length: 7 }, (_, i) => ({ name: 'p' + (i + 1), count: 7 - i }));
    const r = run({ lostReasons });
    expect(r.html).not.toContain('Остальные');
    expect(countsOf(r.html).length).toBe(7);
  });

  it('название причины экранируется', () => {
    const r = run({ lostReasons: [{ name: '<b>x</b>', count: 2, share: 0.5 }, { name: 'y', count: 2, share: 0.5 }] });
    expect(r.html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(r.html).not.toContain('<b>x</b>');
  });

  // Причины считаются ОТ ВИДИМЫХ СТРОК (какая причина у какого креатива), с учётом активного фильтра
  // кампаний/источника. lost_reasons на строках > ответ сервера CR.lostReasons.
  it('есть lost_reasons на видимых строках → агрегат по ним, а не по CR.lostReasons', () => {
    const rows = [
      { lost_reasons: { 'не отвечает': 5, 'дорого': 2 } },
      { lost_reasons: { 'не отвечает': 3 } },
      { lost_reasons: null }, // строка без провалов не мешает
    ];
    // CR.lostReasons намеренно другой: не должен использоваться, раз есть данные на строках.
    const r = run({ lostReasons: [{ name: 'СПАМ', count: 99, share: 0.5 }, { name: 'ещё', count: 99, share: 0.5 }] }, rows);
    expect(r.html).toContain('не отвечает');
    expect(r.html).toContain('дорого');
    expect(r.html).not.toContain('СПАМ');
    expect(r.n.textContent).toBe('Отказов: 10');
    expect(pctsOf(r.html)).toEqual([80, 20]);
  });

  it('на видимых строках нет lost_reasons → ответ сервера целиком', () => {
    const r = run({ lostReasons: [{ name: 'дубль', count: 4, share: 0.5 }, { name: 'спам', count: 4, share: 0.5 }] }, [{ lost_reasons: {} }, {}]);
    expect(r.sec.hidden).toBe(false);
    expect(r.html).toContain('дубль');
    expect(r.n.textContent).toBe('Отказов: 8');
  });
});
