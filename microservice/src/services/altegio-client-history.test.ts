// История «клиент салона впервые появился в Altegio» (миграция 038) + строка «новые клиенты
// салона за период» дашборда. Повод (27.10, Luma): «за неделю 87 записей, на дашборде 10» —
// дашборд считал только клиентов, дошедших до рекламной переписки.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

vi.mock('../lib/prisma.ts', () => ({ prisma: {
  tenant: { findUnique: vi.fn() },
  $executeRaw: vi.fn(async () => 0),
  altegioClientFirstSeen: { findMany: vi.fn(async () => []) },
  conversation: { findMany: vi.fn(async () => []), updateMany: vi.fn(async () => ({ count: 1 })) },
  altegioRecord: { findMany: vi.fn(async () => []), upsert: vi.fn(async () => ({})) },
  amoPipelineConfig: { findUnique: vi.fn(async () => null) },
} }));
// Остальной altegio-client остаётся настоящим, подменяем только вызовы в сеть.
vi.mock('./altegio-client.ts', async (orig) => ({ ...(await orig<typeof import('./altegio-client.ts')>()), getCompany: vi.fn(), listAppointments: vi.fn() }));

import { phoneKey, recordFirstAt, noteAltegioClients, backfillAltegioClients } from './altegio-client-history.ts';
import { countAltegioLeads } from './altegio-funnel.ts';
import { applyAltegioRecord } from '../connectors/altegio-apply.ts';
import { ALTEGIO_DEFAULT_STAGE_CONFIG } from '../connectors/altegio-adapter.ts';
import { prisma } from '../lib/prisma.ts';
import { listAppointments } from './altegio-client.ts';

const NOVA = '700001';
const CENTRAL = '700002';
const LOC_IDS = [700001, 700002];
const P1 = '+7 (701) 111-22-33';
const P2 = '87022223344';
const P3 = '+77033334455';
const K1 = phoneKey(P1)!, K2 = phoneKey(P2)!, K3 = phoneKey(P3)!;

// Запись периода: клиент + телефон + даты (создание и визит).
const rec = (id: number, phone: string, created: string, over: Record<string, unknown> = {}) => ({
  id, company_id: 700001, create_date: created, datetime: created, client: { id, phone }, ...over,
});

// Период 01–15.10. P1 — был до периода (постоянный); P2 — новый (2 записи); P3 — новый
// (нет строки в first_seen → по дате записи); запись 5 — удалённая, не считается.
const RECORDS = [
  rec(1, P1, '2026-10-10T12:00:00+05:00'),                                                     // постоянный
  rec(2, P2, '2026-10-12T12:00:00+05:00'),                                                     // новый, реклама
  rec(3, P2, '2026-10-13T12:00:00+05:00', { company_id: 700002 }),                            // повторная того же человека
  rec(4, P3, '2026-10-14T12:00:00+05:00'),                                                     // новый, без чата
  rec(5, P1, '2026-10-11T12:00:00+05:00', { deleted: true }),                                  // удалённая — мимо
];
const FIRST_SEEN = [
  { phoneKey: K1, firstAt: new Date('2026-09-20T12:00:00+05:00') },                            // был до периода
  { phoneKey: K2, firstAt: new Date('2026-10-12T12:00:00+05:00') },
];

beforeEach(() => {
  vi.mocked(prisma.$executeRaw).mockClear();
  vi.mocked(prisma.altegioClientFirstSeen.findMany).mockClear();
  vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ altegioLocationIds: LOC_IDS } as any);
  vi.mocked(listAppointments).mockResolvedValue([] as any);
});

describe('phoneKey — стабильный ключ клиента без телефона', () => {
  it('форматы одного номера дают один ключ', () => {
    expect(phoneKey(P1)).toBe(phoneKey('87011112233'));
    expect(phoneKey(P1)).toBe(phoneKey('77011112233'));
    expect(phoneKey(P1)).toBe(phoneKey('+7 701 111 22 33'));
  });

  it('пустой телефон → null; телефон в ключ не утекает', () => {
    expect(phoneKey(undefined)).toBeNull();
    expect(phoneKey('')).toBeNull();
    expect(phoneKey('+++')).toBeNull();
    const key = phoneKey(P1)!;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain('7011112233');
  });
});

