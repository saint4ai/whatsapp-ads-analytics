// ТЗ вкладка «Переписки» — тесты:
//  1) тенант A не видит переписки тенанта B (список и история → 404);
//  2) сводка сходится: сумма по источникам = всего, фильтр source отдаёт то же множество;
//  3) статусы CRM и Altegio берутся из таблиц (qualifiedAt/saleCompleted, altegio_records);
//  4) без авторизации 401;
//  5) телефон показывается полностью, у переписки есть ссылки «Открыть в amoCRM / Bitrix24» (решение владельца 23.10).

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { crmLinks } from '../lib/crm-links.ts';

type Row = Record<string, any>;
let tenants: Row[] = [];
let conversations: Row[] = [];
let messages: Row[] = [];
let altegioRecords: Row[] = [];

// ── Мини-интерпретатор where: ровно те операторы, что выдаёт обработчик ──
function fieldMatches(val: any, cond: any): boolean {
  if (cond === null) return val === null || val === undefined;
  if (typeof cond !== 'object' || cond instanceof Date) return val === cond;
  for (const [op, arg] of Object.entries(cond) as [string, any][]) {
    if (op === 'not') { if (arg === null ? val == null : fieldMatches(val, arg)) return false; }
    else if (op === 'in') { if (!arg.includes(val)) return false; }
    else if (op === 'notIn') { if (val == null || arg.includes(val)) return false; } // как SQL NOT IN: NULL не проходит
    else if (op === 'gte') { if (!(new Date(val) >= new Date(arg))) return false; }
    else if (op === 'lt') { if (!(new Date(val) < new Date(arg))) return false; }
    else if (op === 'contains') {
      const ci = cond.mode === 'insensitive';
      if (!(ci ? String(val ?? '').toLowerCase().includes(String(arg).toLowerCase()) : String(val ?? '').includes(arg))) return false;
    }
    else if (op === 'mode') { /* учтён в contains */ }
    else return false; // неизвестный оператор — честно падаем
  }
  return true;
}

function matches(row: Row, where: any): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where) as [string, any][]) {
    if (k === 'AND') { if (!cond.every((w: any) => matches(row, w))) return false; }
    else if (k === 'OR') { if (!cond.some((w: any) => matches(row, w))) return false; }
    else if (k === 'messages' || k === 'altegioRecords') {
      const arr = row[k] ?? [];
      if (cond.some && !arr.some((x: any) => matches(x, cond.some))) return false;
      if (cond.none && arr.some((x: any) => matches(x, cond.none))) return false;
    } else if (k === 'conversation') {
      if (!matches(row.conversation, cond)) return false;
    } else if (!fieldMatches(row[k], cond)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  const orders = !orderBy ? [] : Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const o of orders) {
      const [key, dir] = Object.entries(o)[0];
      let cmp: number;
      if (a[key] instanceof Date || b[key] instanceof Date) cmp = new Date(a[key]).getTime() - new Date(b[key]).getTime();
      else cmp = a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0;
      if (cmp) return dir === 'desc' ? -cmp : cmp;
    }
    return 0;
  });
}

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findUnique: async ({ where }: any) => tenants.find((x) => x.id === where.id) ?? null },
    conversation: {
      findMany: async ({ where, orderBy, take, cursor, skip, distinct }: any) => {
        let rows = conversations.filter((c) => matches(c, where));
        if (distinct) {
          const seen = new Set<string>();
          rows = rows.filter((r) => { const key = distinct.map((d: string) => r[d]).join('|'); if (seen.has(key)) return false; seen.add(key); return true; });
        }
        rows = sortRows(rows, orderBy);
        if (cursor) {
          const i = rows.findIndex((r) => r.id === cursor.id);
          rows = rows.slice(i + (skip ? 2 : 1));
        }
        return take ? rows.slice(0, take) : rows;
      },
      count: async ({ where }: any) => conversations.filter((c) => matches(c, where)).length,
      findFirst: async ({ where }: any) => conversations.find((c) => matches(c, where)) ?? null,
      aggregate: async ({ where, _sum }: any) => {
        const rows = conversations.filter((c) => matches(c, where));
        const key = Object.keys(_sum)[0];
        const sum = rows.reduce((s, r) => s + Number(r[key] ?? 0), 0);
        return { _sum: { [key]: sum || null } };
      },
    },
    altegioRecord: {
      aggregate: async ({ where, _sum }: any) => {
        const rows = altegioRecords.filter((r) => matches(r, where));
        const sum = rows.reduce((s, r) => s + Number(r.price ?? 0), 0);
        return { _sum: { price: sum || null } };
      },
    },
    message: {
      findMany: async ({ where, orderBy, take, cursor, skip }: any) => {
        let rows = messages.filter((m) => matches(m, where));
        rows = sortRows(rows, orderBy);
        if (cursor) {
          const i = rows.findIndex((r) => r.id === cursor.id);
          rows = rows.slice(i + (skip ? 2 : 1));
        }
        return take ? rows.slice(0, take) : rows;
      },
    },
  },
}));

