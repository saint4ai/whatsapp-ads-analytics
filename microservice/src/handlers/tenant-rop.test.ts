// /api/tenant/rop/*: вход по сессии, изоляция проектов (чужой диалог не виден и не меняется), выключенный раздел
// (rop_enabled=false → 404), порядок очереди, «В работе» / «Дожать сейчас», отложенные, действия и итоги.
// Настоящий requireTenantApiKey (cookie-сессия), БД — память ниже. Мок строг, как RLS: запрос с tenantId в
// where внутри чужого ALS-контекста бросает ошибку; where без tenantId отдал бы строки всех проектов.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { getTenantContext } from '../lib/tenant-store.ts';

const NOW = new Date('2026-11-06T14:00:00+05:00');
const A = 'tenantA'; const B = 'tenantB'; const OFF = 'tenantOff';
const HASH: Record<string, string> = { [A]: 'hA', [B]: 'hB', [OFF]: 'hO' };

interface State { conversationId: string; tenantId: string; closed: boolean; status: string; statusAt: Date | null; snoozeUntil: Date | null; nextAction: any; stage: string | null; temperature: string | null; summary: string | null; wants: string | null; blockers: unknown; unansweredQuestion: string | null; hintedAt: Date | null }
const mem = {
  tenants: [] as any[], convs: [] as any[], states: [] as State[], events: [] as any[], usage: [] as any[], msgs: [] as any[], recs: [] as any[],
};

function guard(tenantId: unknown) {
  const ctx = getTenantContext();
  if (ctx && ctx !== tenantId) throw new Error(`tenant scope mismatch: ${ctx} vs ${String(tenantId)}`);
}
const inR = (v: Date, r: any) => !r || ((!r.gte || v >= r.gte) && (!r.lt || v < r.lt) && (!r.lte || v <= r.lte) && (!r.gt || v > r.gt));

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async ({ where }: any) => { const ctx = getTenantContext(); if (ctx && ctx !== where.id) throw new Error('scope'); return mem.tenants.find((t) => t.id === where.id) ?? null; },
    },
    ropChatState: {
      findMany: async ({ where, take }: any) => {
        guard(where.tenantId);
        return mem.states.filter((s) => (where.tenantId === undefined || s.tenantId === where.tenantId) && s.closed === where.closed && s.nextAction != null
          && where.OR.some((o: any) => s.status === o.status && (!o.snoozeUntil || (s.snoozeUntil && s.snoozeUntil <= o.snoozeUntil.lte))))
          .slice(0, take).map((s) => ({ ...s, conversation: mem.convs.find((c) => c.id === s.conversationId) }));
      },
      findFirst: async ({ where }: any) => { guard(where.tenantId); return mem.states.find((s) => s.tenantId === where.tenantId && s.conversationId === where.conversationId) ?? null; },
      update: async ({ where, data }: any) => { const s = mem.states.find((x) => x.conversationId === where.conversationId)!; guard(s.tenantId); Object.assign(s, data); return s; },
      count: async ({ where }: any) => { guard(where.tenantId); return mem.states.filter((s) => s.tenantId === where.tenantId && s.hintedAt && inR(s.hintedAt, where.hintedAt)).length; },
    },
    ropEvent: {
      create: async ({ data }: any) => { guard(data.tenantId); mem.events.push({ ...data }); return data; },
      findMany: async ({ where }: any) => { guard(where.tenantId); return mem.events.filter((e) => e.tenantId === where.tenantId && inR(e.at, where.at)).sort((a, b) => a.at - b.at); },
    },
    aiUsage: {
      groupBy: async ({ where }: any) => { guard(where.tenantId); return []; },
      aggregate: async ({ where }: any) => {
        guard(where.tenantId);
        const rows = mem.usage.filter((u) => u.tenantId === where.tenantId && inR(u.day, where.day));
        return { _sum: { calls: rows.reduce((a, r) => a + r.calls, 0), costUsd: { toString: () => String(rows.reduce((a, r) => a + r.costUsd, 0)) } } };
      },
    },
    message: {
      groupBy: async ({ where }: any) => {
        guard(where.tenantId);
        const out = new Map<string, Date>();
        for (const m of mem.msgs) {
          if (m.tenantId !== where.tenantId || !where.conversationId.in.includes(m.conversationId) || m.fromMe !== where.fromMe || !inR(m.timestamp, where.timestamp)) continue;
          if (!out.has(m.conversationId) || out.get(m.conversationId)! < m.timestamp) out.set(m.conversationId, m.timestamp);
        }
        return [...out].map(([conversationId, t]) => ({ conversationId, _max: { timestamp: t } }));
      },
    },
    altegioRecord: {
      findMany: async ({ where }: any) => { guard(where.tenantId); return mem.recs.filter((r) => r.tenantId === where.tenantId && where.conversationId.in.includes(r.conversationId) && r.deleted === where.deleted).map((r) => ({ ...r, price: { toString: () => String(r.price) } })); },
    },
  },
}));