describe('recordFirstAt — самое раннее появление в записи', () => {
  it('min(create_date, datetime, date); нет дат → null', () => {
    expect(recordFirstAt({ create_date: '2026-10-10T12:00:00+05:00', datetime: '2026-10-05T12:00:00+05:00' } as any))
      .toEqual(new Date('2026-10-05T12:00:00+05:00'));
    expect(recordFirstAt({ date: '2026-10-05', create_date: '2026-10-10' } as any))
      .toEqual(new Date('2026-10-05T00:00:00.000Z'));
    expect(recordFirstAt({} as any)).toBeNull();
  });
});

describe('noteAltegioClients — пачка одним запросом, LEAST не откатывает дату', () => {
  it('одна пачка → один INSERT, дубли телефона схлопнуты по ранней дате', async () => {
    const n = await noteAltegioClients('t1', [
      rec(1, P1, '2026-10-10T12:00:00+05:00'),
      rec(2, P1, '2026-10-08T12:00:00+05:00'), // тот же клиент, раньше
      rec(3, P2, '2026-10-11T12:00:00+05:00'),
    ]);
    expect(n).toBe(2); // два уникальных клиента
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const sql = (vi.mocked(prisma.$executeRaw).mock.calls[0][0] as unknown as string[]).join(' ');
    expect(sql).toContain('ON CONFLICT (tenant_id, phone_key) DO UPDATE SET');
    expect(sql).toContain('LEAST(altegio_client_first_seen.first_at, EXCLUDED.first_at)');
    expect(sql).toContain('EXCLUDED.location_id'); // филиал самой ранней
    // параметры пачки — внутри Prisma.join: tenantId, ключи, даты, филиалы; телефона среди них нет
    const params = ((vi.mocked(prisma.$executeRaw).mock.calls[0] as unknown[])[1] as any).values as unknown[];
    expect(params).toContain('t1');
    expect(params.some((a) => a instanceof Date && a.toISOString() === new Date('2026-10-08T12:00:00+05:00').toISOString())).toBe(true);
    expect(params.some((a) => typeof a === 'string' && a.includes('7011112233'))).toBe(false);
  });

  it('без телефона или без даты запись пропускается, запроса нет', async () => {
    await noteAltegioClients('t1', [
      rec(1, undefined as unknown as string, '2026-10-10T12:00:00+05:00'),
      rec(2, P1, undefined as unknown as string),
    ]);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('backfillAltegioClients — по месяцам, обе выборки, с флагом обрезки', () => {
  it('диапазон в два месяца: на каждый месяц выборка по созданию И по визиту, with_deleted', async () => {
    vi.mocked(listAppointments).mockResolvedValue([rec(1, P1, '2026-09-20T12:00:00+05:00')] as any);
    const r = await backfillAltegioClients('t1', '2026-09-15', '2026-10-20');
    const calls = vi.mocked(listAppointments).mock.calls;
    expect(calls).toHaveLength(LOC_IDS.length * 2 * 2); // 2 филиала × 2 месяца × (создание + визит)
    for (const [loc, q] of calls) {
      expect(LOC_IDS).toContain(Number(loc));
      expect(q).toMatchObject({ with_deleted: 1 });
    }
    const months = (filter: 'c_start_date' | 'start_date') =>
      calls.filter(([, q]) => (q as any)[filter] != null).map(([, q]) => [(q as any)[filter], (q as any)[filter === 'c_start_date' ? 'c_end_date' : 'end_date']]);
    // одинаковые куски на каждом из двух филиалов: 2 месяца × (создание + визит)
    const expected = [['2026-09-15', '2026-09-30'], ['2026-10-01', '2026-10-20']];
    for (const filter of ['c_start_date', 'start_date'] as const) {
      expect(months(filter)).toHaveLength(LOC_IDS.length * 2);
      expect(new Set(months(filter).map((p) => p.join(' ')))).toEqual(new Set(expected.map((p) => p.join(' '))));
    }
    expect(r.records).toBe(LOC_IDS.length * 2 * 2);
    expect(r.clients).toBe(1); // один и тот же телефон в обоих филиалах → один клиент
    expect(r.capped).toBe(false);
  });

  it('выборка месяца 5000 (лимит) → capped, бэкфилл продолжается', async () => {
    const big = Array.from({ length: 5000 }, (_, i) => rec(i + 1, P1, '2026-10-10T12:00:00+05:00'));
    vi.mocked(listAppointments).mockImplementation(async (_loc: any, q: any = {}) =>
      (q.c_start_date != null ? big : []) as any);
    const r = await backfillAltegioClients('t1', '2026-10-01', '2026-10-15');
    expect(r.capped).toBe(true);
    expect(r.records).toBeGreaterThan(0); // не упал на обрезке
  });
});

// ── «Новые клиенты салона за период» в countAltegioLeads ──
const AD1 = '120250000000000001';

function mockFunnel(periodRecords: any[], firstSeen: { phoneKey: string; firstAt: Date }[]) {
  // fetchAltegioRecords ходит ПО ФИЛИАЛАМ: запись возвращается только запросу своего company_id.
  vi.mocked(listAppointments).mockImplementation(async (loc: any, q: any = {}) =>
    (q.c_start_date != null ? periodRecords.filter((r) => String(r.company_id) === String(loc)) : []) as any);
  // Линки записей 2 и 3 к рекламной переписке периода; запись 4 — без линка (без чата).
  vi.mocked(prisma.altegioRecord.findMany).mockResolvedValue([
    { recordId: '2', conversationId: 'c1' }, { recordId: '3', conversationId: 'c1' },
  ] as any);
  vi.mocked(prisma.conversation.findMany)
    .mockResolvedValueOnce([] as any) // когорта заявок
    .mockResolvedValueOnce([{ id: 'c1', sourceAdId: AD1, firstMessageAt: new Date('2026-10-09T10:00:00+05:00') }] as any);
  vi.mocked(prisma.altegioClientFirstSeen.findMany).mockResolvedValue(firstSeen as any);
}

describe('countAltegioLeads: newClientsSummary — новые клиенты салона за период', () => {
  it('люди считаются один раз; постоянный и удалённые мимо; бакет — по первой записи', async () => {
    mockFunnel(RECORDS, FIRST_SEEN);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.newClientsSummary).toEqual({
      people: 2, records: 3, // P2 ×2 записи + P3 ×1
      byBucket: { adNew: 1, adRepeat: 0, organic: 0, unmatched: 1 }, // P2 — реклама, P3 — без чата
    });
    // записи — по филиалу записи, люди — по филиалу первой записи; Σ по филиалам = общий
    expect(r.newClientsSummaryByBranch).toEqual({
      [NOVA]: { people: 2, records: 2, byBucket: { adNew: 1, adRepeat: 0, organic: 0, unmatched: 1 } },
      [CENTRAL]: { people: 0, records: 1, byBucket: { adNew: 0, adRepeat: 0, organic: 0, unmatched: 0 } },
    });
    const sum = (pick: (b: any) => number) => Object.values<any>(r.newClientsSummaryByBranch).reduce((s, b) => s + pick(b), 0);
    expect(sum((b) => b.people)).toBe(r.newClientsSummary.people);
    expect(sum((b) => b.records)).toBe(r.newClientsSummary.records);
    // ключи в запросе — те же, что даёт phoneKey
    const where = vi.mocked(prisma.altegioClientFirstSeen.findMany).mock.calls[0][0]!.where as any;
    expect(new Set(where.phoneKey.in)).toEqual(new Set([K1, K2, K3]));
  });

  it('нет строки в first_seen → клиент новый по дате самой записи', async () => {
    mockFunnel([rec(4, P3, '2026-10-14T12:00:00+05:00')], []);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.newClientsSummary).toEqual({ people: 1, records: 1, byBucket: { adNew: 0, adRepeat: 0, organic: 0, unmatched: 1 } });
  });

  it('первое появление по ДАТЕ ВИЗИТА до периода (перенос) не делает клиента новым', async () => {
    mockFunnel([rec(1, P1, '2026-10-01T12:00:00+05:00', { datetime: '2026-09-30T12:00:00+05:00' })], []);
    const r = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    expect(r.newClientsSummary.people).toBe(0);
  });
});

// ── Сквозная: шим дашборда перекладывает новые поля в crm ──
const here = dirname(fileURLToPath(import.meta.url));
const CRM_ROWS = readFileSync(resolve(here, '../../../apps_script_dashboard/crm-rows.js'), 'utf8');
const SHIM = readFileSync(resolve(here, '../../scripts/dashboard-shim.js'), 'utf8');

function runDashboard(fixtures: Record<string, any>): Promise<any> {
  const fakeEl = () => ({ textContent: '', innerHTML: '', style: { cssText: '' }, appendChild() {}, focus() {} });
  const match = (url: string) => {
    if (url.includes('/api/tenant/me')) return { tenant: { name: 'Luma', analyticsSince: null } };
    if (url.includes('open.er-api.com')) return { rates: { KZT: 500 }, time_last_update_utc: '' };
    for (const k of Object.keys(fixtures)) if (url.includes('/api/tenant/' + k)) return fixtures[k];
    return null;
  };
  const sandbox: any = {
    console, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, encodeURIComponent, isFinite,
    location: { pathname: '/d/luma', reload() {} },
    document: { getElementById: () => null, querySelector: () => null, createElement: fakeEl, body: fakeEl() },
    async fetch(url: string) {
      const body = match(url);
      return { status: body === null ? 404 : 200, async json() { return body; }, async text() { return JSON.stringify(body); } };
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(CRM_ROWS, ctx);
  vm.runInContext(SHIM, ctx);
  return new Promise((ok, fail) => sandbox.window.google.script.run.withSuccessHandler(ok).withFailureHandler(fail).getDashboardData('2026-10-01', '2026-10-15'));
}

describe('шим дашборда: перекладка newClientsSummary', () => {
  it('новые клиенты и разрез по филиалам доходят до crm как есть', async () => {
    mockFunnel(RECORDS, FIRST_SEEN);
    const crm = await countAltegioLeads('t1', '2026-10-01', '2026-10-15');
    const res = await runDashboard({
      'fb/insights': { data: [] }, 'funnel': { data: [] }, 'quiz-funnel': { data: {} },
      'tiktok/insights': { data: [] }, 'campaign-classes': { classes: {} }, 'tiktok-funnel': { data: {}, byAd: {} },
      'crm-leads': crm,
      'statuses': { campaigns: {}, adsets: {}, ads: {} }, 'accounts/health': { fb: [], tiktok: null },
    });
    expect(res.ok).toBe(true);
    expect(res.crm.newClientsSummary).toEqual(crm.newClientsSummary);
    expect(res.crm.newClientsSummaryByBranch).toEqual(crm.newClientsSummaryByBranch);
  });
});

// ── applyAltegioRecord отмечает первое появление, ошибка не валит обработку ──
describe('applyAltegioRecord → noteAltegioClients', () => {
  const conv = { id: 'c1', sourceAdId: AD1, firstMessageAt: new Date('2026-10-16T05:00:00Z'), qualifiedAt: null, saleCompleted: false };
  const record = rec(677411021, '+77011112233', '2026-10-16T12:00:00+05:00', { attendance: 1, services: [{ cost: 20000 }] });

  it('зовёт noteAltegioClients (один INSERT с tenantId) до обработки записи', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv] as any);
    await applyAltegioRecord('t1', record as any, ALTEGIO_DEFAULT_STAGE_CONFIG, null);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const params = ((vi.mocked(prisma.$executeRaw).mock.calls[0] as unknown[])[1] as any).values as unknown[];
    expect(params).toContain('t1');
  });

  it('ошибка noteAltegioClients не валит обработку записи', async () => {
    vi.mocked(prisma.$executeRaw).mockRejectedValueOnce(new Error('db down'));
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any); // нет переписок
    const r = await applyAltegioRecord('t1', record as any, ALTEGIO_DEFAULT_STAGE_CONFIG, null);
    expect(r).toEqual({ matched: false, action: 'no_match' }); // обработка дошла до своего хода
  });
});