vi.mock('../handlers/admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));

// ── Фикстуры ──────────────────────────────────────────────────────────────
const D = (iso: string) => new Date(iso);

// t1 — CRM (amocrm): реклама с квалом и продажей, органика, неизвестно, вручную.
const c1 = { id: 'c1', tenantId: 't1', contactPhone: '+77771234567', contactName: 'Аида',
  sourceAdId: 'ad1', sourceAdName: 'Объявление A', sourceCampaignId: 'camp1', sourceCampaignName: 'Лечение +7',
  attributionType: 'ad', qualifiedAt: D('2026-10-02T10:00:00Z'), saleCompleted: false, saleAmount: null,
  amoLeadId: 'lead-1', bitrixContactId: null, firstMessageAt: D('2026-10-01T09:00:00Z'), lastMessageAt: D('2026-10-05T09:00:00Z'),
  messagesCount: 2, messages: [], altegioRecords: [] };
const c2 = { id: 'c2', tenantId: 't1', contactPhone: '+77011223344', contactName: null,
  sourceAdId: 'ad2', sourceAdName: 'Объявление B', sourceCampaignId: 'camp1', sourceCampaignName: 'Лечение +7',
  attributionType: 'ad', qualifiedAt: D('2026-10-03T10:00:00Z'), saleCompleted: true, saleAmount: 150000,
  amoLeadId: 'lead-2', bitrixContactId: null, firstMessageAt: D('2026-10-02T09:00:00Z'), lastMessageAt: D('2026-10-06T09:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [] };
const c3 = { id: 'c3', tenantId: 't1', contactPhone: '+77019990011', contactName: null,
  sourceAdId: null, sourceAdName: null, sourceCampaignId: null, sourceCampaignName: null,
  attributionType: null, qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-03T09:00:00Z'), lastMessageAt: D('2026-10-07T09:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [] };
const c4 = { id: 'c4', tenantId: 't1', contactPhone: '+77015550022', contactName: null,
  sourceAdId: null, sourceAdName: null, sourceCampaignId: null, sourceCampaignName: null,
  attributionType: 'unknown', qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-04T09:00:00Z'), lastMessageAt: D('2026-10-08T09:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [] };
const c5 = { id: 'c5', tenantId: 't1', contactPhone: '+77017770033', contactName: null,
  sourceAdId: 'ad9', sourceAdName: 'Объявление X', sourceCampaignId: 'camp2', sourceCampaignName: 'Кампания X',
  attributionType: 'manual', qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-05T09:00:00Z'), lastMessageAt: D('2026-10-09T09:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [] };

const c6 = { id: 'c6', tenantId: 't1', contactPhone: '+380509999876', contactName: null,
  sourceAdId: 'ad1', sourceAdName: 'Объявление A', sourceCampaignId: 'camp1', sourceCampaignName: 'Лечение +7',
  attributionType: 'ad_phone', qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-10T09:00:00Z'), lastMessageAt: D('2026-10-10T10:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [] };
// Старые данные: attributionType NULL, а объявление есть. NOT IN в SQL такие строки теряет — сводка не должна.
const c7 = { id: 'c7', tenantId: 't1', contactPhone: '+77013334455', contactName: null,
  sourceAdId: 'ad3', sourceAdName: 'Объявление C', sourceCampaignId: 'camp3', sourceCampaignName: 'Кампания C',
  attributionType: null, qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-11T09:00:00Z'), lastMessageAt: D('2026-10-11T10:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [] };

// Сайт: метку ставит фоновый резолвер (site-attribution), рекламы нет, кампания — из UTM заявки.
const c8 = { id: 'c8', tenantId: 't1', contactPhone: '+77014445566', contactName: null,
  sourceAdId: null, sourceAdName: null, sourceCampaignId: null, sourceCampaignName: null,
  attributionType: null, siteSource: 'google', siteCampaign: 'poisk-kz',
  qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-12T09:00:00Z'), lastMessageAt: D('2026-10-12T10:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [] };

// t2 — Altegio: пришёл, записался, не пришёл, без записей.
const r1 = { recordId: 'r1', attendance: 1, deleted: false, won: true, price: 30000, visitAt: D('2026-10-06T12:00:00Z') };
const r2 = { recordId: 'r2', attendance: 0, deleted: false, won: false, price: null, visitAt: null };
const r3 = { recordId: 'r3', attendance: -1, deleted: false, won: false, price: null, visitAt: null };
const d1 = { id: 'd1', tenantId: 't2', contactPhone: '+77779876543', contactName: 'Марат',
  sourceAdId: 'ad1', sourceAdName: 'Объявление A', sourceCampaignId: 'camp1', sourceCampaignName: 'Лечение +7',
  attributionType: 'ad', qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-01T09:00:00Z'), lastMessageAt: D('2026-10-06T09:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [r1] };
const d2 = { id: 'd2', tenantId: 't2', contactPhone: '+77022223344', contactName: null,
  sourceAdId: 'ad2', sourceAdName: 'Объявление B', sourceCampaignId: 'camp1', sourceCampaignName: 'Лечение +7',
  attributionType: 'ad', qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-02T09:00:00Z'), lastMessageAt: D('2026-10-07T09:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [r2] };
const d3 = { id: 'd3', tenantId: 't2', contactPhone: '+77029990011', contactName: null,
  sourceAdId: null, sourceAdName: null, sourceCampaignId: null, sourceCampaignName: null,
  attributionType: null, qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-03T09:00:00Z'), lastMessageAt: D('2026-10-08T09:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [r3] };
const d4 = { id: 'd4', tenantId: 't2', contactPhone: '+77035550022', contactName: null,
  sourceAdId: null, sourceAdName: null, sourceCampaignId: null, sourceCampaignName: null,
  attributionType: null, qualifiedAt: null, saleCompleted: false, saleAmount: null,
  amoLeadId: null, bitrixContactId: null, firstMessageAt: D('2026-10-04T09:00:00Z'), lastMessageAt: D('2026-10-09T09:00:00Z'),
  messagesCount: 1, messages: [], altegioRecords: [] };

// r1/r2/r3 ссылаются на свои переписки (фильтр altegioRecord.aggregate по conversation)
for (const [rec, conv] of [[r1, d1], [r2, d2], [r3, d3]] as const) (rec as any).conversation = conv;

const m1 = { id: 'm1', conversationId: 'c1', tenantId: 't1', fromMe: false, type: 'conversation', text: 'Здравствуйте, сколько стоит?', timestamp: D('2026-10-01T09:00:00Z') };
const m2 = { id: 'm2', conversationId: 'c1', tenantId: 't1', fromMe: true, type: 'imageMessage', text: null, timestamp: D('2026-10-01T09:05:00Z') };

beforeEach(() => {
  tenants = [
    { id: 't1', crmType: 'amocrm', amoSubdomain: 'screenplay.amocrm.ru', bitrixDomain: 'portal.bitrix24.kz' },
    { id: 't2', crmType: 'altegio' },
  ];
  conversations = [c1, c2, c3, c4, c5, c6, c7, c8, d1, d2, d3, d4].map((c) => ({ ...c }));
  messages = [m1, m2].map((m) => ({ ...m }));
  // relation-фильтр messages { some } читает c.messages: связываем так же, как это делает база
  for (const c of conversations) c.messages = messages.filter((m) => m.conversationId === c.id);
  altegioRecords = [r1, r2, r3].map((r) => ({ ...r, conversation: conversations.find((c) => c.altegioRecords.includes(r as any)) }));
});

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantAdmin } = await import('../handlers/tenant-admin.ts');
  app = Fastify();
  await app.register(registerTenantAdmin);
  await app.ready();
});