import { config } from '../lib/config.ts';
import { dashSessionValue, DASH_COOKIE, invalidateTenantCache } from '../lib/tenant-context.ts';

const at = (hm: string, d = '06') => new Date(`2026-11-${d}T${hm}:00+05:00`);
let app: FastifyInstance;
const session = (t: string) => ({ cookie: `${DASH_COOKIE}=${encodeURIComponent(app.signCookie(dashSessionValue(t, HASH[t])))}` });
const get = (url: string, t?: string) => app.inject({ method: 'GET', url, headers: t ? session(t) : {} });
const post = (url: string, body: unknown, t?: string) => app.inject({ method: 'POST', url, payload: body as any, headers: t ? session(t) : {} });

function state(tenantId: string, id: string, kind: string, over: Partial<State> & { due?: Date; urgent?: boolean; priority?: number } = {}): void {
  const { due, urgent, priority, ...rest } = over;
  mem.convs.push({ id, tenantId, contactName: `Клиент ${id}`, contactPushName: null, contactPhone: `+7700000${id.slice(-4).padStart(4, '0')}`, attributionType: 'ad', sourceAdId: 'ad1', sourceCampaignName: 'Окрашивание' });
  mem.states.push({
    conversationId: id, tenantId, closed: false, status: 'open', statusAt: null, snoozeUntil: null, stage: 'price_sent', temperature: 'warm',
    summary: `Сводка ${id}`, wants: 'тотал блонд', blockers: ['цена'], unansweredQuestion: null, hintedAt: at('10:00'),
    nextAction: {
      needed: true, kind, dueAt: (due ?? at('12:00')).toISOString(), text: `Текст ${id}`, reason: 'Почему', priority: priority ?? 4, urgent: urgent ?? false, by: 'model',
      facts: { clientAt: at('11:00').toISOString(), lastAt: at('11:30').toISOString(), lastFrom: kind === 'reply_now' || kind === 'answer_question' ? 'client' : 'salon', lastClientText: 'Сколько стоит на мою длину?' },
    },
    ...rest,
  });
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const { registerTenantRop } = await import('./tenant-rop.ts');
  app = Fastify();
  await app.register(cookie, { secret: config.SESSION_SECRET });
  await registerTenantRop(app);
  await app.ready();
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  invalidateTenantCache();
  mem.tenants = [A, B, OFF].map((id) => ({ id, slug: id, name: id, active: true, deletedAt: null, dashboardAccessCodeHash: HASH[id], ropEnabled: id !== OFF }));
  mem.convs = []; mem.states = []; mem.events = []; mem.usage = []; mem.msgs = []; mem.recs = [];
  state(A, 'a-follow', 'follow_up', { due: at('12:00'), priority: 4 });
  state(A, 'a-urgent', 'reply_now', { due: at('13:30'), urgent: true, priority: 0 });
  state(A, 'a-wait', 'answer_question', { due: at('13:00'), priority: 1 });
  state(A, 'a-later', 'follow_up', { due: at('10:00', '07') });                        // срок не наступил
  state(A, 'a-done', 'follow_up', { status: 'done', statusAt: at('12:30') });
  state(A, 'a-snz-past', 'close_booking', { status: 'snoozed', snoozeUntil: at('13:00'), priority: 2 });
  state(A, 'a-snz-fut', 'close_booking', { status: 'snoozed', snoozeUntil: at('18:00') });
  state(A, 'a-closed', 'follow_up', { closed: true });
  state(B, 'b-secret', 'reply_now', { urgent: true, priority: 0 });
  state(OFF, 'o-1', 'reply_now');
});

