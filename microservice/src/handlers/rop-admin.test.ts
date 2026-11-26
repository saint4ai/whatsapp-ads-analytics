// Админка ИИ-РОПа: только admin-сессия; валидация (модель только из списка, лимит дня 0–50 $, месяц или пусто,
// плейбук до 20 000 знаков); сохранение в тенант (пусто = по умолчанию); GET отдаёт модели, расход и плашку
// «лимит исчерпан».

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const dec = (n: number) => ({ toString: () => String(n) });
const mem = { tenant: null as any, updates: [] as any[], usage: [] as any[] };

vi.mock('./admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async ({ where }: any) => (where.id === mem.tenant.id ? mem.tenant : null),
      update: async ({ data }: any) => { mem.updates.push(data); Object.assign(mem.tenant, data); return mem.tenant; },
    },
    aiUsage: { findMany: async () => mem.usage },
    ropChatState: { count: async ({ where }: any) => (where.closed ? 7 : 3) },
    message: { count: async () => 12 },
  },
}));

let app: FastifyInstance;
const H = { 'x-admin': '1' };
const put = (body: unknown, headers = H) => app.inject({ method: 'PUT', url: '/admin/tenants/t1/rop', payload: body as any, headers });

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-06T14:00:00+05:00'));
  const { registerRopAdmin } = await import('./rop-admin.ts');
  app = Fastify();
  await registerRopAdmin(app);
  await app.ready();
});
beforeEach(() => {
  mem.tenant = { id: 't1', slug: 'luma', ropEnabled: false, ropDailyUsd: dec(2), ropMonthlyUsd: null, ropModel: null, ropHotModel: null, ropPlaybook: null };
  mem.updates = []; mem.usage = [];
});

describe('доступ', () => {
  it('без админ-сессии 401, ничего не меняется', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/tenants/t1/rop' })).statusCode).toBe(401);
    expect((await put({ enabled: true }, {} as any)).statusCode).toBe(401);
    expect(mem.updates).toHaveLength(0);
  });
});

describe('валидация', () => {
  it.each([
    [{ model: 'claude-sonnet-4-5' }, 'model'],
    [{ hotModel: 'gpt-5' }, 'hotModel'],
    [{ dailyUsd: 50.01 }, 'dailyUsd'],
    [{ dailyUsd: -1 }, 'dailyUsd'],
    [{ dailyUsd: '2' }, 'dailyUsd'],
    [{ monthlyUsd: 5000 }, 'monthlyUsd'],
    [{ enabled: 'yes' }, 'enabled'],
    [{ playbook: 'x'.repeat(20_001) }, 'playbook'],
    [{ sttDaily: 501 }, 'sttDaily'],
    [{ sttDaily: 2.5 }, 'sttDaily'],
  ])('%j → 400 (%s), в тенант не пишется', async (body, field) => {
    const r = await put(body);
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toContain(field);
    expect(mem.updates).toHaveLength(0);
  });
});

describe('сохранение', () => {
  it('модели, лимиты, плейбук; пусто — по умолчанию', async () => {
    expect((await put({ enabled: true, model: 'claude-haiku-5-5', hotModel: 'claude-sonnet-5-5', dailyUsd: 2, monthlyUsd: 40, playbook: 'Тон: тёплый' })).statusCode).toBe(200);
    expect(mem.updates[0]).toMatchObject({ ropEnabled: true, ropModel: 'claude-haiku-5-5', ropHotModel: 'claude-sonnet-5-5', ropPlaybook: 'Тон: тёплый' });
    expect(String(mem.updates[0].ropDailyUsd)).toBe('2');
    expect(String(mem.updates[0].ropMonthlyUsd)).toBe('40');
    expect((await put({ model: '', hotModel: null, monthlyUsd: null, playbook: '   ' })).statusCode).toBe(200);
    expect(mem.updates[1]).toEqual({ ropModel: null, ropHotModel: null, ropMonthlyUsd: null, ropPlaybook: null });
    expect((await put({ dailyUsd: 0 })).statusCode).toBe(200);
    expect((await put({ sttDaily: 0 })).statusCode).toBe(200);   // 0 — расшифровка выключена
    expect(mem.updates.at(-1)).toEqual({ ropSttDaily: 0 });   // 0 — модель выключена совсем, правила работают
  });
});

describe('GET', () => {
  it('модели из списка, плейбук из файла, расход и прогноз, плашка «лимит исчерпан»', async () => {
    mem.usage = [
      { day: new Date('2026-11-06T00:00:00Z'), model: 'claude-haiku-5-5', calls: 400, costUsd: dec(1.9995) },
      { day: new Date('2026-11-05T00:00:00Z'), model: 'claude-haiku-5-5', calls: 300, costUsd: dec(0.1) },
      { day: new Date('2026-11-05T00:00:00Z'), model: 'claude-sonnet-5-5', calls: 10, costUsd: dec(0.12) },
    ];
    const j = (await app.inject({ method: 'GET', url: '/admin/tenants/t1/rop', headers: H })).json();
    expect(j.models.map((m: any) => m.id)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
    expect(j.defaultModel).toBe('claude-haiku-5-5');
    expect(j.dailyUsd).toBe(2);
    expect(j.playbookFromFile).toBe(true);
    expect(j.playbook).toContain('LUMA');
    expect(j.chats).toEqual({ open: 3, closed: 7 });
    expect(j.usage.calls).toEqual({ today: 400, week: 710, month: 710 });
    expect(j.usage.today).toBeCloseTo(1.9995, 4);
    expect(j.usage.byModel[0].model).toBe('claude-haiku-5-5');
    expect(j.usage.avgCallUsd).toBeGreaterThan(0);
    expect(j.usage.forecastMonthUsd).toBeGreaterThan(j.usage.month);
    expect(j.usage.limitReached).toEqual({ day: true, month: false });
    expect(j.stt).toEqual({ configured: false, daily: 50, today: 12 });
  });
});
