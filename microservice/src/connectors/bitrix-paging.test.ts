// Пагинация Bitrix: batch + POST на длинных запросах. Проверяем ПОВЕДЕНИЕМ через подменённый fetch,
// а не наличием строк в исходнике — мутационный аудит показал, что текстовые проверки остаются
// зелёными, если код вырезать, оставив строку в комментарии.
//
// Два реальных инцидента, которые здесь закрыты:
//   1) HTTP 414 (URI Too Long): 50 команд batch со своими select/filter после ДВОЙНОГО
//      url-кодирования дают 15-20 КБ при лимите строки запроса ~8 КБ. Лечится POST'ом.
//   2) Бесконечная пагинация: при start ЗА пределами выборки Bitrix отдаёт не пустую страницу,
//      а ПЕРВУЮ. Цикл «пока страница не придёт неполной» не завершался, если число записей
//      кратно 50 — дашборд вис намертво. Лечится счётом страниц от total.

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({
  prisma: { tenant: { findUnique: async () => ({ id: 't1', bitrixWebhookUrlEnc: 'enc' }) } },
}));
vi.mock('../lib/crypto.ts', () => ({ decrypt: () => 'https://portal.example.com/rest/1/token/' }));
vi.mock('../lib/net-guard.ts', () => ({ assertPublicUrl: async () => {} }));

const calls: { url: string; method: string; bodyLen: number }[] = [];
/** Тело POST-запроса по ссылке на запись calls — нужно, чтобы посчитать команды batch. */
const bodies = new WeakMap<object, string>();

/** Портал: отдаёт `total` записей страницами по 50 и ОТКАТЫВАЕТСЯ НА ПЕРВУЮ при start >= total —
 *  ровно как настоящий Bitrix (замер на портале Радара). */
function makePortal(total: number) {
  return async (url: string | URL, init?: any) => {
    const u = String(url);
    const body = String(init?.body ?? '');
    const rec = { url: u, method: init?.method ?? 'GET', bodyLen: body.length };
    calls.push(rec); bodies.set(rec, body);
    // ВАЖНО: имя метода всегда в URL, даже когда параметры ушли в тело POST'ом.
    const isBatch = u.includes('batch');

    const page = (start: number) => {
      const from = start >= total ? 0 : start;            // откат на первую — та самая ловушка
      const n = Math.max(0, Math.min(50, total - from));
      return Array.from({ length: n }, (_, i) => ({ ID: String(from + i + 1) }));
    };

    if (isBatch) {
      // Разбираем так же, как это сделает портал: cmd[cN] = "<method>?<query>". URLSearchParams
      // сам снимет процентное кодирование, поэтому ручные %5B/%3D в шаблонах не нужны.
      const qs = init?.method === 'POST' ? body : u.slice(u.indexOf('?') + 1);
      const params = new URLSearchParams(qs);
      const result: Record<string, any> = {};
      for (const [key, val] of params) {
        const m = /^cmd\[(c\d+)\]$/.exec(key);
        if (!m) continue;
        const start = Number(new URLSearchParams(val.slice(val.indexOf('?') + 1)).get('start') ?? 0);
        result[m[1]] = page(start);
      }
      return { ok: true, json: async () => ({ result: { result, result_error: {}, result_total: {} }, total }) };
    }
    const start = Number(/[?&]start=(\d+)/.exec(u)?.[1] ?? 0);
    return { ok: true, json: async () => ({ result: page(start), total, next: start + 50 }) };
  };
}

let adapter: any;
async function makeAdapter(total: number) {
  calls.length = 0;
  vi.stubGlobal('fetch', makePortal(total) as any);
  const { createBitrixAdapter } = await import('./bitrix-adapter.ts');
  adapter = await createBitrixAdapter('t1');
  return adapter;
}

beforeEach(() => { calls.length = 0; });
afterEach(() => { vi.unstubAllGlobals(); });

