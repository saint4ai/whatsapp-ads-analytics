// Ценовые метрики ИТОГО (цена заявки / цена квала / цена продажи / ROMI) обязаны считаться ТОЛЬКО
// по строкам с ИЗВЕСТНЫМ расходом. Иначе получается правдоподобная, но заниженная в разы цифра —
// по такой режут рабочие связки.
//
// Живой случай Радара (21.06–21.07): в таблице 200 685 ₸ расхода и 32 квала → «цена квала 6 271 ₸».
// Но весь расход дал 4 квала (кампания «Сайт»), а 28 пришли со строки «объявление не определено» с
// НУЛЕВЫМ расходом — реклама из кабинета, который клиенту забанили и который нам не виден.
// Честная цена по управляемой рекламе — 48 342 ₸, то есть в 7.7 раза выше показанной.
//
// Тест исполняет computeTotals ПРЯМО ИЗ Index.html (точка правды рендера), а не копию.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

function computeTotals(rows: any[]): any {
  const m = INDEX.match(/function computeTotals\(rows\)\{([\s\S]*?)\n\}/);
  if (!m) throw new Error('в Index.html не найдена computeTotals — тест устарел вместе с кодом');
  // eslint-disable-next-line no-new-func
  return Function('rows', m[1])(rows);
}

// Реальный расклад Радара: платная строка + строка заявок без расхода.
const rows = [
  { spend_kzt: 193368, crm_leads: 41, qualified: 4, sales: 0, revenue: 0, impressions: 26851, clicks: 378 },
  { spend_kzt: 0, crm_leads: 221, qualified: 21, sales: 1, revenue: 0, impressions: 0, clicks: 0 }, // объявление не определено
  { spend_kzt: 0, crm_leads: 106, qualified: 7, sales: 0, revenue: 0, impressions: 0, clicks: 0 },  // без метки
];