describe('вход и выключенный раздел', () => {
  it('без сессии 401', async () => {
    expect((await get('/api/tenant/rop/queue')).statusCode).toBe(401);
    expect((await post('/api/tenant/rop/a-follow/action', { action: 'done' })).statusCode).toBe(401);
  });
  it('rop_enabled=false → 404 на всех эндпоинтах, данных нет, действие не пишется', async () => {
    const q = await get('/api/tenant/rop/queue', OFF);
    expect(q.statusCode).toBe(404);
    expect(q.body).not.toContain('o-1');
    expect((await get('/api/tenant/rop/stats?from=2026-11-01&to=2026-11-06', OFF)).statusCode).toBe(404);
    expect((await post('/api/tenant/rop/o-1/action', { action: 'done' }, OFF)).statusCode).toBe(404);
    expect(mem.events).toHaveLength(0);
  });
});

describe('очередь', () => {
  it('только свои открытые подсказки со сроком; порядок: срочные → клиент ждёт → приоритет; телефон и имя есть', async () => {
    const res = await get('/api/tenant/rop/queue', A);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const j = res.json();
    expect(j.items.map((i: any) => i.id)).toEqual(['a-urgent', 'a-wait', 'a-snz-past', 'a-follow']);
    expect(j.upcoming).toBe(1);
    expect(res.body).not.toContain('b-secret');
    const urgent = j.items[0];
    expect(urgent.group).toBe('waiting');
    expect(urgent.waitingMin).toBe(180);
    expect(urgent.phone).toMatch(/^\+7700000/);
    expect(urgent.name).toBe('Клиент a-urgent');
    expect(urgent.lastClientText).toBe('Сколько стоит на мою длину?');
    expect(urgent.nextAction).toMatchObject({ kind: 'reply_now', urgent: true, text: 'Текст a-urgent' });
    expect(j.items.find((i: any) => i.id === 'a-follow').group).toBe('push');
    expect(j.items.find((i: any) => i.id === 'a-follow').waitingMin).toBeNull();
  });
  it('проект B видит только своё', async () => {
    const j = (await get('/api/tenant/rop/queue', B)).json();
    expect(j.items.map((i: any) => i.id)).toEqual(['b-secret']);
  });
});

describe('действия', () => {
  it('сделано / не актуально убирают из очереди, «позже» откладывает на N часов', async () => {
    expect((await post('/api/tenant/rop/a-follow/action', { action: 'done' }, A)).json()).toEqual({ ok: true });
    expect((await post('/api/tenant/rop/a-wait/action', { action: 'dismissed' }, A)).statusCode).toBe(200);
    expect((await post('/api/tenant/rop/a-urgent/action', { action: 'snooze', hours: 2 }, A)).statusCode).toBe(200);
    const s = mem.states.find((x) => x.conversationId === 'a-urgent')!;
    expect(s.status).toBe('snoozed');
    expect(s.snoozeUntil!.getTime()).toBe(NOW.getTime() + 2 * 3600_000);
    const j = (await get('/api/tenant/rop/queue', A)).json();
    expect(j.items.map((i: any) => i.id)).toEqual(['a-snz-past']);
    expect(mem.events.map((e) => [e.conversationId, e.action, e.kind])).toEqual([
      ['a-follow', 'done', 'follow_up'], ['a-wait', 'dismissed', 'answer_question'], ['a-urgent', 'snoozed', 'reply_now'],
    ]);
  });
  it('скопировал / открыл — только событие, статус не меняется', async () => {
    await post('/api/tenant/rop/a-follow/action', { action: 'copied' }, A);
    await post('/api/tenant/rop/a-follow/action', { action: 'opened' }, A);
    expect(mem.states.find((x) => x.conversationId === 'a-follow')!.status).toBe('open');
    expect(mem.events.map((e) => e.action)).toEqual(['copied', 'opened']);
  });
  it('чужой диалог: 404, ничего не записано и не изменено', async () => {
    const r = await post('/api/tenant/rop/b-secret/action', { action: 'done' }, A);
    expect(r.statusCode).toBe(404);
    expect(mem.events).toHaveLength(0);
    expect(mem.states.find((x) => x.conversationId === 'b-secret')!.status).toBe('open');
  });
  it('неверное действие или часы: 400', async () => {
    expect((await post('/api/tenant/rop/a-follow/action', { action: 'send' }, A)).statusCode).toBe(400);
    expect((await post('/api/tenant/rop/a-follow/action', { action: 'snooze', hours: 500 }, A)).statusCode).toBe(400);
    expect((await post('/api/tenant/rop/a-follow/action', {}, A)).statusCode).toBe(400);
  });
});