describe('callPaged — собирает ровно total записей', () => {
  it('число записей КРАТНО 50 — не зацикливается (тот самый вис дашборда)', async () => {
    const a = await makeAdapter(400);
    const deals = await a.fetchDeals('2026-07-01', '2026-07-21');
    expect(deals).toHaveLength(400);
    expect(new Set(deals.map((d: any) => d.id)).size).toBe(400); // без дублей от отката на первую
  });

  it('неполная последняя страница — тоже ровно total', async () => {
    const a = await makeAdapter(137);
    const deals = await a.fetchDeals('2026-07-01', '2026-07-21');
    expect(deals).toHaveLength(137);
    expect(new Set(deals.map((d: any) => d.id)).size).toBe(137);
  });

  it('одна страница — batch не зовём вовсе', async () => {
    const a = await makeAdapter(30);
    const deals = await a.fetchDeals('2026-07-01', '2026-07-21');
    expect(deals).toHaveLength(30);
    expect(calls.filter((c) => c.url.includes('batch') || c.bodyLen > 0)).toHaveLength(0);
  });

  it('пустая выборка — пустой массив, без обращения к batch', async () => {
    const a = await makeAdapter(0);
    expect(await a.fetchDeals('2026-07-01', '2026-07-21')).toHaveLength(0);
  });

  it('поле причины отказа добавляется в select ТОЛЬКО когда задано и валидно', async () => {
    const a = await makeAdapter(30); // одна страница → GET, select виден в URL
    await a.fetchDeals('2026-07-01', '2026-07-21', 'UF_CRM_1717576571212');
    const req = calls.find((c) => c.url.includes('crm.deal.list'))!;
    const sel = [...new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1))].filter(([k]) => k.startsWith('select')).map(([, v]) => v);
    expect(sel).toContain('UF_CRM_1717576571212');
    expect(sel).toContain('STAGE_ID'); // базовые поля не потеряли
  });

  it('без поля причины select его не содержит (поведение как было)', async () => {
    const a = await makeAdapter(30);
    await a.fetchDeals('2026-07-01', '2026-07-21');
    const req = calls.find((c) => c.url.includes('crm.deal.list'))!;
    expect(req.url).not.toMatch(/UF_CRM/);
  });

  it('мусорный id поля не подставляется в select (защита от инъекции)', async () => {
    const a = await makeAdapter(30);
    await a.fetchDeals('2026-07-01', '2026-07-21', 'ID,STAGE_ID);DROP');
    const req = calls.find((c) => c.url.includes('crm.deal.list'))!;
    expect(req.url).not.toMatch(/DROP/);
  });

  it('запрашиваем РОВНО нужные страницы, без лишних', async () => {
    // Дедупликация в fetchDeals прячет лишние страницы в результате, поэтому проверяем сам запрос:
    // 400 записей = 8 страниц, первая идёт отдельным GET, остальные 7 — командами batch. Лишние
    // страницы = холостая нагрузка на портал, у которого лимит 2 запроса/сек.
    const a = await makeAdapter(400);
    await a.fetchDeals('2026-07-01', '2026-07-21');
    const batch = calls.find((c) => c.url.includes('batch'));
    expect(batch, 'batch-вызов не найден').toBeTruthy();
    const qs = batch!.method === 'POST' ? bodies.get(batch!) ?? '' : batch!.url.slice(batch!.url.indexOf('?') + 1);
    const cmdCount = [...new URLSearchParams(qs).keys()].filter((k) => /^cmd\[c\d+\]$/.test(k)).length;
    expect(cmdCount).toBe(7); // 8 страниц минус первая
  });
});

