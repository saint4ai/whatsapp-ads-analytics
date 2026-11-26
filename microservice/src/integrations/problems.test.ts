// GET /admin/problems (раздел «Проблемы», ТЗ §4): error и stale по всем проектам из integration_status,
// самые старые сверху; служебные строки, отключённое и проекты на паузе в список не попадают.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

let tenants: Array<Record<string, any>>;
let statusRows: Array<Record<string, any>>;

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findMany: async ({ where }: any) => tenants.filter((t) => {
        if (where?.deletedAt === null && t.deletedAt) return false;
        if (where?.active === true && !t.active) return false;
        if (where?.id?.in && !where.id.in.includes(t.id)) return false;
        return true;
      }),
    },
    integrationStatus: {
      findMany: async ({ where }: any) => statusRows.filter((r) => {
        if (where?.tenantId?.not && r.tenantId === where.tenantId.not) return false;
        if (where?.integrationId?.in && !where.integrationId.in.includes(r.integrationId)) return false;
        if (where?.state?.not && r.state === where.state.not) return false;
        return true;
      }),
    },
  },
}));

vi.mock('../handlers/admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));

const H = { 'x-admin': '1' };
const ago = (min: number) => new Date(Date.now() - min * 60_000);
const row = (tenantId: string, integrationId: string, state: string, lastSuccessAt: Date | null, extra: Record<string, unknown> = {}) =>
  ({ tenantId, integrationId, state, lastSuccessAt, lastErrorAt: null, lastError: null, errorCount24h: 0, ...extra });

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantAdmin } = await import('../handlers/tenant-admin.ts');
  app = Fastify();
  await app.register(registerTenantAdmin);
  await app.ready();
});

beforeEach(() => {
  tenants = [
    { id: 't1', name: 'Мир детства', slug: 'mir', active: true, deletedAt: null },
    { id: 't2', name: 'Другой клиент', slug: 'other', active: true, deletedAt: null },
    { id: 't3', name: 'Третий', slug: 'third', active: true, deletedAt: null },
    { id: 't4', name: 'На паузе', slug: 'paused', active: false, deletedAt: null },
  ];
  statusRows = [];
});

describe('GET /admin/problems', () => {
  it('без авторизации → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/problems' })).statusCode).toBe(401);
  });

  it('error и stale по всем проектам, самые старые сверху; ok, off и служебные строки не попадают', async () => {
    statusRows = [
      row('t1', 'altegio', 'ok', ago(10)),                                                                  // свежий
      row('t1', 'meta_ads', 'ok', ago(300)),                                                                // stale (окно 2 ч), 5 ч
      row('t2', 'bitrix24', 'error', ago(60 * 30), { lastError: 'Bitrix не принял вебхук' }),                // error, 30 ч
      row('t3', 'amocrm', 'ok', ago(60 * 3)),                                                               // stale, 3 ч
      row('t3', 'whatsapp', 'off', ago(5000)),                                                              // отключено
      row('t3', 'paraplan', 'error', null, { lastError: 'Алтын: login_failed', lastErrorAt: ago(20) }),   // не заработал с первого тика
      row('t1', 'amocrm_writes', 'error', ago(9999)),                                                       // служебная строка
      row('t1', 'paraplan_settings', 'error', ago(9999), { lastError: '{"intervalMin":30}' }),              // служебная строка
      row('_platform', 'altegio-sync', 'error', ago(9999)),                                                 // платформа
      row('t4', 'altegio', 'error', ago(9999)),                                                             // проект на паузе
    ];
    const res = await app.inject({ method: 'GET', url: '/admin/problems', headers: H });
    expect(res.statusCode).toBe(200);
    const j = res.json();
    expect(j.items.map((i: any) => `${i.tenantId}:${i.integrationId}:${i.state}`)).toEqual([
      't2:bitrix24:error',   // 30 ч
      't1:meta_ads:stale',   // 5 ч
      't3:amocrm:stale',     // 3 ч
      't3:paraplan:error',   // 20 мин
    ]);
    expect(j.total).toBe(4);
    expect(j.items[0]).toMatchObject({ tenantName: 'Другой клиент', integrationName: 'Bitrix24', lastError: 'Bitrix не принял вебхук' });
    expect(j.items[1].lastError).toBeNull();
    expect(j.items.map((i: any) => i.neverWorked)).toEqual([false, false, false, true]); // paraplan не заработал с первого тика
    expect(JSON.stringify(j)).not.toContain('intervalMin');
  });

  it('проблем нет → пустой список', async () => {
    statusRows = [row('t1', 'altegio', 'ok', ago(5))];
    expect((await app.inject({ method: 'GET', url: '/admin/problems', headers: H })).json()).toEqual({ items: [], total: 0 });
  });
});
