// PUT /altegio/stages сохраняет доп. критерии продажи в tenants.altegio_extra. В том же JSON лежат
// taplinkPrefixes (строки Taplink на дашборде салона, 28.10), которых форма не присылает: сохранение
// этапов не должно их затирать.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const updates: any[] = [];
let current: any = null;

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async () => ({ altegioExtra: current }),
      update: async ({ data }: any) => { updates.push(data); return {}; },
    },
    amoPipelineConfig: { upsert: async () => ({}) },
  },
}));

vi.mock('./admin.ts', () => ({ requireAuth: () => true }));
vi.mock('../jobs/capi-dispatch.ts', async (orig) => ({ ...(await orig<object>()), runCapiDispatch: vi.fn() }));
vi.mock('../services/capi.ts', () => ({
  buildEvent: vi.fn(), sendEvents: vi.fn(), listPixels: vi.fn(async () => []),
  suggestEvent: vi.fn(() => 'QualifiedLead'), META_EVENT_NAME_MAX: 50,
}));

import { registerTenantAdmin } from './tenant-admin.ts';

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify();
  await app.register(registerTenantAdmin);
  await app.ready();
});
beforeEach(() => { updates.length = 0; current = null; });

const put = (extra: object) => app.inject({
  method: 'PUT', url: '/admin/tenants/t1/altegio/stages',
  payload: { qualifiedStatusIds: ['0'], wonStatusId: '1', lossStatusId: null, saleStatusId: null, extra },
});

describe('PUT /altegio/stages: altegio_extra', () => {
  it('taplinkPrefixes остаются после сохранения доп. критериев', async () => {
    current = { minSaleAmount: 0, taplinkPrefixes: ['Здравствуйте! Хочу записаться'] };
    const res = await put({ saleRequiresPayment: true });
    expect(res.statusCode).toBe(200);
    expect(updates.at(-1).altegioExtra).toEqual({ saleRequiresPayment: true, taplinkPrefixes: ['Здравствуйте! Хочу записаться'] });
  });

  it('без taplinkPrefixes сохраняется ровно то, что прислала форма', async () => {
    current = { minSaleAmount: 5000 };
    const res = await put({ saleRequiresPayment: false });
    expect(res.statusCode).toBe(200);
    expect(updates.at(-1).altegioExtra).toEqual({ saleRequiresPayment: false });
  });
});
