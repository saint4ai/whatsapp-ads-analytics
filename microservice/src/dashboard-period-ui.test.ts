// Три дефекта одной панели периода, найденные UX-ревью:
//   Д9 — выбранный пресет ничем не отличался от остальных (правила .chip.on в CSS не было вовсе),
//        и за какой период цифры — приходилось вычитывать из двух полей дат;
//   Д7 — чипы были <span> с tabIndex=-1: период нельзя выбрать с клавиатуры (WCAG 2.1.1, уровень A);
//   Д6 — .tbl-wrap без max-height, из-за чего sticky-шапка таблицы уезжала при скролле.
//
// Разметку и CSS исполнить нельзя, поэтому проверяем их РАЗБОРОМ конкретного блока, а не поиском
// подстроки по файлу: совпадение внутри комментария такую проверку не проходит.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

/** Тело CSS-правила по селектору, с вырезанными комментариями — чтобы `/* max-height *\/` не считался. */
function cssRule(selector: string): string {
  const css = INDEX.replace(/\/\*[\s\S]*?\*\//g, '');
  const m = css.match(new RegExp(`(^|[},])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'm'));
  if (!m) throw new Error(`в Index.html нет CSS-правила ${selector} — тест устарел вместе с кодом`);
  return m[2];
}

describe('панель периода — видно, что выбрано, и доступно с клавиатуры', () => {
  const periods = INDEX.match(/<div class="chips" id="periods">([\s\S]*?)<\/div>/)?.[1] ?? '';

  it('пресеты — кнопки, а не span: иначе период не выбрать с клавиатуры', () => {
    expect(periods, 'блок #periods не найден').toBeTruthy();
    const buttons = periods.match(/<button[^>]*class="chip"/g) || [];
    expect(buttons).toHaveLength(5);
    expect(periods).not.toMatch(/<span[^>]*class="chip"/); // ни одного старого span не осталось
  });

  it('у выбранного чипа есть собственный вид — правило .chip.on существует', () => {
    const on = cssRule('.chip.on');
    // Отличие должно быть НЕ только цветом текста (WCAG 1.4.1 — цвет не единственный признак).
    expect(on).toMatch(/background/);
    expect(on).toMatch(/border-color|font-weight/);
  });

  it('шапка таблицы может залипнуть: у обёртки есть ограничение высоты', () => {
    const wrap = cssRule('.tbl-wrap');
    expect(wrap, 'без max-height обёртка не скроллится и sticky не работает').toMatch(/max-height\s*:/);
    expect(wrap).toMatch(/overflow\s*:\s*auto/);
    // thead обязан оставаться sticky — вторая половина механизма.
    expect(cssRule('thead th')).toMatch(/position\s*:\s*sticky/);
  });
});

describe('markPeriod — подсветка активного пресета', () => {
  /** Исполняем markPeriod из Index.html над фейковыми чипами. */
  function run(d: unknown) {
    const m = INDEX.match(/function markPeriod\(d\)\{([\s\S]*?)\n\}/);
    if (!m) throw new Error('в Index.html не найдена markPeriod — тест устарел вместе с кодом');
    const chips = ['0', '1', '7', '30', 'month'].map((v) => {
      const classes = new Set<string>();
      const attrs: Record<string, string> = {};
      return {
        dataset: { d: v },
        classList: {
          toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, val: string) => { attrs[k] = val; },
        _attrs: attrs,
      };
    });
    const document = { querySelectorAll: () => chips };
    // eslint-disable-next-line no-new-func
    new Function('document', 'd', m[1])(document, d);
    return chips;
  }

  it('подсвечен ровно один пресет — выбранный', () => {
    const chips = run('7');
    expect(chips.filter((c) => c.classList.contains('on')).map((c) => c.dataset.d)).toEqual(['7']);
  });

  it('пресет «месяц» матчится по строке, а не по числу', () => {
    expect(run('month').find((c) => c.dataset.d === 'month')!.classList.contains('on')).toBe(true);
  });

  it('число и строка — одно и то же: setRange(30) на старте подсвечивает «30 дней»', () => {
    expect(run(30).find((c) => c.dataset.d === '30')!.classList.contains('on')).toBe(true);
  });

  it('даты введены руками — не подсвечен ни один, а не «остался прошлый»', () => {
    const chips = run(null);
    expect(chips.filter((c) => c.classList.contains('on'))).toHaveLength(0);
    expect(chips.every((c) => c._attrs['aria-pressed'] === 'false')).toBe(true);
  });

  it('состояние переключателя объявлено для скринридера', () => {
    const chips = run('0');
    expect(chips.find((c) => c.dataset.d === '0')!._attrs['aria-pressed']).toBe('true');
    expect(chips.find((c) => c.dataset.d === '7')!._attrs['aria-pressed']).toBe('false');
  });
});

// Активный фильтр кампаний не выглядит фильтром: единственный признак — подпись «2 из 3» внутри
// ЗАКРЫТОЙ выпадашки, а KPI читаются как полная картина периода. Опаснее всего то, что ТРАТЫ при
// этом не меняются (у строк-остатков расхода нет), поэтому отфильтрованный экран остаётся цельным
// и правдоподобным. Теперь фильтр объявляет себя рядом с цифрами и называет свою цену: сколько
// заявок скрыто, плюс выход одним кликом.
//
// ИСТОРИЯ. Изначально это чинилось как объяснение «нестабильности» из UX-ревью (три рендера одного
// периода: 150 заявок, потом 43, потом 43). Объяснение оказалось НЕВЕРНЫМ: на живом проде при
// выключенном фильтре то же окно 21.06–21.07 даёт 46 заявок и «без метки» = 0. Настоящая причина
// той «нестабильности» — граница деплоя: коммит fc96d92 «убрана строка Без метки» вышел 21.07 в
// 21:22, ровно между замерами ревью в 21:25 и 21:34. Показание «150 · без метки 107» — старая
// сборка, «43 · 0» — уже корректное поведение. Сам маркер фильтра остаётся полезным по своей
// причине, но приписывать ему тот случай нельзя.
describe('активный фильтр кампаний виден рядом с цифрами', () => {
  function render(campOff: string[], rowsShown: number, crmTotal: number) {
    const m = INDEX.match(/function renderCampFilterWarn\(CR\)\{([\s\S]*?)\n\}/);
    if (!m) throw new Error('в Index.html не найдена renderCampFilterWarn — тест устарел вместе с кодом');
    const el: any = { innerHTML: '', style: { display: 'none' } };
    const sandbox = {
      CAMP_OFF: new Set(campOff),
      visibleRows: () => [{ crm_leads: rowsShown }],
      L: (x: any) => (x && typeof x === 'object' ? x.ru : x),
      document: { getElementById: (id: string) => (id === 'campwarn' ? el : null) },
      buildCampFilter() {}, render() {},
    };
    // eslint-disable-next-line no-new-func
    new Function('sandbox', 'CR', `with(sandbox){ ${m[1]} }`)(sandbox, { total: crmTotal });
    return el;
  }

  it('фильтра нет — предупреждения нет', () => {
    expect(render([], 150, 150).style.display).toBe('none');
  });

  it('фильтр включён — сказано прямо и названо, сколько заявок скрыто', () => {
    const el = render(['__other__'], 43, 150);
    expect(el.style.display).toBe('');
    expect(el.innerHTML).toMatch(/фильтр кампаний/i);
    expect(el.innerHTML).toContain('107'); // 150 − 43, живой случай Радара
  });

  it('скрытых заявок нет (отфильтрованы пустые кампании) — цифру не выдумываем', () => {
    const el = render(['Пустая'], 150, 150);
    expect(el.style.display).toBe('');
    expect(el.innerHTML).not.toMatch(/скрыто заявок/);
  });

  it('есть выход одним кликом — иначе предупреждение только пугает', () => {
    expect(render(['__other__'], 43, 150).innerHTML).toMatch(/id="campwarnall"/);
  });
});
