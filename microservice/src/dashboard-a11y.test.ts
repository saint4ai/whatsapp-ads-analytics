// Доводка до продакшн-реди по остатку находок UX-ревью:
//   Д7  — в Tab-порядке внутри таблицы не было НИ ОДНОГО элемента: раскрытие строк, сортировка и
//         просмотр креатива работали только мышью (WCAG 2.1.1, уровень A — блокер закупки);
//   Д11 — ни одной live-области на странице: при загрузке 60-90 с скринридер молчал (WCAG 4.1.3);
//   Д13 — казахская подсказка «Продажи» описывала ДРУГУЮ модель атрибуции, чем русская;
//   Д14 — в одной колонке «31.35» и «101», плюс разделитель тысяч en-US против ru-RU;
//   Д16 — контраст ниже AA в двух местах, причём подсвеченное читалось хуже обычного;
//   Д17 — неподключённый источник показывал «Нет данных за период» — неверный диагноз;
//   Д18 — период не переживал F5 и не передавался ссылкой.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

/** Тело функции из Index.html по имени. Сначала пробуем ОДНОСТРОЧНУЮ запись: для неё шаблон
 *  многострочной хватает `\n}` уже следующей функции и склеивает несколько тел в одно. */
function body(name: string, args = ''): string {
  const one = INDEX.match(new RegExp(`function ${name}\\(${args}\\)\\{ (.*?) \\}\\n`));
  const many = INDEX.match(new RegExp(`function ${name}\\(${args}\\)\\{\\n([\\s\\S]*?)\\n\\}`));
  const b = one?.[1] ?? many?.[1];
  if (b == null) throw new Error(`в Index.html не найдена ${name} — тест устарел вместе с кодом`);
  return b;
}

/** Контраст по WCAG 2.x. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const n = hex.replace('#', '');
    const [r, g, b2] = [0, 2, 4].map((i) => {
      const v = parseInt(n.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b2;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Значение свойства из CSS-правила (комментарии вырезаны, чтобы не считались за код). */
function cssProp(selector: string, prop: string): string | null {
  const css = INDEX.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = css.match(new RegExp(`(^|[},])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'm'));
  if (!rule) throw new Error(`нет правила ${selector} — тест устарел вместе с кодом`);
  const m = rule[2].match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`));
  return m ? m[1].trim() : null;
}