describe('computeTotals — цена считается по рекламе с известным расходом', () => {
  const t = computeTotals(rows);

  it('цена квала — от платных строк, а не от всех квалов', () => {
    expect(Math.round(t.cpl_qual)).toBe(Math.round(193368 / 4)); // 48 342 ₸
    expect(Math.round(t.cpl_qual)).not.toBe(Math.round(193368 / 32)); // НЕ 6 042 ₸ — старое враньё
  });

  it('суммы НЕ трогаем — инвариант «Σ строк === CRM» обязан держаться', () => {
    expect(t.crm_leads).toBe(41 + 221 + 106);
    expect(t.qualified).toBe(4 + 21 + 7);
    expect(t.sales).toBe(1);
    expect(t.spend_kzt).toBe(193368);
  });

  // Раньше цена заявки/продажи считалась в рендере, ПОСЛЕ computeTotals — то есть только для
  // верхнего ИТОГО. Кампании и группы строятся тем же computeTotals, поэтому в их строках стояли
  // прочерки при заполненных объявлениях снизу. Теперь метрика живёт внутри — её получает
  // каждый уровень дерева.
  it('цена заявки — от платных строк, и на каждом уровне дерева', () => {
    expect(Math.round(t.cpl_crm)).toBe(Math.round(193368 / 41));   // 4 716 ₸
    expect(Math.round(t.cpl_crm)).not.toBe(Math.round(193368 / 368)); // НЕ 525 ₸ по всем заявкам
    // тот же computeTotals на «кампании» из двух групп — метрика обязана посчитаться и здесь
    const camp = computeTotals([
      { spend_kzt: 100000, crm_leads: 20, qualified: 2, sales: 1, revenue: 0 },
      { spend_kzt: 50000, crm_leads: 5, qualified: 1, sales: 0, revenue: 0 },
    ]);
    expect(Math.round(camp.cpl_crm)).toBe(6000);  // 150 000 ÷ 25
    expect(Math.round(camp.cpl_sale)).toBe(150000); // 150 000 ÷ 1
  });

  it('база платных метрик отдаётся наружу — KPI считает цену заявки/продажи от неё', () => {
    expect(t.paid_spend_kzt).toBe(193368);
    expect(t.paid_crm_leads).toBe(41);
    expect(t.paid_qualified).toBe(4);
    expect(t.paid_sales).toBe(0); // продажа пришла со строки БЕЗ расхода
  });

  it('продажа без расхода не даёт «цену продажи» — делить не на что', () => {
    // KPI считает cpl_sale = paid_spend / paid_sales. paid_sales=0 → цены нет, а не 200 685 ₸
    // за продажу, пришедшую с чужой рекламы.
    const cplSale = t.paid_sales ? t.paid_spend_kzt / t.paid_sales : 0;
    expect(cplSale).toBe(0);
  });

  it('ROMI — тоже по платным строкам', () => {
    const t2 = computeTotals([
      { spend_kzt: 100000, crm_leads: 10, qualified: 5, sales: 2, revenue: 300000 },
      { spend_kzt: 0, crm_leads: 50, qualified: 20, sales: 5, revenue: 900000 }, // органика
    ]);
    expect(Math.round(t2.romi)).toBe(200); // (300000-100000)/100000 = 200%, а не (1.2млн-100к)/100к = 1100%
  });

  it('нет строк без расхода — поведение прежнее, цифры те же', () => {
    const t3 = computeTotals([{ spend_kzt: 50000, crm_leads: 10, qualified: 5, sales: 1, revenue: 200000 }]);
    expect(t3.cpl_qual).toBe(10000);
    expect(Math.round(t3.romi)).toBe(300);
  });

  it('вообще нет расхода — цена не считается, а не делится на ноль', () => {
    const t4 = computeTotals([{ spend_kzt: 0, crm_leads: 10, qualified: 5, sales: 1, revenue: 0 }]);
    expect(t4.cpl_qual).toBe(0); // формат отрисует «—»
    expect(t4.romi).toBe(0);
  });

  // Колонки этапов динамические (состав зависит от воронки клиента), в стартовом объекте их нет.
  // Пока их не добавляли явно, итог по ним всегда выходил 0: цикл складывает только известные ключи,
  // и колонка «Отправлено КП» на экране была пустой, хотя в строках стояли числа.
  it('итог суммирует динамические колонки этапов, а не оставляет нули', () => {
    const t5 = computeTotals([
      { spend_kzt: 100, crm_leads: 5, qualified: 2, sales: 0, revenue: 0, stage_C3_EXECUTING: 3, stage_C3_LOSE: 1 },
      { spend_kzt: 200, crm_leads: 7, qualified: 1, sales: 0, revenue: 0, stage_C3_EXECUTING: 9 },
    ]);
    expect(t5.stage_C3_EXECUTING).toBe(12);
    expect(t5.stage_C3_LOSE).toBe(1);
  });
});

