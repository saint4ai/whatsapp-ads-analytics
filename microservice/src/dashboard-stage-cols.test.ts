// Этапы воронки как КОЛОНКИ дашборда. id стадии приходит из CRM как есть: у Bitrix 'C3:EXECUTING',
// у amo '142'. Такой id уезжает в ключ метрики и в data-атрибут панели «Колонки», поэтому двоеточие
// или пробел в нём молча сломали бы селектор — колонка просто не появилась бы, без ошибки.
// Тест исполняет функцию ПРЯМО ИЗ ШИМА, а не её копию: разъедутся — упадёт здесь, а не у клиента.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SHIM = readFileSync(resolve(here, '../scripts/dashboard-shim.js'), 'utf8');

function stageKey(id: string): string {
  const m = SHIM.match(/function stageKey_\(id\) \{ (return [^\n]*?;) \}/);
  if (!m) throw new Error('в шиме не найдена stageKey_ — тест устарел вместе с кодом');
  // eslint-disable-next-line no-new-func
  return Function('id', m[1])(id);
}

describe('stageKey_ — id стадии → безопасный ключ метрики', () => {
  it('Bitrix: двоеточие не уезжает в ключ (сломало бы CSS-селектор)', () => {
    expect(stageKey('C3:EXECUTING')).toBe('C3_EXECUTING');
    expect(stageKey('C3:UC_H3LQUN')).toBe('C3_UC_H3LQUN');
  });

  it('amo: числовой id остаётся как есть', () => {
    expect(stageKey('142')).toBe('142');
  });

  it('пробелы и кириллица в id не ломают ключ', () => {
    expect(stageKey('этап 1')).toBe('_1');
    expect(stageKey('C5:UC A B')).toBe('C5_UC_A_B');
  });

  it('разные стадии дают разные ключи — колонки не схлопнутся в одну', () => {
    expect(stageKey('C3:NEW')).not.toBe(stageKey('C5:NEW'));
  });

  it('ключ годится и как имя свойства, и как значение data-атрибута', () => {
    // Именно это и защищаем: в ключе только [A-Za-z0-9_], значит он безопасен и в CSS-селекторе
    // [data-col="…"], и как имя свойства строки.
    for (const id of ['C3:EXECUTING', 'C3:UC_H3LQUN', '142', 'C5:UC A B']) {
      expect('stage_' + stageKey(id)).toMatch(/^[A-Za-z0-9_]+$/);
    }
  });
});

// Текстовые проверки исходника (toContain / регулярка по отступам) отсюда УБРАНЫ: мутационный
// аудит показал, что они остаются зелёными, если код вырезать, а строку оставить в комментарии —
// три мутации из пяти так и выжили, плюс регулярка блока crm была завязана на ровно 6 пробелов
// отступа и при переформатировании молча захватывала 210 строк вместо 17.
// Реальный перенос полей теперь проверяется ПОВЕДЕНЧЕСКИ, исполнением шима в vm-песочнице:
// см. dashboard-shim.test.ts, describe «шим доносит до дашборда ВСЕ поля CRM».

