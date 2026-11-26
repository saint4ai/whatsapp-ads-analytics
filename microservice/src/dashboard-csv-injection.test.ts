// SEC: CSV-инъекция в exportCsv (Index.html). Ячейка, начинающаяся с «=»/«+»/«@» (и «-» вне
// числа), исполняется в Excel как формула (=cmd|'/C calc'!A0, =HYPERLINK…). Имена кампаний и
// объявлений приходят из рекламных API, поэтому форматтер ячейки обязан ставить префикс-апостроф.
// Исполняем cell() из Index.html, а не ищем строку в исходнике.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

// cell() замыкается на strip() из того же скоупа — извлекаем оба объявления.
const stripLine = INDEX.match(/const strip = [^\n]+/)?.[0];
if (!stripLine) throw new Error('в Index.html не найден exportCsv strip() — тест устарел вместе с кодом');
// Полное тело стрелочной функции по балансу скобок (устойчиво к форматированию):
const start = INDEX.indexOf('const cell = s => {');
if (start < 0) throw new Error('в Index.html не найден exportCsv cell() — тест устарел вместе с кодом');
let depth = 0, end = -1;
for (let i = INDEX.indexOf('{', start); i < INDEX.length; i++) {
  if (INDEX[i] === '{') depth++;
  else if (INDEX[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
}
if (end < 0) throw new Error('не удалось извлечь cell(): несбалансированные скобки');
const cellSrc = INDEX.slice(INDEX.indexOf('s => {', start), end + 1);
// eslint-disable-next-line no-new-func
const cell = new Function(`${stripLine}\nreturn (${cellSrc})`)() as (s: unknown) => string;

describe('exportCsv cell(): CSV-инъекция', () => {
  it('формульные ячейки получают префикс-апостроф', () => {
    expect(cell("=cmd|' /C calc'!A0")).toBe("'=cmd|' /C calc'!A0");
    // с кавычками поле экранируется целиком, апостроф внутри: Excel видит текст, а не формулу
    expect(cell('=HYPERLINK("http://evil","x")')).toBe('"\'=HYPERLINK(""http://evil"",""x"")"');
    expect(cell('=1;2')).toBe('"\'=1;2"');         // разделитель не разрывает поле
    expect(cell('+1+1')).toMatch(/^'/);
    expect(cell('@SUM(A1)')).toMatch(/^'/);
  });

  it('«минус» вне числа — формула; обычные числа и текст не ломаются', () => {
    expect(cell('-1+SUM(A1:A9)')).toMatch(/^'/);
    expect(cell('-123.45')).toBe('-123.45');      // сырое число остаётся числом для Excel
    expect(cell('Кампания «Лид»')).toBe('Кампания «Лид»');
    expect(cell('a;b')).toBe('"a;b"');            // старое экранирование разделителя на месте
  });
});