// Правило заказчика (дословно): «я бы те лиды, где ещё нет оценки, не считал за неквал — типа
// сегодня лид упал, он ещё в работу не взят, а уже не квал, и общий % квала снижает по объявлению».
// Значит: «Не квал» = ОЦЕНЁННЫЕ и не дошедшие до квала; необработанные идут в «В работе» и в
// знаменатель «% квала» НЕ попадают.
describe('не квал и % квала — необработанный лид не провал', () => {
  /** Тело функции из Index.html. Сначала пробуем однострочную запись, потом многострочную —
   *  иначе шаблон для однострочной хватает `\n}` уже следующей функции и ломает разбор. */
  const fn = (name: string) => {
    const one = INDEX.match(new RegExp(`function ${name}\\(r\\)\\{ (.*?) \\}\\n`));
    const many = INDEX.match(new RegExp(`function ${name}\\(r\\)\\{\\n([\\s\\S]*?)\\n\\}`));
    const body = one?.[1] ?? many?.[1];
    if (!body) throw new Error(`в Index.html не найдена ${name} — тест устарел вместе с кодом`);
    // notQualOf передаём аргументом: judgedOf вызывает её, а в песочнице Function её иначе нет.
    // eslint-disable-next-line no-new-func
    return (r: any, dep?: any) => Function('r', 'notQualOf', body)(r, dep);
  };
  const notQualOf = (r: any) => fn('notQualOf')(r);
  const judgedOf = (r: any) => fn('judgedOf')(r, notQualOf);

  it('«Не квал» берёт число с сервера, а не «заявки минус квал»', () => {
    // ФИКСТУРА НАРОЧНО ПРОТИВОРЕЧИВА: сервер говорит «не квал = 3», а фолбэк дал бы 10−2−1 = 7.
    // Если числа сходятся, тест ничего не доказывает — прежняя версия так и была фальшивой.
    const r = { crm_leads: 10, qualified: 2, not_qual_src: 3, in_work: 1 };
    expect(notQualOf(r)).toBe(3);   // с сервера
    expect(notQualOf(r)).not.toBe(7); // не фолбэк
  });

  it('% квала считается от ОЦЕНЁННЫХ (квал + не квал), без тех, кто в работе', () => {
    const r = { crm_leads: 10, qualified: 2, not_qual_src: 3, in_work: 5 };
    expect(judgedOf(r)).toBe(5);                       // 2 + 3, пятеро в работе не в счёт
    expect(2 / judgedOf(r) * 100).toBeCloseTo(40, 1);  // 40%, а не 20% как было бы от 10
  });

  it('свежие необработанные лиды НЕ роняют % квала объявления', () => {
    const было = { crm_leads: 4, qualified: 2, not_qual_src: 2, in_work: 0 };
    const стало = { crm_leads: 14, qualified: 2, not_qual_src: 2, in_work: 10 }; // упало 10 свежих
    expect(2 / judgedOf(было) * 100).toBe(50);
    expect(2 / judgedOf(стало) * 100).toBe(50); // процент НЕ изменился — в этом весь смысл
  });

  it('источник без разбивки — фолбэк, цифра не пропадает', () => {
    const r = { crm_leads: 10, qualified: 2, in_work: 3 }; // not_qual_src нет
    expect(notQualOf(r)).toBe(5); // 10 − 2 − 3
  });

  it('никаких отрицательных значений на кривых данных', () => {
    expect(notQualOf({ crm_leads: 2, qualified: 5, in_work: 4 })).toBe(0);
  });
});

