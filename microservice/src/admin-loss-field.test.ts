// Пикер поля «причина отказа» в админке (loadLossReasonField из tenants.html). Исполняем функцию
// над фейковым DOM с подменёнными api/$/esc/toast — проверяем сборку дропдауна и сохранение,
// а не наличие строк в исходнике (текстовая проверка переживает вырезание кода).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const HTML = readFileSync(resolve(here, '../public/tenants.html'), 'utf8');

function bodyOf(name: string): string {
  const m = HTML.match(new RegExp(`async function ${name}\\(t\\) \\{\\n([\\s\\S]*?)\\n\\}`));
  if (!m) throw new Error(`в tenants.html не найдена ${name} — тест устарел вместе с кодом`);
  return m[1];
}

/** Фейковый <select>: копим слушатель change, умеем dispatch. */
function makeSelect() {
  let onChange: (() => void) | null = null;
  return {
    innerHTML: '', value: '',
    addEventListener: (ev: string, cb: () => void) => { if (ev === 'change') onChange = cb; },
    insertAdjacentHTML: function (_pos: string, html: string) { this.innerHTML += html; },
    _change: async function (v: string) { this.value = v; await onChange?.(); },
  };
}

async function run(t: any, apiImpl: (path: string, opts?: any) => Promise<any>) {
  const sel = makeSelect();
  const out: any = { innerHTML: '', textContent: '' };
  const $ = (id: string) => (id === '#bx-loss-field' ? sel : id === '#bx-loss-out' ? out : null);
  const calls: { path: string; opts?: any }[] = [];
  const api = (path: string, opts?: any) => { calls.push({ path, opts }); return apiImpl(path, opts); };
  const helpers = `
    const esc = (s) => String(s == null ? '' : s);
    const toast = () => {};
  `;
  // eslint-disable-next-line no-new-func
  const fn = new Function('t', '$', 'api', 'esc', 'toast', `return (async () => { ${helpers}\n${bodyOf('loadLossReasonField')} })()`);
  await fn(t, $, api, undefined, undefined);
  return { sel, out, calls };
}

const FIELDS = [
  { id: 'UF_CRM_1717576571212', title: 'Причина отказа', itemsCount: 12 },
  { id: 'UF_CRM_SRC', title: 'Источник', itemsCount: 3 },
];

describe('loadLossReasonField — дропдаун выбора поля причины', () => {
  it('строит опции из enum-полей + пункт «не показывать»', async () => {
    const { sel } = await run({ id: 't1', bitrixLossReasonField: null }, async () => ({ fields: FIELDS }));
    expect(sel.innerHTML).toContain('— не показывать разбивку —');
    expect(sel.innerHTML).toContain('Причина отказа');
    expect(sel.innerHTML).toContain('UF_CRM_1717576571212');
    expect(sel.innerHTML).toContain('12 знач.');
  });

  it('предвыбирает сохранённое поле', async () => {
    const { sel } = await run({ id: 't1', bitrixLossReasonField: 'UF_CRM_1717576571212' }, async () => ({ fields: FIELDS }));
    expect(sel.innerHTML).toMatch(/value="UF_CRM_1717576571212"\s+selected/);
  });

  it('сохранённое поле НЕ из enum-списка — добавляем строкой, не теряем', async () => {
    const { sel } = await run({ id: 't1', bitrixLossReasonField: 'UF_CRM_GONE' }, async () => ({ fields: FIELDS }));
    expect(sel.innerHTML).toContain('UF_CRM_GONE (сохранено)');
    expect(sel.innerHTML).toMatch(/value="UF_CRM_GONE"\s+selected/);
  });

  it('выбор поля → PUT с этим id', async () => {
    const { sel, calls, out } = await run({ id: 't7', bitrixLossReasonField: null }, async () => ({ fields: FIELDS }));
    await sel._change('UF_CRM_1717576571212');
    const put = calls.find((c) => c.opts?.method === 'PUT');
    expect(put!.path).toBe('/admin/tenants/t7/bitrix/loss-reason-field');
    expect(JSON.parse(put!.opts.body)).toEqual({ field: 'UF_CRM_1717576571212' });
    expect(out.innerHTML).toContain('✅');
  });

  it('выбор «не показывать» → PUT с пустым полем (очистка)', async () => {
    const { sel, calls } = await run({ id: 't7', bitrixLossReasonField: 'UF_CRM_1717576571212' }, async () => ({ fields: FIELDS }));
    await sel._change('');
    const put = calls.find((c) => c.opts?.method === 'PUT');
    expect(JSON.parse(put!.opts.body)).toEqual({ field: '' });
  });

  it('поля недоступны (Bitrix упал) — не падаем, показываем ошибку', async () => {
    const { sel, out } = await run({ id: 't1', bitrixLossReasonField: null }, async () => { throw new Error('502'); });
    expect(sel.innerHTML).toContain('недоступны');
    expect(out.innerHTML).toContain('502');
  });
});