const auth = { 'x-admin': '1' };
const RANGE = 'from=2026-10-01&to=2026-10-31';

const getList = async (tenantId: string, query = RANGE) => {
  const res = await app.inject({ method: 'GET', url: `/admin/tenants/${tenantId}/conversations?${query}`, headers: auth });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};

// ── 1. Изоляция тенантов ──────────────────────────────────────────────────

describe('изоляция тенантов', () => {
  it('список t1 не содержит переписок t2 и наоборот', async () => {
    const a = await getList('t1');
    expect(a.items.map((i: any) => i.id).sort()).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
    const b = await getList('t2');
    expect(b.items.map((i: any) => i.id).sort()).toEqual(['d1', 'd2', 'd3', 'd4']);
  });

  it('чужой convId → 404, как несуществующий', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/conversations/d1', headers: auth });
    expect(res.statusCode).toBe(404);
    const res2 = await app.inject({ method: 'GET', url: '/admin/tenants/t1/conversations/nope', headers: auth });
    expect(res2.statusCode).toBe(404);
  });
});

// ── 2. Сводка и фильтр source ─────────────────────────────────────────────

describe('сводка-сравнение источников', () => {
  it('сумма заявок по источникам = всего; доли в процентах (t1, CRM)', async () => {
    const j = await getList('t1');
    expect(j.summary.kind).toBe('crm');
    expect(j.summary.labels).toEqual({ qualified: 'Квалы', sales: 'Продажи' });
    const by = (g: string) => j.summary.rows.find((r: any) => r.group === g);
    expect(by('ad').leads).toBe(3);      // c1, c2 и c7 (attributionType=NULL, но объявление есть)
    expect(by('site').leads).toBe(1);    // c8 — заявка с сайта
    expect(by('organic').leads).toBe(1);
    expect(by('other').leads).toBe(3);   // c4 неизвестно, c5 вручную, c6 по истории номера
    const sum = j.summary.rows.reduce((s: number, r: any) => s + r.leads, 0);
    expect(sum).toBe(j.summary.total.leads);
    expect(j.summary.total.leads).toBe(8);
    expect(by('ad').share).toBe(38);     // 3 из 8
  });

  it('квалы/продажи/выручка CRM — из conversations (qualifiedAt, saleCompleted, saleAmount)', async () => {
    const j = await getList('t1');
    const by = (g: string) => j.summary.rows.find((r: any) => r.group === g);
    expect(by('ad').qualified).toBe(2);
    expect(by('ad').sales).toBe(1);
    expect(by('ad').revenue).toBe(150000);
    expect(j.summary.total.revenue).toBe(150000);
  });

  it('Altegio: записались/пришли/выручка — из altegio_records (won, price)', async () => {
    const j = await getList('t2');
    expect(j.summary.kind).toBe('altegio');
    expect(j.summary.labels).toEqual({ qualified: 'Записались', sales: 'Пришли' });
    const by = (g: string) => j.summary.rows.find((r: any) => r.group === g);
    expect(by('ad').leads).toBe(2);
    expect(by('ad').qualified).toBe(2);   // d1, d2 — живые записи
    expect(by('ad').sales).toBe(1);       // d1 — won
    expect(by('ad').revenue).toBe(30000); // цена won-записи
    const sum = j.summary.rows.reduce((s: number, r: any) => s + r.leads, 0);
    expect(sum).toBe(j.summary.total.leads);
  });

  it('фильтр source отдаёт те же переписки, что строка сводки', async () => {
    const all = await getList('t1');
    const ad = await getList('t1', `${RANGE}&source=ad`);
    const adRow = all.summary.rows.find((r: any) => r.group === 'ad');
    expect(ad.items.length).toBe(adRow.leads);
    expect(ad.items.every((i: any) => i.source.group === 'ad')).toBe(true);
    const site = await getList('t1', `${RANGE}&source=site`);
    expect(site.items.map((i: any) => i.id)).toEqual(['c8']);
    expect(site.items[0].source).toEqual({ group: 'site', label: 'Сайт' });
    expect(site.items[0].campaign).toEqual({ id: null, name: 'poisk-kz', adName: null });   // кампания из UTM заявки
    const organic = await getList('t1', `${RANGE}&source=organic`);
    expect(organic.items.map((i: any) => i.id)).toEqual(['c3']);   // сайт (c8) в органику не падает
    const other = await getList('t1', `${RANGE}&source=other`);
    expect(other.items.map((i: any) => i.id).sort()).toEqual(['c4', 'c5', 'c6']);
    expect(other.items.find((i: any) => i.id === 'c5').source.label).toBe('Назначено вручную');
    expect(other.items.find((i: any) => i.id === 'c4').source.label).toBe('Источник неизвестен');
    expect(other.items.find((i: any) => i.id === 'c6').source.label).toBe('По истории номера');
  });

  it('каждая переписка попадает ровно в один источник, фильтры ad+site+organic+other = все', async () => {
    const all = (await getList('t1')).items.map((i: any) => i.id).sort();
    const parts = [];
    for (const src of ['ad', 'site', 'organic', 'other']) parts.push(...(await getList('t1', `${RANGE}&source=${src}`)).items.map((i: any) => i.id));
    expect(parts.sort()).toEqual(all);
  });

  it('сводка не схлопывается фильтром source: сравнение остаётся по всем источникам', async () => {
    const j = await getList('t1', `${RANGE}&source=ad`);
    expect(j.items.every((i: any) => i.source.group === 'ad')).toBe(true);
    expect(j.summary.rows.map((r: any) => r.leads)).toEqual([3, 1, 1, 3]);
    expect(j.summary.total.leads).toBe(8);
  });

  it('source=other вместе с поиском: поиск не затирает фильтр источника', async () => {
    const hit = await getList('t1', `${RANGE}&source=other&q=0033`);   // c5, ручное назначение
    expect(hit.items.map((i: any) => i.id)).toEqual(['c5']);
    const miss = await getList('t1', `${RANGE}&source=other&q=4567`);  // c1 — реклама, в «Другое» не входит
    expect(miss.items).toEqual([]);
  });
});