// Дашборд обещает в подзаголовке «Facebook Ads → лиды → ROMI», но ROMI, Выручки и Цены заявки не
// было ни в KPI, ни в колонках: метрики были описаны в реестре M и отфильтровывались effCols(),
// потому что отсутствовали в ALL_METRICS. Кабинет на 217 000 ₸ оценивался без единой денежной
// метрики результата, а цену заявки таргетолог делил в уме на каждой строке.
describe('денежные метрики доступны колонками', () => {
  const arr = (name: string): string[] => {
    const m = INDEX.match(new RegExp(`const ${name} = (\\[[^\\]]*\\]);`));
    if (!m) throw new Error(`в Index.html не найден ${name} — тест устарел вместе с кодом`);
    return JSON.parse(m[1].replace(/'/g, '"'));
  };
  const ALL_METRICS = arr('ALL_METRICS');
  const DEFAULT_COLS = arr('DEFAULT_COLS');

  it('ROMI, Выручка, Цена продажи и Цена заявки выбираются в «Колонки»', () => {
    for (const k of ['romi', 'revenue', 'cpl_sale', 'cpl_crm']) expect(ALL_METRICS).toContain(k);
  });

  it('Цена заявки показывается сразу, без похода в настройки', () => {
    expect(DEFAULT_COLS).toContain('cpl_crm');
  });

  // Ключ в ALL_METRICS без записи в M роняет панель «Колонки» целиком: рендер зовёт M[k].lab.
  it('каждая колонка из набора описана в реестре M', () => {
    for (const k of ALL_METRICS) {
      expect(M[k], `метрика ${k} есть в ALL_METRICS, но её нет в M — панель «Колонки» упадёт`).toBeTruthy();
    }
  });
});

// Реестр M исполняем ПРЯМО ИЗ Index.html с подставленными хелперами — проверяем ПОВЕДЕНИЕ
// форматтеров, а не наличие строк в исходнике (текстовые проверки остаются зелёными, если код
// вырезать, оставив строку в комментарии — этот приём уже дважды ловил фальшивые тесты).
const M: Record<string, any> = (() => {
  const m = INDEX.match(/\nconst M = \{\n([\s\S]*?)\n\};/);
  if (!m) throw new Error('в Index.html не найден реестр M — тест устарел вместе с кодом');
  const helpers = `
    const fmt = (v) => String(Math.round(Number(v) || 0));
    const spendFmt = (v) => 'spend:' + Math.round(Number(v) || 0);
    const moneyFmt = (v) => 'money:' + Math.round(Number(v) || 0);
    const pct = (v, d) => (Number(v) || 0).toFixed(d) + '%';
    const romiBadge = (v) => 'badge:' + Math.round(Number(v) || 0);
    const notQualOf = (r) => r.not_qual_src != null ? Number(r.not_qual_src) || 0
      : Math.max(0, (Number(r.crm_leads) || 0) - (Number(r.qualified) || 0) - (Number(r.in_work) || 0));
    const judgedOf = (r) => (Number(r.qualified) || 0) + notQualOf(r);
  `;
  // eslint-disable-next-line no-new-func
  return Function(`${helpers}\nconst M = {\n${m[1]}\n};\nreturn M;`)();
})();

// «−100%» на каждой строке — не «реклама провалилась», а «сделка ещё не закрыта»: у Радара
// 30 из 43 заявок лежат в работе, продаж 0. Уверенный красный бейдж здесь врёт ровно так же,
// как врал бы «0 ₸ за квал» — это тот же класс дефекта, что чинили весь проект.
describe('ROMI не выдумывает окупаемость', () => {
  it('нет выручки при живом расходе — прочерк, а не «−100%»', () => {
    expect(M.romi.f(-100, { revenue: 0, spend_kzt: 193368 })).toBe('—');
  });

  it('выручка без расхода (органика) — прочерк, а не «+0%»', () => {
    expect(M.romi.f(0, { revenue: 500000, spend_kzt: 0 })).toBe('—');
  });

  it('есть и выручка, и расход — считаем и показываем', () => {
    expect(M.romi.f(200, { revenue: 300000, spend_kzt: 100000 })).toBe('badge:200');
  });

  it('реальный убыток показываем — прочерк не глотает отрицательный ROMI', () => {
    expect(M.romi.f(-40, { revenue: 60000, spend_kzt: 100000 })).toBe('badge:-40');
  });
});

// «Провал %» — доля проваленных ОТ ВСЕХ заявок (запрос владельца: показывать количество и % провалов).
// Знаменатель — все заявки, а не оценённые (как у % квала): специально, чтобы видеть утечку от всего
// входящего. Значит НЕ равен 100% − % квала — на этом инварианте держится смысл метрики.
describe('Провал % — доля провалов от всех заявок', () => {
  it('считается от ВСЕХ заявок, а не от оценённых', () => {
    // 10 заявок: 2 квал, 3 провал, 5 в работе. Провал% = 3/10 = 30%. НЕ 3/(2+3)=60%.
    const r = { crm_leads: 10, qualified: 2, not_qual_src: 3, in_work: 5 };
    expect(M.loss_rate.f(0, r)).toBe('30.0%');
    expect(M.loss_rate.f(0, r)).not.toBe('60.0%'); // не путаем со знаменателем % квала
  });

  it('провал% и квал% в сумме НЕ дают 100 — у них разные знаменатели', () => {
    const r = { crm_leads: 10, qualified: 2, not_qual_src: 3, in_work: 5 };
    const loss = parseFloat(M.loss_rate.f(0, r));  // 30 (÷ все)
    const qual = parseFloat(M.qual_rate.f(0, r));  // 40 (÷ оценённые: 2/5)
    expect(loss + qual).not.toBe(100);
  });

  it('нет заявок — прочерк, а не деление на ноль', () => {
    expect(M.loss_rate.f(0, { crm_leads: 0, qualified: 0, not_qual_src: 0, in_work: 0 })).toBe('—');
  });

  it('берёт not_qual_src с сервера, а не «заявки − квал»', () => {
    // сервер: провал=3; фолбэк дал бы 10−2−1=7. Провал% обязан быть 3/10, не 7/10.
    expect(M.loss_rate.f(0, { crm_leads: 10, qualified: 2, not_qual_src: 3, in_work: 1 })).toBe('30.0%');
  });
});
