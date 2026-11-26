// Экран Параплана в админке (tenants.html): разбор адреса с ?u= (только логин, пароль из адреса
// не читается), строки филиалов из companies и сборка PUT. parseHash исполняем над фейковым
// location, чистые функции блока Параплана — как есть (приём admin-loss-field.test.ts).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const HTML = readFileSync(resolve(here, '../public/tenants.html'), 'utf8');

function parseHashWith(hash: string): any {
  const m = HTML.match(/function parseHash\(\) \{\n([\s\S]*?)\n\}/);
  if (!m) throw new Error('в tenants.html не найдена parseHash — тест устарел вместе с кодом');
  // eslint-disable-next-line no-new-func
  const fn = new Function('location', `${m[0]};\nreturn parseHash;`);
  return fn({ hash })(null as never);
}

/** Блок Параплана целиком: определяем его функции в области видимости и возвращаем нужные. */
function paraplanFn<T extends string>(names: [T, ...T[]]): Record<T, (...a: any[]) => any> {
  const a = HTML.indexOf('// ── PARAPLAN BEGIN');
  const b = HTML.indexOf('PARAPLAN END', a);
  if (a < 0 || b < 0) throw new Error('в tenants.html не найден блок PARAPLAN — тест устарел вместе с кодом');
  const esc = (s: unknown) => String(s == null ? '' : s);
  // eslint-disable-next-line no-new-func
  return new Function('esc', `${HTML.slice(a, b)}\nreturn { ${names.join(', ')} };`)(esc);
}

const A = '00000000-0000-4000-8000-00000000c0a1';
const B = '00000000-0000-4000-8000-00000000c0b2';

describe('parseHash: адрес вкладки с ?u=', () => {
  it('логин из ?u= попадает в результат, id и вкладка не ломаются', () => {
    expect(parseHashWith('#/t/t1/int-paraplan?u=viewer1')).toEqual({ view: 'detail', id: 't1', tab: 'int-paraplan', u: 'viewer1' });
  });

  it('пароль из адреса не читается никогда: никакой параметр с ним не доходит до результата', () => {
    const r = parseHashWith('#/t/t1/int-paraplan?u=viewer1&p=S3cret-Pass&password=S3cret-Pass');
    expect(r.u).toBe('viewer1');
    expect(JSON.stringify(r)).not.toContain('S3cret-Pass');
  });

  it('без ?u= логин пустой, остальные адреса работают как раньше', () => {
    expect(parseHashWith('#/t/t1/int-paraplan')).toMatchObject({ id: 't1', tab: 'int-paraplan', u: '' });
    expect(parseHashWith('#/t/t1')).toMatchObject({ id: 't1', tab: 'overview' });
    expect(parseHashWith('#/problems')).toEqual({ view: 'problems' });
    expect(parseHashWith('#/')).toEqual({ view: 'list' });
  });
});

describe('строки филиалов из companies (ppRowsFromCompanies)', () => {
  it('по строке на филиал с ролью; занятый другим проектом остаётся с takenBy; строка без companyId не заводится', () => {
    const { ppRowsFromCompanies } = paraplanFn(['ppRowsFromCompanies']);
    const rows = ppRowsFromCompanies(
      [
        { companyId: A, name: 'Алтын', takenBy: null },
        { companyId: B, name: 'Жулдыз', takenBy: 'Другой клиент' },
        { companyId: null, name: 'мусор' },
      ],
      [{ companyId: A, branch: 'Алтын (правленный)' }],
    );
    expect(rows.map((r: any) => [r.companyId, r.branch, r.takenBy])).toEqual([
      [A, 'Алтын (правленный)', null], // правленное название переживает повторную проверку
      [B, 'Жулдыз', 'Другой клиент'],
    ]);
  });

  it('пустой или битый ответ даёт пустой список, а не падение', () => {
    const { ppRowsFromCompanies } = paraplanFn(['ppRowsFromCompanies']);
    expect(ppRowsFromCompanies(null, [])).toEqual([]);
    expect(ppRowsFromCompanies([], undefined)).toEqual([]);
  });
});

describe('сборка PUT (ppSaveAccounts): общий вход в каждой строке', () => {
  const { ppSaveAccounts } = paraplanFn(['ppSaveAccounts']);
  const common = { username: 'dash', password: 'p1' };

  it('логин и пароль общие; занятые и пустые строки не уходят; пароль только если введён', () => {
    const rows = [
      { companyId: A, branch: ' Алтын ', takenBy: null, own: false, username: '', password: '' },
      { companyId: B, branch: 'Жулдыз', takenBy: 'Другой клиент', own: false, username: '', password: '' },
      { companyId: 'x', branch: '  ', takenBy: null, own: false, username: '', password: '' },
    ];
    expect(ppSaveAccounts(rows, common)).toEqual([{ companyId: A, branch: 'Алтын', username: 'dash', password: 'p1' }]);
  });

  it('сохранённый вход без нового пароля: пароль в запросе не нужен, сервер возьмёт прежний', () => {
    const rows = [{ companyId: A, branch: 'Алтын', takenBy: null, own: false, username: '', password: '' }];
    expect(ppSaveAccounts(rows, { username: 'dash', password: '' })).toEqual([{ companyId: A, branch: 'Алтын', username: 'dash' }]);
  });

  it('строка со своим логином (старое подключение) уходит со своим логином и паролем', () => {
    const rows = [
      { companyId: A, branch: 'Алтын', takenBy: null, own: false, username: '', password: '' },
      { companyId: B, branch: 'Жулдыз', takenBy: null, own: true, username: 'old', password: 'p2' },
    ];
    expect(ppSaveAccounts(rows, common)).toEqual([
      { companyId: A, branch: 'Алтын', username: 'dash', password: 'p1' },
      { companyId: B, branch: 'Жулдыз', username: 'old', password: 'p2' },
    ]);
  });
});

describe('общий вход на экране', () => {
  it('логин и пароль одни над списком, строки строит «Проверить», логин из адреса подставляется', () => {
    expect(HTML).toContain('data-pp-act="check-all"');
    expect(HTML).toContain('id="pp-username"');
    expect(HTML).toContain('ppRowsFromCompanies(j.companies');
    expect(HTML).toContain("if (ppHashLogin) { common.username = ppHashLogin; ppHashLogin = ''; }");
    // пароль в адресе не читается: из query берётся только u
    expect(HTML).toMatch(/q\.get\('u'\)/);
    expect(HTML).not.toMatch(/q\.get\('(?!u')/);
  });
});