// ── 3. Статусы из таблиц ──────────────────────────────────────────────────

describe('статусы CRM и Altegio из таблиц', () => {
  it('CRM: qualifiedAt → «Квал», saleCompleted → «Продажа», пусто → «Нет»', async () => {
    const j = await getList('t1');
    const st = (id: string) => j.items.find((i: any) => i.id === id).status;
    expect(st('c1')).toEqual({ key: 'qualified', label: 'Квал' });
    expect(st('c2')).toEqual({ key: 'sale', label: 'Продажа' });
    expect(st('c3').label).toBe('Нет');
  });

  it('Altegio: won → «Пришёл», запись → «Записался», attendance=-1 → «Не пришёл», нет записи → «Нет»', async () => {
    const j = await getList('t2');
    const st = (id: string) => j.items.find((i: any) => i.id === id).status;
    expect(st('d1')).toEqual({ key: 'attended', label: 'Пришёл' });
    expect(st('d2')).toEqual({ key: 'booked', label: 'Записался' });
    expect(st('d3')).toEqual({ key: 'no_show', label: 'Не пришёл' });
    expect(st('d4')).toEqual({ key: 'none', label: 'Нет' });
  });

  it('фильтр status по словарю типа проекта', async () => {
    const sale = await getList('t1', `${RANGE}&status=sale`);
    expect(sale.items.map((i: any) => i.id)).toEqual(['c2']);
    const attended = await getList('t2', `${RANGE}&status=attended`);
    expect(attended.items.map((i: any) => i.id)).toEqual(['d1']);
    const bad = await app.inject({ method: 'GET', url: `/admin/tenants/t1/conversations?${RANGE}&status=booked`, headers: auth });
    expect(bad.statusCode).toBe(400); // booked — не из словаря CRM
  });
});

