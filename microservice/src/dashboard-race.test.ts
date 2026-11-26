// Гонка запросов. Клик по «20.07», следом по «30 дней» — ответы приходят не в том порядке, в каком
// уходили, и ответ ПЕРВОГО дорисовывался поверх второго: на экране стояло 217 211 ₸ под датами
// 20.07 (завышение в 9.4 раза), плашка «обновлено» свежая, ни одного признака подмены. Загрузка
// занимает 60-90 с, поэтому попасть в это окно легко — достаточно передумать с периодом.
//
// Тест исполняет load() ПРЯМО ИЗ Index.html (точка правды рендера) в песочнице с подменённым
// google.script.run, где порядок ответов задаётся вручную. Текстовая проверка тут не годится:
// мутационный аудит показал, что `expect(SRC).toContain(...)` остаётся зелёной, если код вырезать,
// оставив строку в комментарии.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');

/** Фейковый DOM-узел: важны только textContent/innerHTML/value и classList. */
function el(value = '') {
  const classes = new Set<string>();
  return {
    value, textContent: '', innerHTML: '', style: { display: '' },
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
  };
}

type Pending = { from: string; to: string; ok: (res: any) => void; fail: (e: any) => void };

function makeSandbox() {
  const nodes: Record<string, any> = {
    from: el('2026-06-21'), to: el('2026-07-21'), mainTbl: el(), body: el(),
    updated: el(), kpis: el(), apiwarn: el(), ratenote: el(),
  };
  const pending: Pending[] = [];

  const sandbox: any = {
    console, Date, Math, JSON, Object, Array, Number, String, Boolean,
    document: { getElementById: (id: string) => nodes[id] || el() },
    // Стабы всего, что load() дёргает по пути. Нас интересует ТОЛЬКО порядок применения ответов.
    hideError() {}, showError() {}, render() {}, registerStageCols() {}, applyVocab() {}, buildCampFilter() {}, buildBranchFilter() {},
    syncUrl() {}, srSay() {}, visibleRows: () => [], unit: (n: number) => String(n),
    LANG: 'ru',
    L: (x: any) => (x && typeof x === 'object' ? x.ru : x) ?? '',
    UI: {
      loading: 'Загрузка…', loading_pill: 'загрузка…', updated: 'обновлено',
      api_down: 'нет данных', api_down_tail: '', ratelimit_note: 'лимит',
    },
    // Объявляем заранее: внутри with(...) присваивание попадает в объект ТОЛЬКО если свойство уже
    // есть, иначе уходит в глобал и тест ничего не увидит.
    RATE: 500, ALL_ROWS: [], STATUSES: {}, ACCOUNTS: {}, ALL_CAMPS: [], CRM: {},
    google: {
      script: {
        run: {
          _ok: null as any, _fail: null as any,
          withSuccessHandler(f: any) { this._ok = f; return this; },
          withFailureHandler(f: any) { this._fail = f; return this; },
          getDashboardData(from: string, to: string) {
            pending.push({ from, to, ok: this._ok, fail: this._fail });
          },
        },
      },
    },
  };
  sandbox.window = sandbox;

  // Тело load() вместе со счётчиком поколения — вырезаем по реальному якорю в коде.
  const m = INDEX.match(/(let REQ_ID = 0;)[\s\S]*?(function load\(\)\{[\s\S]*?\.getDashboardData\(from, to\);\n\})/);
  if (!m) throw new Error('в Index.html не найдены REQ_ID/load — тест устарел вместе с кодом');
  // eslint-disable-next-line no-new-func
  const fn = new Function('sandbox', `with(sandbox){ ${m[1]}\n${m[2]}\nreturn load; }`);
  return { load: fn(sandbox), pending, nodes, sandbox };
}

/** Ответ сервера: минимум полей, которые load() кладёт на экран. */
const reply = (spend: number, leads: number) => ({
  ok: true, rows: [{ spend_kzt: spend, crm_leads: leads }], crm: { total: leads },
  campaigns: [], stageCols: [], statuses: {}, accounts: {}, usdToKzt: 500, rateInfo: {},
});

describe('гонка запросов — на экране всегда последний выбранный период', () => {
  it('ответ старого периода, пришедший ПОЗЖЕ, не перетирает новый', () => {
    const { load, pending, sandbox } = makeSandbox();

    load();                       // запрос №1 — узкий период
    load();                       // запрос №2 — широкий, пользователь передумал
    expect(pending).toHaveLength(2);

    pending[1].ok(reply(217211, 150)); // ответ на ПОСЛЕДНИЙ пришёл первым
    expect(sandbox.ALL_ROWS[0].spend_kzt).toBe(217211);

    pending[0].ok(reply(23064, 12));    // и следом опоздавший ответ первого запроса
    expect(sandbox.ALL_ROWS[0].spend_kzt, 'опоздавший ответ перетёр экран').toBe(217211);
    expect(sandbox.ALL_ROWS[0].crm_leads).toBe(150);
  });

  it('нормальный порядок не ломается — последний ответ применяется', () => {
    const { load, pending, sandbox } = makeSandbox();
    load();
    load();
    pending[0].ok(reply(23064, 12));    // опоздавший, отбрасываем
    pending[1].ok(reply(217211, 150));  // актуальный, применяем
    expect(sandbox.ALL_ROWS[0].spend_kzt).toBe(217211);
  });

  it('одиночный запрос применяется как раньше — гвард не глотает нормальный случай', () => {
    const { load, pending, sandbox } = makeSandbox();
    load();
    pending[0].ok(reply(50000, 7));
    expect(sandbox.ALL_ROWS[0].spend_kzt).toBe(50000);
    expect(sandbox.CRM.total).toBe(7);
  });

  it('ошибка устаревшего запроса не гасит уже показанные свежие данные', () => {
    const { load, pending, nodes } = makeSandbox();
    load();
    load();
    pending[1].ok(reply(217211, 150));
    expect(nodes.kpis.classList.contains('stale')).toBe(false); // свежие пришли — KPI зажглись
    pending[0].fail(new Error('таймаут старого запроса'));
    expect(nodes.kpis.classList.contains('stale')).toBe(false); // и остались зажжёнными
  });

  it('на время загрузки KPI помечены устаревшими, после ответа — снова живые', () => {
    const { load, pending, nodes } = makeSandbox();
    load();
    expect(nodes.kpis.classList.contains('stale'), 'KPI держат цифры прошлого периода без пометки').toBe(true);
    pending[0].ok(reply(50000, 7));
    expect(nodes.kpis.classList.contains('stale')).toBe(false);
  });
});
