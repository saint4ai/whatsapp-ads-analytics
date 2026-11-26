// D2 (ТЗ этап 3 §1): /capi/test и /capi/dispatch обслуживают Altegio и amoCRM — по той же логике
// runCapiDispatch, что у джобы, без параллельной реализации. Неподдерживаемая CRM — 400.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const capiUpdates: any[] = []; // payload-ы prisma.tenant.update из PUT /capi (заполняется в рантайме)

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async ({ where }: any) => TENANTS[where.id] ?? null,
      update: async ({ data }: any) => { capiUpdates.push(data); return {}; },
    },
    conversation: { findFirst: async () => null },
    amoPipelineConfig: { findMany: async () => [] },
    capiSentEvent: { groupBy: async () => [], findMany: async () => [], createMany: async () => ({}) },
    capiBackfillRun: { create: async () => ({}), findMany: async () => [] },
  },
}));

vi.mock('./admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));

// Внешние службы: сетевых вызовов нет. runCapiDispatch — spy (логика джобы не тестируется здесь).
// capiWindowDays настоящая: окно по CRM проверяется в ответе эндпоинта, сам прогон замокан.
vi.mock('../jobs/capi-dispatch.ts', async (orig) => ({
  ...(await orig<object>()),
  runCapiDispatch: vi.fn(async () => ({ tenants: 1, deals: 3, sent: 7, alreadySent: 0, skippedOld: 2, byEvent: { QualifiedLead: 7 }, dryRun: true })),
}));
vi.mock('../services/capi.ts', () => ({
  buildEvent: vi.fn(() => ({ user_data: { ph: null, ctwa_clid: null } })),
  sendEvents: vi.fn(async () => ({ ok: true, received: 1 })),
  listPixels: vi.fn(async () => []),
  suggestEvent: vi.fn(() => 'QualifiedLead'),
  META_EVENT_NAME_MAX: 50,
}));

import { registerTenantAdmin } from './tenant-admin.ts';
import { runCapiDispatch } from '../jobs/capi-dispatch.ts';
import { sendEvents } from '../services/capi.ts';

const TENANTS: Record<string, any> = {
  altegio: { id: 'altegio', slug: 'alt', crmType: 'altegio', capiPixelId: '111', capiEventMap: { st1: 'QualifiedLead' } },
  bitrix: { id: 'bitrix', slug: 'btx', crmType: 'bitrix24', capiPixelId: '222', capiEventMap: { st1: 'QualifiedLead' } },
  amo: { id: 'amo', slug: 'amo', crmType: 'amocrm', capiPixelId: '333', capiEventMap: { st1: 'QualifiedLead' } },
  amonomap: { id: 'amonomap', slug: 'amn', crmType: 'amocrm', capiPixelId: '444', capiEventMap: {} },
  other: { id: 'other', slug: 'oth', crmType: 'other', capiPixelId: '555', capiEventMap: { st1: 'QualifiedLead' } },
  nopixel: { id: 'nopixel', slug: 'np', crmType: 'altegio', capiPixelId: null, capiEventMap: {} },
};

let app: FastifyInstance;
beforeEach(() => { vi.mocked(runCapiDispatch).mockClear(); vi.mocked(sendEvents).mockClear(); capiUpdates.length = 0; });

beforeAll(async () => {
  app = Fastify();
  await app.register(registerTenantAdmin);
  await app.ready();
});

const post = (url: string) => app.inject({ method: 'POST', url, headers: { 'x-admin': '1' }, payload: {} });

describe('D2: /capi/test и /capi/dispatch для Altegio', () => {
  it('test: altegio-проект → 200, dryRun со счётом событий, живой отправки нет', async () => {
    const res = await post('/admin/tenants/altegio/capi/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.dryRun).toBe(true);
    expect(body.events).toBe(7);
    expect(body.byEvent.QualifiedLead).toBe(7);
    expect(runCapiDispatch).toHaveBeenCalledWith({ tenantSlug: 'alt', dryRun: true, ignoreEnabled: true });
    expect(sendEvents).not.toHaveBeenCalled(); // проверка ничего не шлёт в пиксель
  });

  it('dispatch: altegio-проект → 200, тот же runCapiDispatch, что у крона', async () => {
    const res = await post('/admin/tenants/altegio/capi/dispatch');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ sent: 7, windowDays: 30 });
    // окно не передаётся: диспетчер берёт своё по CRM, как у крона
    expect(runCapiDispatch).toHaveBeenCalledWith({ tenantSlug: 'alt', ignoreEnabled: true });
  });
});