// ── 4. Авторизация, телефон и ссылки в CRM ───────────────────────────────────────────

describe('авторизация', () => {
  it('без авторизации 401 — список и история', async () => {
    const a = await app.inject({ method: 'GET', url: `/admin/tenants/t1/conversations?${RANGE}` });
    expect(a.statusCode).toBe(401);
    const b = await app.inject({ method: 'GET', url: '/admin/tenants/t1/conversations/c1' });
    expect(b.statusCode).toBe(401);
  });
});

describe('телефон и ссылки в CRM', () => {
  const detail = async (id: string, tenant = 't1') =>
    (await app.inject({ method: 'GET', url: `/admin/tenants/${tenant}/conversations/${id}`, headers: auth })).json();

  it('в списке номер полный, у номера не из KZ/RU тоже', async () => {
    const j = await getList('t1');
    expect(j.items.find((i: any) => i.id === 'c1').phone).toBe('+77771234567');
    expect(j.items.find((i: any) => i.id === 'c6').phone).toBe('+380509999876');
  });

  it('в истории номер полный, показать его отдельным запросом не нужно; карточка и сообщения на месте', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/conversations/c1', headers: auth });
    expect(res.statusCode).toBe(200);
    const j = res.json();
    expect(j.conversation.phone).toBe('+77771234567');
    expect(j.conversation.source.group).toBe('ad');
    expect(j.conversation.deal).toEqual({ amoLeadId: 'lead-1', bitrixContactId: null });
    expect(j.messages).toHaveLength(2);
    expect(j.messages[0].text).toBe('Здравствуйте, сколько стоит?');
    expect(j.messages[1].media).toBe('фото'); // медиа подписью
    expect(j.messages[0].media).toBeNull();
  });

  it('эндпоинта «показать номер» больше нет', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/conversations/c1/phone', headers: auth });
    expect(res.statusCode).toBe(404);
  });

  it('amoCRM: https://<домен>/leads/detail/<сделка>, в списке и в истории', async () => {
    const link = { id: 'amocrm', label: 'Открыть в amoCRM', url: 'https://screenplay.amocrm.ru/leads/detail/lead-1' };
    expect((await detail('c1')).conversation.links).toEqual([link]);
    expect((await getList('t1')).items.find((i: any) => i.id === 'c1').links).toEqual([link]);
  });

  it('Bitrix24: https://<домен>/crm/contact/details/<контакт>/; обе ссылки, если есть оба номера', async () => {
    conversations.find((c) => c.id === 'c2')!.bitrixContactId = '555';
    expect((await detail('c2')).conversation.links).toEqual([
      { id: 'amocrm', label: 'Открыть в amoCRM', url: 'https://screenplay.amocrm.ru/leads/detail/lead-2' },
      { id: 'bitrix24', label: 'Открыть в Bitrix24', url: 'https://portal.bitrix24.kz/crm/contact/details/555/' },
    ]);
  });

  it('адрес с протоколом и слэшем собирается без дублей; без протокола добавляется https://', async () => {
    tenants[0].amoSubdomain = 'https://screenplay.amocrm.ru/';
    expect((await detail('c1')).conversation.links[0].url).toBe('https://screenplay.amocrm.ru/leads/detail/lead-1');
    tenants[0].amoSubdomain = 'screenplay.amocrm.ru';
    expect((await detail('c1')).conversation.links[0].url).toBe('https://screenplay.amocrm.ru/leads/detail/lead-1');
  });

  it('пустые поля: нет номера сделки или нет адреса → ссылки нет', async () => {
    expect((await detail('c3')).conversation.links).toEqual([]); // у переписки нет ни сделки, ни контакта
    expect((await getList('t1')).items.find((i: any) => i.id === 'c3').links).toEqual([]);
    tenants[0].amoSubdomain = null; // у проекта не задан адрес amoCRM
    expect((await detail('c1')).conversation.links).toEqual([]);
    tenants[0].amoSubdomain = '';
    expect((await detail('c1')).conversation.links).toEqual([]);
  });

  it('Altegio: ссылок на CRM нет', async () => {
    expect((await detail('d1', 't2')).conversation.links).toEqual([]);
  });

  it('чужой адрес не превращается в ссылку (в href только имя хоста)', () => {
    expect(crmLinks({ amoSubdomain: 'evil.example/"onmouseover="x' }, { amoLeadId: '1' })).toEqual([]);
    expect(crmLinks({ amoSubdomain: 'a.amocrm.ru' }, { amoLeadId: '1/../../admin' })).toEqual([]);
    expect(crmLinks({ bitrixDomain: 'javascript:alert(1)' }, { bitrixContactId: '7' })).toEqual([]);
  });

  it('неизвестный тип вложения подписывается «вложение»', async () => {
    messages.push({ id: 'm3', conversationId: 'c1', tenantId: 't1', fromMe: false, type: 'pollCreationMessage', text: null, timestamp: D('2026-10-01T09:10:00Z') });
    const j = (await app.inject({ method: 'GET', url: '/admin/tenants/t1/conversations/c1', headers: auth })).json();
    expect(j.messages.find((m: any) => m.id === 'm3').media).toBe('вложение');
  });
});