// Одинаковые подписи из РАЗНЫХ воронок. У Радара «Отправлено КП» и «Сделка провалена» есть и в
// «Теплых продажах», и в «Холодных» — в панели «⚙ Колонки» это выглядело как дубль, и выбрать
// нужную было невозможно. Неуникальным подписям дописываем воронку, уникальные не трогаем.
describe('registerStageCols — одноимённые этапы разных воронок различимы', () => {
  const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

  function runStageCols(cols: any[], defCols: string[] = ['crm_leads', 'not_qual', 'in_work', 'qualified', 'sales']) {
    const body = INDEX.match(/function registerStageCols\(cols\)\{([\s\S]*?)\n\}/)?.[1];
    if (!body) throw new Error('registerStageCols не найдена — тест устарел вместе с кодом');
    const M: any = {}; const ALL: string[] = []; const BASE: string[] = [];
    const DEFAULT_COLS = defCols.slice();
    // eslint-disable-next-line no-new-func
    Function('cols', 'M', 'ALL_METRICS', 'BASE_METRICS', 'fmt', 'DEFAULT_COLS', body)(cols, M, ALL, BASE, (v: any) => v, DEFAULT_COLS);
    return { labels: ALL.filter((k) => M[k] && M[k].__stage).map((k) => M[k].lab.ru), DEFAULT_COLS };
  }
  function labelsFor(cols: any[]): string[] {
    return runStageCols(cols).labels;
  }

  it('дублирующаяся подпись получает имя воронки', () => {
    const labels = labelsFor([
      { key: 'stage_C3_EXECUTING', name: 'Отправлено КП', pipeline: 'Теплые продажи' },
      { key: 'stage_C5_FINAL_INVOICE', name: 'Отправлено КП', pipeline: 'Холодные продажи' },
    ]);
    expect(labels).toEqual(['Отправлено КП · Теплые продажи', 'Отправлено КП · Холодные продажи']);
    expect(new Set(labels).size).toBe(2); // главное — различимы
  });

  it('уникальная подпись остаётся короткой — лишнего не дописываем', () => {
    const labels = labelsFor([
      { key: 'stage_C3_UC_H3LQUN', name: 'Оплачено', pipeline: 'Теплые продажи' },
      { key: 'stage_C5_LOSE', name: 'Сделка провалена', pipeline: 'Холодные продажи' },
    ]);
    expect(labels).toEqual(['Оплачено', 'Сделка провалена']);
  });

  it('смесь: уникальные короткие, дубли — с воронкой', () => {
    const labels = labelsFor([
      { key: 'a', name: 'Оплачено', pipeline: 'Теплые продажи' },
      { key: 'b', name: 'Сделка провалена', pipeline: 'Теплые продажи' },
      { key: 'c', name: 'Сделка провалена', pipeline: 'Холодные продажи' },
    ]);
    expect(labels[0]).toBe('Оплачено');
    expect(labels[1]).toBe('Сделка провалена · Теплые продажи');
    expect(labels[2]).toBe('Сделка провалена · Холодные продажи');
  });

  // Этапы должны быть видны СРАЗУ (в дефолтном наборе колонок), а не прятаться в «Колонки» —
  // иначе «122 в работе» видно кучей. Регрессия: на живом Финконсалте этапы приходили в payload,
  // но не рендерились колонками, т.к. registerStageCols клал их только в пикер, но не в DEFAULT_COLS.
  it('этапы попадают в дефолтные колонки — сразу после «в работе», в порядке воронки', () => {
    const { DEFAULT_COLS } = runStageCols([
      { key: 'stage_C10_PREPARATION', name: 'Взято в работу', pipeline: 'Новая 2023' },
      { key: 'stage_C10_UC_EN7JJZ', name: 'Оферта', pipeline: 'Новая 2023' },
      { key: 'stage_C10_UC_HP23P4', name: 'Договор', pipeline: 'Новая 2023' },
    ]);
    // порядок: ... in_work → [этапы] → qualified ...
    expect(DEFAULT_COLS).toEqual([
      'crm_leads', 'not_qual', 'in_work',
      'stage_C10_PREPARATION', 'stage_C10_UC_EN7JJZ', 'stage_C10_UC_HP23P4',
      'qualified', 'sales',
    ]);
  });

  it('пересбор идемпотентен: снятый в админке этап уходит из дефолтных колонок, дублей нет', () => {
    // первый прогон кладёт 2 этапа; второй — оставляет 1. Старый stage_ не должен залипнуть.
    const first = ['crm_leads', 'in_work', 'qualified'];
    const body = INDEX.match(/function registerStageCols\(cols\)\{([\s\S]*?)\n\}/)?.[1]!;
    const M: any = {}; const ALL: string[] = []; const DEFAULT_COLS = first.slice();
    const run = (cols: any[]) =>
      // eslint-disable-next-line no-new-func
      Function('cols', 'M', 'ALL_METRICS', 'BASE_METRICS', 'fmt', 'DEFAULT_COLS', body)(cols, M, ALL, [], (v: any) => v, DEFAULT_COLS);
    run([{ key: 'stage_A', name: 'A', pipeline: 'P' }, { key: 'stage_B', name: 'B', pipeline: 'P' }]);
    run([{ key: 'stage_A', name: 'A', pipeline: 'P' }]);
    expect(DEFAULT_COLS).toEqual(['crm_leads', 'in_work', 'stage_A', 'qualified']);
  });

  it('нет этапов (клиент без размеченной воронки) → дефолтные колонки не меняются', () => {
    const { DEFAULT_COLS } = runStageCols([]);
    expect(DEFAULT_COLS).toEqual(['crm_leads', 'not_qual', 'in_work', 'qualified', 'sales']);
  });
});