describe('Д7 — таблица работает с клавиатуры, а не только мышью', () => {
  it('ячейка раскрытия объявлена кнопкой и достижима табом', () => {
    // Ищем в исходнике сборку атрибутов строки — она одна.
    const m = INDEX.match(/const expAttrs = key \? ([^;]+);/);
    expect(m, 'атрибуты ячейки раскрытия не найдены').toBeTruthy();
    const attrs = m![1];
    expect(attrs).toMatch(/role="button"/);
    expect(attrs).toMatch(/tabindex="0"/);
    expect(attrs).toMatch(/aria-expanded="/);
  });

  it('состояние узла объявляется корректно, а не константой', () => {
    const m = INDEX.match(/const expAttrs = key \? ([^;]+);/)![1];
    expect(m).toContain('expanded?');   // зависит от реального состояния узла
  });

  it('миниатюра креатива — кнопка с доступным именем', () => {
    // Выражение склеено из кусков через +, поэтому берём его целиком до закрывающей ветки тернарника.
    const m = INDEX.match(/const thumb = isAdCr[\s\S]*?: '';/);
    expect(m, 'разметка миниатюры не найдена').toBeTruthy();
    expect(m![0]).toMatch(/role="button"/);
    expect(m![0]).toMatch(/tabindex="0"/);
    expect(m![0]).toMatch(/aria-label=/);
  });

  it('заголовок сортировки достижим табом и сообщает направление', () => {
    const m = INDEX.match(/return '<th class="sortable'[^;]+;/);
    expect(m, 'разметка заголовка не найдена').toBeTruthy();
    expect(m![0]).toMatch(/tabindex="0"/);
    expect(m![0]).toMatch(/aria-sort="/);
    // Направление должно вычисляться, а не быть зашитым.
    expect(INDEX).toMatch(/ariaSort = on \?/);
  });

  it('Enter и Space обрабатываются ОДНИМ делегатом с мышью, а не копией логики', () => {
    const kd = INDEX.match(/body'\)\.addEventListener\('keydown', function\(e\)\{([\s\S]*?)\n\}\);/);
    expect(kd, 'клавиатурный делегат не найден').toBeTruthy();
    expect(kd![1]).toMatch(/e\.key!=='Enter' && e\.key!==' '/);
    expect(kd![1]).toContain('expandDelegate(e)');      // тот же обработчик, что у клика
    expect(kd![1]).toMatch(/preventDefault/);           // пробел не должен скроллить страницу
  });

  it('фокус возвращается на место после перерисовки', () => {
    // Раскрытие перерисовывает тело таблицы; без возврата фокус улетает в начало страницы.
    expect(INDEX).toMatch(/EXP_FOCUS/);
    expect(INDEX).toMatch(/SORT\.focus/);
  });

  // Проверка в браузере поймала то, что атрибуты не ловят: data-exp висит и на <tr> (мышиная цель
  // во всю ширину), поэтому селектор без тега находил СТРОКУ — а она не фокусируема, и фокус молча
  // никуда не вставал. Атрибуты при этом были на месте, тест «EXP_FOCUS существует» проходил.
  it('фокус ищется по ЯЧЕЙКЕ, а не по строке — иначе не встанет никуда', () => {
    const m = INDEX.match(/const back = body\.querySelector\(([^)]+)\)/);
    expect(m, 'восстановление фокуса не найдено').toBeTruthy();
    expect(m![1]).toContain("'td[data-exp=");
  });

  it('у фокуса есть видимый контур — tabindex сам по себе доступности не даёт', () => {
    const css = INDEX.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/:focus-visible\{[^}]*outline:/);
    // Селекторы передаём КАК ЕСТЬ — экранирует их сам вызов, иначе получается двойное экранирование.
    for (const sel of ['.chip:focus-visible', '.crthumb:focus-visible', 'thead th.sortable:focus-visible', 'tbody td[data-exp]:focus-visible']) {
      expect(css, `нет видимого фокуса для ${sel}`).toContain(sel);
    }
  });
});

describe('Д11 — ход загрузки слышен, а не только виден', () => {
  it('на странице есть live-область', () => {
    expect(INDEX).toMatch(/id="srstatus"[^>]*role="status"[^>]*aria-live="polite"/);
  });

  it('о начале и о завершении сообщается', () => {
    expect(body('load')).toContain('srSay(L(UI.loading))');
    expect(INDEX).toContain('srSay(L(UI.sr_loaded)');
  });

  it('повторное одинаковое сообщение всё равно прозвучит', () => {
    // Многие читалки молчат, если textContent не изменился — гасим перед присваиванием.
    const s = body('srSay', 'msg');
    expect(s).toMatch(/textContent = ''/);
    expect(s).toMatch(/setTimeout/);
  });
});

describe('Д13 — обе языковые версии говорят одно и то же', () => {
  it('казахская подсказка «Продажи» больше не описывает другую модель атрибуции', () => {
    const m = INDEX.match(/sales:\s*\{lab:\{kk:'Сатылымдар'[\s\S]*?\},\s*f:/);
    expect(m, 'метрика sales не найдена').toBeTruthy();
    const kk = m![0].match(/hint:\{kk:'([^']+)'/)![1];
    // Раньше здесь было «жабылу күні бойынша» (по дате закрытия) — для Bitrix это неверно.
    expect(kk).toContain('Bitrix24');
    expect(kk).toContain('лид келген күні');   // по дате прихода лида — как в русской версии
    expect(kk).toContain('amoCRM');
  });

  it('сноска о курсе переводится, а не висит по-казахски при русском UI', () => {
    expect(INDEX).toMatch(/id="ratenote"[^>]*data-i18n="ratenote_init"/);
    expect(INDEX).toMatch(/ratenote_init:\{kk:'[^']+',\s*\n?\s*ru:'[^']+'\}/);
  });
});

describe('Д14 — числа в колонке выровнены по формату', () => {
  const usdRaw = new Function('u', body('usdRaw', 'u')) as (u: number) => string;

  it('точность одна на всю колонку — нет разрыва на пороге 100', () => {
    expect(usdRaw(31.35)).toMatch(/,35$/);
    expect(usdRaw(101)).toMatch(/,00$/);   // раньше здесь было «101» без дробной части
  });

  it('разделитель тысяч тот же, что у тенге (ru-RU), а не en-US', () => {
    const s = usdRaw(1234.5);
    expect(s).not.toContain('1,234');       // не en-US «1,234.50»
    expect(s).not.toContain('.');           // дробная часть — через запятую, как в тенге
    expect(s.replace(/\s/g, '')).toBe('1234,50'); // тысячи — пробелом (в ru-RU он неразрывный)
  });

  it('ноль форматируется так же, без спецслучая', () => {
    expect(usdRaw(0)).toMatch(/0,00$/);
  });
});

describe('Д16 — подсвеченное читается не хуже обычного', () => {
  it('заголовок активной сортировки проходит AA и не уступает соседним', () => {
    const sorted = cssProp('thead th.sorted', 'color')!;
    const bg = cssProp('thead th.sorted', 'background')!;
    const обычный = contrast('#505b58', '#f0f4f2');     // цвет и фон неподсвеченного заголовка
    const активный = contrast(sorted, bg);
    expect(активный).toBeGreaterThanOrEqual(4.5);
    expect(активный, 'подсвеченная колонка читается хуже неподсвеченных').toBeGreaterThanOrEqual(обычный);
  });

  it('бейдж «Не активна» проходит AA', () => {
    const c = contrast(cssProp('.st-off', 'color')!, cssProp('.st-off', 'background')!);
    expect(c).toBeGreaterThanOrEqual(4.5);
  });
});

describe('Д15/Д20 — заморозка и ховер не обещают лишнего', () => {
  it('заголовок секции на всю ширину не примерзает и не обрезается', () => {
    const css = INDEX.replace(/\/\*[\s\S]*?\*\//g, '');
    // Заморозка адресована только настоящей первой колонке.
    expect(css).toMatch(/tbody td:first-child:not\(\[colspan\]\)\{[^}]*position:sticky/);
    // У colspan-ячейки sticky быть не должно.
    const colspanRule = css.match(/tbody td\[colspan\]\{([^}]*)\}/);
    expect(colspanRule, 'нет отдельного правила для colspan-ячеек').toBeTruthy();
    expect(colspanRule![1]).not.toMatch(/position:\s*sticky/);
  });

  it('курсор-указатель только у строк, которые реально раскрываются', () => {
    expect(INDEX.replace(/\/\*[\s\S]*?\*\//g, '')).toMatch(/tbody tr\[data-exp\]\{cursor:pointer\}/);
  });

  it('раскрывающаяся строка кликабельна целиком, а не только первой ячейкой', () => {
    // data-exp вешается и на <tr> — делегат берёт ближайший, ключ тот же.
    expect(INDEX).toMatch(/<tr class="'\+cls\+'"'\+\(key\?' data-exp="/);
  });
});

describe('Д17 — пустой экран называет настоящую причину', () => {
  const empty = body('emptyState');

  it('неподключённый источник не выдаётся за «нет данных за период»', () => {
    expect(empty).toContain('ACCOUNTS.tiktok');
    expect(empty).toContain('UI.src_off');
  });

  it('сказано, что период тут ни при чём, и куда идти', () => {
    const ru = INDEX.match(/src_off:\{kk:'[^']*',\s*\n?\s*ru:'([^']+)'\}/)![1];
    expect(ru).toMatch(/не подключён/);
    expect(ru).toMatch(/ни за какой период/);
    expect(INDEX).toMatch(/src_off_hint:\{kk:'[^']+',\s*ru:'[^']+'\}/);
  });

  it('когда источник подключён — прежний текст, без ложной тревоги', () => {
    expect(empty).toContain('UI.nodata');
  });

  // Мутационная проверка показала дыру: тесты выше разбирают ТЕЛО emptyState, но переживали откат
  // места вызова — функция остаётся, а таблица снова печатает голое «Нет данных за период».
  it('пустая таблица рисуется через emptyState, а не мимо него', () => {
    const call = INDEX.match(/if\(!rows\.length\)\{[^\n]*\}/);
    expect(call, 'ветка пустой таблицы не найдена').toBeTruthy();
    expect(call![0]).toContain('emptyState()');
    expect(call![0], 'текст подставляется в обход emptyState').not.toContain('L(UI.nodata)');
  });
});

describe('Д18 — период живёт в ссылке', () => {
  /** Исполняем urlRange из Index.html над подсунутым location.search. */
  const run = (search: string) => {
    const src = INDEX.match(/function urlRange\(\)\{[\s\S]*?\n\}/);
    if (!src) throw new Error('в Index.html не найдена urlRange — тест устарел вместе с кодом');
    // eslint-disable-next-line no-new-func
    return new Function('location', 'URLSearchParams', `${src[0]}\nreturn urlRange();`)({ search }, URLSearchParams);
  };

  it('период уходит в адрес при каждой загрузке', () => {
    expect(body('load')).toContain('syncUrl(from, to)');
  });

  it('адрес не плодит шаги «назад»', () => {
    expect(body('syncUrl', 'from, to')).toContain('replaceState');
  });

  it('валидный период из ссылки принимается', () => {
    expect(run('?from=2026-06-21&to=2026-07-21')).toEqual({ from: '2026-06-21', to: '2026-07-21' });
  });

  it('мусор в ссылке игнорируется — чужая ссылка не ломает экран', () => {
    expect(run('?from=вчера&to=сегодня')).toBeNull();
    expect(run('?from=2026-07-21&to=2026-06-21')).toBeNull();  // конец раньше начала
    expect(run('')).toBeNull();
    expect(run('?from=2026-06-21')).toBeNull();                // половина периода
  });

  it('период из ссылки не выдаётся за пресет', () => {
    // markPeriod(null) гасит все чипы: произвольное окно может не совпадать ни с одним.
    expect(INDEX).toMatch(/if\(_u\)\{[\s\S]*?markPeriod\(null\);/);
  });
});