// ── 5. Период, поиск, пагинация ───────────────────────────────────────────

describe('период и поиск', () => {
  it('from/to — по дате первого сообщения', async () => {
    const j = await getList('t1', 'from=2026-10-04&to=2026-10-05');
    // «По» включает весь день 05.10 (по Алматы): c5 написал 05.10 в 14:00. Порядок — свежие сверху.
    expect(j.items.map((i: any) => i.id)).toEqual(['c5', 'c4']);
  });

  it('нет такой даты в календаре → 400, а не 500', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/conversations?from=2026-13-45', headers: auth });
    expect(res.statusCode).toBe(400);
  });

  it('поиск по последним 4 цифрам телефона', async () => {
    const j = await getList('t1', `${RANGE}&q=4567`);
    expect(j.items.map((i: any) => i.id)).toEqual(['c1']);
  });

  it('поиск по тексту сообщений, регистр не важен', async () => {
    const j = await getList('t1', `${RANGE}&q=${encodeURIComponent('сколько стоит')}`);
    expect(j.items.map((i: any) => i.id)).toEqual(['c1']);
    const up = await getList('t1', `${RANGE}&q=${encodeURIComponent('СКОЛЬКО')}`);
    expect(up.items.map((i: any) => i.id)).toEqual(['c1']);
  });

  it('limit + cursor — постранично, без дублей', async () => {
    const p1 = await getList('t1', `${RANGE}&limit=2`);
    expect(p1.items).toHaveLength(2);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await getList('t1', `${RANGE}&limit=2&cursor=${p1.nextCursor}`);
    const ids = [...p1.items, ...p2.items].map((i: any) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