describe('без готового текста карточек нет', () => {
  it('без текста модели карточек нет совсем — и касание, и «клиент ждёт» уходят в «готовятся»', async () => {
    (config as any).ANTHROPIC_API_KEY = 'sk-ant-test';
    try {
      const f = mem.states.find((s) => s.conversationId === 'a-follow')!;
      f.nextAction = { ...f.nextAction, by: 'rules', pending: true, text: 'Заготовка [что уточнить]' };
      const w = mem.states.find((s) => s.conversationId === 'a-wait')!;
      w.nextAction = { ...w.nextAction, by: 'rules', pending: true, text: '', late: true, facts: { ...w.nextAction.facts, question: '…каким шампунем и масками мыла голову…' } };
      const j = (await get('/api/tenant/rop/queue', A)).json();
      expect(j.items.map((i: any) => i.id)).not.toContain('a-follow');
      expect(j.items.map((i: any) => i.id)).not.toContain('a-wait');
      expect(j.preparing).toBe(2);
    } finally { (config as any).ANTHROPIC_API_KEY = undefined; }
  });
  it('без ключа (текста не будет) — показываем заготовку правил', async () => {
    const f = mem.states.find((s) => s.conversationId === 'a-follow')!;
    f.nextAction = { ...f.nextAction, by: 'rules', pending: true, text: 'Заготовка [что уточнить]' };
    const j = (await get('/api/tenant/rop/queue', A)).json();
    expect(j.items.find((i: any) => i.id === 'a-follow').nextAction).toMatchObject({ text: 'Заготовка [что уточнить]', preparing: false });
  });
});

describe('итоги', () => {
  it('подсказки, действия, ответили и записались после действия, сумма записей, расход', async () => {
    mem.events.push(
      { tenantId: A, conversationId: 'a-follow', action: 'copied', at: at('12:00') },
      { tenantId: A, conversationId: 'a-follow', action: 'done', at: at('12:01') },
      { tenantId: A, conversationId: 'a-wait', action: 'done', at: at('12:00') },
      { tenantId: A, conversationId: 'a-urgent', action: 'dismissed', at: at('12:00') },
      { tenantId: B, conversationId: 'b-secret', action: 'done', at: at('12:00') },
    );
    mem.msgs.push(
      { tenantId: A, conversationId: 'a-follow', fromMe: false, timestamp: at('12:30') },   // ответил после действия
      { tenantId: A, conversationId: 'a-wait', fromMe: false, timestamp: at('11:00') },     // до действия — не считается
      { tenantId: B, conversationId: 'b-secret', fromMe: false, timestamp: at('12:30') },
    );
    mem.recs.push(
      { tenantId: A, conversationId: 'a-follow', bookedAt: at('12:40'), deleted: false, price: 49990 },
      { tenantId: A, conversationId: 'a-wait', bookedAt: at('09:00'), deleted: false, price: 30000 },     // запись до подсказки
      { tenantId: B, conversationId: 'b-secret', bookedAt: at('12:40'), deleted: false, price: 99999 },
    );
    mem.usage.push({ tenantId: A, day: new Date('2026-11-06T00:00:00Z'), calls: 120, costUsd: 0.041 }, { tenantId: B, day: new Date('2026-11-06T00:00:00Z'), calls: 9, costUsd: 5 });
    const j = (await get('/api/tenant/rop/stats?from=2026-11-01&to=2026-11-06', A)).json();
    expect(j).toMatchObject({ hints: 8, worked: 2, replied: 1, booked: 1, bookedSum: 49990, usage: { calls: 120, costUsd: 0.041 } });
    expect(j.actions).toEqual({ copied: 1, done: 2, dismissed: 1 });
  });
  it('неверный период: 400', async () => {
    expect((await get('/api/tenant/rop/stats?from=2026-11-06&to=2026-11-01', A)).statusCode).toBe(400);
    expect((await get('/api/tenant/rop/stats', A)).statusCode).toBe(400);
  });
});
