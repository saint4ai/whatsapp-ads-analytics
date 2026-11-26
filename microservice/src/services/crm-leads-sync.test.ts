// syncCrmLeads (ежечасный скан amo) не должен затирать данные, которые положил вебхук (upsertCrmLead).
// Найденный дефект: скан писал `contactPhone: null` в update и стирал телефон сделки каждый час, а по
// телефону склеивается сделка с рекламной WhatsApp-перепиской (CTWA) — атрибуция рвалась молча.
// prisma заменён хранилищем в памяти с семантикой upsert Prisma: ключ в update — записываем (null тоже),
// ключа нет — колонку не трогаем.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  rows: new Map<string, Record<string, any>>(),
  leads: [] as any[],
}));

vi.mock('../lib/prisma.ts', () => ({ prisma: {
  crmLead: {
    upsert: vi.fn(async ({ where, create, update }: any) => {
      const id = where.tenantId_amoLeadId.amoLeadId;
      const row = h.rows.get(id);
      if (!row) { h.rows.set(id, { ...create }); return; }
      for (const [k, v] of Object.entries(update)) if (v !== undefined) row[k] = v;
    }),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  },
  conversation: { findMany: vi.fn(async () => []) },
} }));
vi.mock('./tenant-amo.ts', () => ({
  getTenantAmoClient: vi.fn(async () => ({})),
  getAccountCurrency: vi.fn(async () => 'KZT'),
}));
vi.mock('./tenant-fb.ts', () => ({ fetchAdNameMap: vi.fn(async () => ({ triple: {}, pair: {}, single: {} })) }));
vi.mock('./amo-qual.ts', () => ({
  loadPipeCfg: vi.fn(async () => ({ sortById: {}, pcfg: {} })),
  fetchEverQual: vi.fn(async () => new Set<number>()),
  judgeLead: vi.fn(() => ({ isQual: false, isWon: false })),
  forEachAmoLead: vi.fn(async (_c: unknown, _f: number, _t: number, onLead: (l: any) => void) => { h.leads.forEach(onLead); }),
}));

import { syncCrmLeads } from './crm-leads.ts';

const lead = (id: number, name: string) => ({ id, name, price: 15000, pipeline_id: 10, status_id: 1, created_at: 1783000000 });

describe('syncCrmLeads — не затирает телефон, положенный вебхуком', () => {
  beforeEach(() => { h.rows.clear(); h.leads = []; });

  it('у сделки уже есть телефон (вебхук) → после синка он на месте, остальные поля обновились', async () => {
    h.rows.set('501', { amoLeadId: '501', name: 'старое имя', price: 0, contactPhone: '77000000001' });
    h.leads = [lead(501, 'новое имя')];

    const r = await syncCrmLeads('t', '2026-07-08', '2026-07-08');

    expect(r).toEqual({ scanned: 1, upserted: 1 });
    expect(h.rows.get('501')).toMatchObject({ contactPhone: '77000000001', name: 'новое имя', price: 15000 });
  });

  it('новая сделка без телефона создаётся с пустым телефоном, а не падает', async () => {
    h.leads = [lead(502, 'без телефона')];
    await syncCrmLeads('t', '2026-07-08', '2026-07-08');
    expect(h.rows.get('502')?.contactPhone ?? null).toBeNull();
  });

  it('повторный синк не стирает телефон и у нескольких сделок сразу', async () => {
    h.rows.set('503', { amoLeadId: '503', contactPhone: '77000000003' });
    h.rows.set('504', { amoLeadId: '504', contactPhone: '77000000004' });
    h.leads = [lead(503, 'a'), lead(504, 'b'), lead(505, 'c')];
    await syncCrmLeads('t', '2026-07-08', '2026-07-08');
    await syncCrmLeads('t', '2026-07-08', '2026-07-08');
    expect([h.rows.get('503')?.contactPhone, h.rows.get('504')?.contactPhone]).toEqual(['77000000003', '77000000004']);
  });
});
