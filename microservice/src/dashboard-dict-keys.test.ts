// Словари дашборда без повторных ключей (регресс 23.10): в UI было два `today` — подпись дня на
// графике («сегодня» строчными) молча перекрыла кнопку периода, и на экране стояло «сегодня»
// рядом с «Вчера». В объектном литерале JS последний ключ побеждает без ошибки — ловим тестом.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const LINES = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8').split('\n');

/** Ключи верхнего уровня словаря `const NAME = {` … `};` (по отступу в два пробела). */
function topKeys(name: string): string[] {
  const start = LINES.findIndex((l) => l.startsWith(`const ${name} = {`));
  if (start < 0) throw new Error(`в Index.html нет словаря ${name}`);
  const keys: string[] = [];
  for (let i = start + 1; i < LINES.length && !LINES[i].startsWith('};'); i++) {
    const m = LINES[i].match(/^ {2}([A-Za-z0-9_]+)\s*:/);
    if (m) keys.push(m[1]);
  }
  return keys;
}

describe('словари дашборда: ключи не повторяются', () => {
  for (const name of ['UI', 'M', 'SALON_M', 'UNITS']) {
    it(name, () => {
      const keys = topKeys(name);
      expect(keys.length).toBeGreaterThan(0);
      const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
      expect(dupes, `повторные ключи в ${name}`).toEqual([]);
    });
  }

  it('кнопка периода «Сегодня» — с заглавной (подпись графика живёт под своим ключом)', () => {
    expect(LINES.join('\n')).toMatch(/^ {2}today:\{kk:'Бүгін', ru:'Сегодня'\}/m);
  });
});