describe('amoCRM: /capi/test и /capi/dispatch тем же диспетчером', () => {
  it('test: amo-проект → 200, dryRun со счётом событий и пропущенных по давности, живой отправки нет', async () => {
    const res = await post('/admin/tenants/amo/capi/test');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, dryRun: true, events: 7, deals: 3, skippedOld: 2 });
    expect(runCapiDispatch).toHaveBeenCalledWith({ tenantSlug: 'amo', dryRun: true, ignoreEnabled: true });
    expect(sendEvents).not.toHaveBeenCalled();
  });

  it('dispatch: amo-проект → 200, окно 30 дней, в ответе окно и пропущенное по давности', async () => {
    const res = await post('/admin/tenants/amo/capi/dispatch');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, sent: 7, skippedOld: 2, windowDays: 30 });
    expect(runCapiDispatch).toHaveBeenCalledWith({ tenantSlug: 'amo', ignoreEnabled: true });
  });

  it('dispatch: amo без размеченных этапов → 400 «включите хотя бы один этап»', async () => {
    const res = await post('/admin/tenants/amonomap/capi/dispatch');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('включите хотя бы один этап');
  });
});

describe('Неподдерживаемая CRM — 400 с новым текстом', () => {
  it.each(['test', 'dispatch'] as const)('capi/%s: другая CRM → 400', async (ep) => {
    const res = await post(`/admin/tenants/other/capi/${ep}`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('CAPI работает для Bitrix24, amoCRM и Altegio');
    expect(runCapiDispatch).not.toHaveBeenCalled();
  });

  it.each(['test', 'dispatch'] as const)('capi/%s: проекта нет → тот же 400', async (ep) => {
    const res = await post(`/admin/tenants/ghost/capi/${ep}`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('CAPI работает для Bitrix24, amoCRM и Altegio');
  });
});

describe('D2: прежнее поведение для bitrix', () => {
  it('dispatch: bitrix-проект → окно прежнее, 180 дней', async () => {
    const res = await post('/admin/tenants/bitrix/capi/dispatch');
    expect(res.statusCode).toBe(200);
    expect(res.json().windowDays).toBe(180);
  });

  it('test: bitrix-проект → 200 прежним путём (тестовое событие через sendEvents)', async () => {
    const res = await post('/admin/tenants/bitrix/capi/test');
    expect(res.statusCode).toBe(200);
    expect(sendEvents).toHaveBeenCalled();
    expect(runCapiDispatch).not.toHaveBeenCalledWith({ tenantSlug: 'btx', dryRun: true, ignoreEnabled: true });
  });
});

describe('D2: проект без пикселя — 400 с причиной и выходом', () => {
  it.each(['test', 'dispatch'] as const)('capi/%s: без пикселя → 400 «Пиксель не задан: …»', async (ep) => {
    const res = await post(`/admin/tenants/nopixel/capi/${ep}`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Пиксель не задан: укажите ID пикселя на этой вкладке');
  });
});

describe('PUT /capi: имя события не длиннее 50 (предел Meta)', () => {
  const put = (payload: any) => app.inject({ method: 'PUT', url: '/admin/tenants/altegio/capi', headers: { 'x-admin': '1' }, payload });

  it('имя 51 символ → 400 с текстом про 50 символов', async () => {
    const res = await put({ eventMap: { st1: 'S'.repeat(51) } });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain('50 символов');
  });

  it('имя 50 символов → ок, карта сохраняется', async () => {
    const name = 'S'.repeat(50);
    const res = await put({ eventMap: { st1: name } });
    expect(res.statusCode).toBe(200);
    expect(capiUpdates[0]?.capiEventMap).toEqual({ st1: name });
  });
});