describe('защита от HTTP 414 — длинный запрос уходит POST', () => {
  it('много страниц → batch уходит POST с параметрами в ТЕЛЕ, не в URL', async () => {
    const a = await makeAdapter(2000); // 40 страниц → batch с длинным cmd
    await a.fetchDeals('2026-01-01', '2026-07-21');
    const batch = calls.find((c) => c.url.includes('batch') || c.bodyLen > 4000);
    expect(batch, 'batch-вызов не найден').toBeTruthy();
    expect(batch!.method).toBe('POST');
    expect(batch!.bodyLen).toBeGreaterThan(4000);
    // Главное: длинная строка НЕ уехала в URL — иначе портал ответит 414.
    expect(batch!.url.length).toBeLessThan(4000);
  });

  it('короткий запрос остаётся GET — POST не навязываем', async () => {
    const a = await makeAdapter(30);
    await a.fetchDeals('2026-07-01', '2026-07-02');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

// Без явного смещения портал читает дату в СВОЁМ часовом поясе. У Радара REST отвечает в UTC+3
// (хотя profile.TIME_ZONE = Asia/Almaty), поэтому окно уезжало на [02:00 текущего дня … 01:59
// следующего]: «Заявки CRM» показывали 150 вместо 151. На закрытом историческом окне правый край
// затягивал бы сделки следующего дня. В полосе 00:00–02:00 Almaty создаётся 6.5% сделок.
describe('окно запроса привязано к Almaty, а не к часовому поясу портала', () => {
  /** Значение фильтра из реального запроса — так же, как его разберёт портал. */
  function filterOf(call: { url: string; method: string }, key: string): string | null {
    const qs = call.method === 'POST' ? bodies.get(call) ?? '' : call.url.slice(call.url.indexOf('?') + 1);
    return new URLSearchParams(qs).get(`filter[${key}]`);
  }

  it('обе границы уходят со смещением +05:00', async () => {
    const a = await makeAdapter(30);
    await a.fetchDeals('2026-07-01', '2026-07-21');
    const call = calls[0];
    expect(filterOf(call, '>=DATE_CREATE')).toBe('2026-07-01T00:00:00+05:00');
    expect(filterOf(call, '<=DATE_CREATE')).toBe('2026-07-21T23:59:59+05:00');
  });

  it('голая дата без смещения не отправляется — именно она и давала сдвиг окна', async () => {
    const a = await makeAdapter(30);
    await a.fetchDeals('2026-07-01', '2026-07-21');
    const from = filterOf(calls[0], '>=DATE_CREATE') ?? '';
    expect(from).not.toBe('2026-07-01T00:00:00');
    expect(from, 'смещение обязано быть явным, иначе портал подставит своё').toMatch(/[+-]\d{2}:\d{2}$/);
  });

  it('граница дня — ровно полночь и 23:59:59 Almaty, а не сутки целиком', async () => {
    const a = await makeAdapter(30);
    await a.fetchDeals('2026-07-05', '2026-07-05'); // однодневное окно
    expect(new Date(filterOf(calls[0], '>=DATE_CREATE')!).toISOString()).toBe('2026-07-04T19:00:00.000Z');
    expect(new Date(filterOf(calls[0], '<=DATE_CREATE')!).toISOString()).toBe('2026-07-05T18:59:59.000Z');
  });
});

// История переходов тянется по НУЖНЫМ стадиям (квал-порог и дальше + отслеживаемые), а не вся:
// замер Карго — 23 560 переходов без фильтра против 2 146 с ним. Фильтр — массив внутри filter,
// сериализуется как filter[@STAGE_ID][]=A&…[]=B (IN-семантика Bitrix, префикс @).
describe('fetchStageHistory — фильтр по стадиям (оптимизация загрузки)', () => {
  it('стадии уходят через filter[@STAGE_ID][] (IN), обе границы дат на месте', async () => {
    const a = await makeAdapter(30);
    await a.fetchStageHistory('2026-07-01', '2026-07-21', ['C10:UC_X', 'C10:WON']);
    const req = calls.find((c) => c.url.includes('crm.stagehistory.list'))!;
    const params = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
    expect([...params].filter(([k]) => k === 'filter[@STAGE_ID][]').map(([, v]) => v)).toEqual(['C10:UC_X', 'C10:WON']);
    expect(params.get('filter[>=CREATED_TIME]')).toBe('2026-07-01T00:00:00');
  });

  it('без стадий фильтра @STAGE_ID нет — тянем всё, как раньше', async () => {
    const a = await makeAdapter(30);
    await a.fetchStageHistory('2026-07-01', '2026-07-21');
    const req = calls.find((c) => c.url.includes('crm.stagehistory.list'))!;
    const params = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
    // STAGE_ID есть в select всегда — проверяем именно отсутствие ФИЛЬТРА @STAGE_ID.
    expect([...params.keys()].some((k) => k.includes('@STAGE_ID'))).toBe(false);
    expect(params.getAll('select[]')).toContain('STAGE_ID'); // select не тронут
  });
});

describe('ошибки внутри batch не глотаются', () => {
  it('result_error → бросаем, а не отдаём неполную выборку', async () => {
    vi.stubGlobal('fetch', (async (url: string | URL, init?: any) => {
      if (String(url).includes('batch')) {
        return { ok: true, json: async () => ({ result: { result: {}, result_error: { c0: 'QUERY_LIMIT' } } }) };
      }
      return {
        ok: true,
        json: async () => ({ result: Array.from({ length: 50 }, (_, i) => ({ ID: String(i + 1) })), total: 400 }),
      };
    }) as any);
    const { createBitrixAdapter } = await import('./bitrix-adapter.ts');
    const a = await createBitrixAdapter('t1');
    await expect(a.fetchDeals('2026-07-01', '2026-07-21')).rejects.toThrow(/batch/i);
  });
});
