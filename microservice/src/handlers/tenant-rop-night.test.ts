// /api/tenant/rop/night*: вход по сессии дашборда, изоляция проектов (чужой диалог не виден, не оценивается и не
// отправляется), не настроен → 404, лента ночей (реплики клиента, ответы, ответ салона, запись), сводка за 7 дней,
// 👍/👎 → rop_night_feedback, «Отправить клиенту» — только если салон ещё не ответил и ответ не отправлялся
// (правка → пример «как надо»), режим — только enabled/dryRun (часы и лимит не трогаются).
// Настоящий requireTenantApiKey (cookie-сессия), БД — память ниже; мок строг, как RLS (чужой контекст → ошибка).

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { getTenantContext } from '../lib/tenant-store.ts';

const NOW = new Date('2026-11-06T14:00:00+05:00');
const A = 'tenantA'; const B = 'tenantB'; const OFF = 'tenantOff';
const HASH: Record<string, string> = { [A]: 'hA', [B]: 'hB', [OFF]: 'hO' };
const mem = { tenants: [] as any[], convs: [] as any[], dialogs: [] as any[], fb: [] as any[], msgs: [] as any[], recs: [] as any[] };
const sent: Array<{ instance: string; to: string; text: string }> = [];

function guard(tenantId: unknown) {
  const ctx = getTenantContext();
  if (!tenantId) throw new Error('where без tenantId');
  if (ctx && ctx !== tenantId) throw new Error(`tenant scope mismatch: ${ctx} vs ${String(tenantId)}`);
}
const inR = (v: Date, r: any) => !r || ((!r.gte || v >= r.gte) && (!r.lt || v < r.lt) && (!r.lte || v <= r.lte) && (!r.gt || v > r.gt));
const day = (d: Date) => d.toISOString().slice(0, 10);

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async ({ where }: any) => { const ctx = getTenantContext(); if (ctx && ctx !== where.id) throw new Error('scope'); return mem.tenants.find((t) => t.id === where.id) ?? null; },
      update: async ({ where, data }: any) => { guard(where.id); const t = mem.tenants.find((x) => x.id === where.id); Object.assign(t, data); return t; },
    },
    ropNightDialog: {
      findMany: async ({ where }: any) => { guard(where.tenantId); return mem.dialogs.filter((d) => d.tenantId === where.tenantId && inR(d.night, where.night)).map((d) => ({ ...d, conversation: mem.convs.find((c) => c.id === d.conversationId) })); },
      findFirst: async ({ where }: any) => { guard(where.tenantId); return mem.dialogs.find((d) => d.tenantId === where.tenantId && d.conversationId === where.conversationId && day(d.night) === day(where.night)) ?? null; },
      update: async ({ where, data }: any) => { const d = mem.dialogs.find((x) => x.conversationId === where.conversationId_night.conversationId && day(x.night) === day(where.conversationId_night.night))!; guard(d.tenantId); Object.assign(d, data); return d; },
    },
    ropNightFeedback: {
      findMany: async ({ where }: any) => { guard(where.tenantId); return mem.fb.filter((f) => f.tenantId === where.tenantId && inR(f.night, where.night)); },
      upsert: async ({ where, create, update }: any) => {
        guard(create.tenantId);
        const w = where.conversationId_night_replyIndex;
        const f = mem.fb.find((x) => x.conversationId === w.conversationId && day(x.night) === day(w.night) && x.replyIndex === w.replyIndex);
        if (f) Object.assign(f, update); else mem.fb.push({ corrected: null, ...create });
      },
    },
    message: {
      findMany: async ({ where }: any) => { guard(where.tenantId); return mem.msgs.filter((m) => m.tenantId === where.tenantId && m.conversationId === where.conversationId && inR(m.timestamp, where.timestamp)).sort((a, b) => a.timestamp - b.timestamp); },
    },
    altegioRecord: {
      findMany: async ({ where }: any) => { guard(where.tenantId); return mem.recs.filter((r) => r.tenantId === where.tenantId && r.conversationId === where.conversationId && inR(r.bookedAt, where.bookedAt)); },
    },
    conversation: {
      findFirst: async ({ where }: any) => { guard(where.tenantId); const c = mem.convs.find((x) => x.id === where.id && x.tenantId === where.tenantId); return c ? { chatId: c.chatId, instance: { instanceName: c.instance } } : null; },
    },
  },
}));

import { config } from '../lib/config.ts';
import { dashSessionValue, DASH_COOKIE, invalidateTenantCache } from '../lib/tenant-context.ts';
import { setClientSend } from '../services/night-client.ts';

const at = (d: string, hm: string) => new Date(`2026-11-${d}T${hm}:00+05:00`);
const night = (d: string) => new Date(`2026-11-${d}T00:00:00Z`);
let app: FastifyInstance;
const session = (t: string) => ({ cookie: `${DASH_COOKIE}=${encodeURIComponent(app.signCookie(dashSessionValue(t, HASH[t])))}` });
const get = (url: string, t?: string) => app.inject({ method: 'GET', url, headers: t ? session(t) : {} });
const post = (url: string, body: unknown, t?: string) => app.inject({ method: 'POST', url, payload: body as any, headers: t ? session(t) : {} });

function msg(tenantId: string, conv: string, fromMe: boolean, d: string, hm: string, text: string, id?: string) {
  mem.msgs.push({ tenantId, conversationId: conv, messageId: id ?? `${conv}-${d}${hm}`, fromMe, type: 'conversation', text, transcript: null, timestamp: at(d, hm) });
}
function dialog(tenantId: string, conv: string, nightDay: string, replies: any[]) {
  mem.convs.push({ id: conv, tenantId, chatId: `${conv}@s.whatsapp.net`, instance: `inst-${tenantId}`, contactName: `Клиент ${conv}`, contactPushName: null, contactPhone: '+77000000001' });
  mem.dialogs.push({ tenantId, conversationId: conv, night: night(nightDay), replies, updatedAt: at(nightDay, '23:59') });
}
const r = (d: string, hm: string, text: string, over: any = {}) => ({ at: at(d, hm).toISOString(), text, sent: false, waId: null, by: 'model', ...over });

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const { registerTenantRopNight } = await import('./tenant-rop-night.ts');
  app = Fastify();
  await app.register(cookie, { secret: config.SESSION_SECRET });
  await registerTenantRopNight(app);
  await app.ready();
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  invalidateTenantCache();
  const cfg = { enabled: true, from: 21, to: 9, dailyUsd: 0.5, dryRun: true };
  mem.tenants = [A, B, OFF].map((id) => ({ id, slug: id, name: id, active: true, deletedAt: null, dashboardAccessCodeHash: HASH[id], ropEnabled: true, ropNight: id === OFF ? null : { ...cfg } }));
  mem.convs = []; mem.dialogs = []; mem.fb = []; mem.msgs = []; mem.recs = []; sent.length = 0;
  setClientSend(async (instance, to, text) => { sent.push({ instance, to, text }); return { key: { id: `out-${sent.length}` } }; });
  // A, ночь 05→06: c1 — салон ещё не ответил; c2 — салон ответил утром в 09:12 и клиент записался
  dialog(A, 'c1', '05', [r('05', '23:26', 'Добрый вечер 🌷 Airtouch от 59 990 ₸')]);
  msg(A, 'c1', false, '05', '23:14', 'Сколько стоит airtouch?');
  dialog(A, 'c2', '05', [r('06', '01:51', 'Записала пожелание на субботу')]);
  msg(A, 'c2', false, '06', '01:40', 'Хочу на корни в субботу');
  msg(A, 'c2', true, '06', '09:12', 'Доброе утро! Записали вас на субботу 11:00 🤍');
  mem.recs.push({ tenantId: A, conversationId: 'c2', deleted: false, bookedAt: at('06', '09:20') });
  // B: свой диалог с тем же видом id — проекту A не виден
  dialog(B, 'b1', '05', [r('05', '22:00', 'ЧУЖОЙ ОТВЕТ')]);
  msg(B, 'b1', false, '05', '21:50', 'чужой клиент');
});

describe('вход и изоляция', () => {
  it('без сессии 401; не настроен — 404 на всех методах', async () => {
    expect((await get('/api/tenant/rop/night')).statusCode).toBe(401);
    expect((await get('/api/tenant/rop/night', OFF)).statusCode).toBe(404);
    expect((await post('/api/tenant/rop/night/settings', { mode: 'live' }, OFF)).statusCode).toBe(404);
  });
  it('лента — только свои диалоги; чужой нельзя оценить или отправить', async () => {
    const body = (await get('/api/tenant/rop/night', A)).json();
    expect(JSON.stringify(body)).not.toContain('ЧУЖОЙ');
    expect((await post('/api/tenant/rop/night/feedback', { conversationId: 'b1', night: '2026-11-05', index: 0, verdict: 'bad' }, A)).statusCode).toBe(404);
    expect((await post('/api/tenant/rop/night/send', { conversationId: 'b1', night: '2026-11-05', index: 0 }, A)).statusCode).toBe(404);
    expect(sent).toEqual([]);
    expect(mem.fb).toEqual([]);
  });
});

describe('лента и сводка', () => {
  it('реплики клиента, ответ ассистента, ответ салона, запись; «отправить» только где салон не ответил', async () => {
    const b = (await get('/api/tenant/rop/night', A)).json();
    expect(b.mode).toBe('dry');
    expect(b.hours).toEqual({ from: 21, to: 9 });
    expect(b.nights).toHaveLength(1);
    expect(b.nights[0].night).toBe('2026-11-05');
    const c1 = b.nights[0].dialogs.find((d: any) => d.id === 'c1');
    const c2 = b.nights[0].dialogs.find((d: any) => d.id === 'c2');
    expect(c1.client.map((m: any) => m.text)).toEqual(['Сколько стоит airtouch?']);
    expect(c1.replies[0]).toMatchObject({ index: 0, sent: false, canSend: true, feedback: null });
    expect(c1.salon).toBeNull();
    expect(c1.booked).toBe(false);
    expect(c2.salon).toMatchObject({ text: 'Доброе утро! Записали вас на субботу 11:00 🤍', at: at('06', '09:12').toISOString() });
    expect(c2.replies[0].canSend).toBe(false);
    expect(c2.booked).toBe(true);
    expect(b.stats7).toEqual({ replies: 2, good: 0, bad: 0, manualSent: 0, booked: 1, dialogs: 2 });
  });
});

describe('оценки', () => {
  it('👍 и 👎 с комментарием → rop_night_feedback (повторная оценка заменяет), видны в ленте и сводке', async () => {
    const ok = await post('/api/tenant/rop/night/feedback', { conversationId: 'c1', night: '2026-11-05', index: 0, verdict: 'good' }, A);
    expect(ok.statusCode).toBe(200);
    await post('/api/tenant/rop/night/feedback', { conversationId: 'c1', night: '2026-11-05', index: 0, verdict: 'bad', comment: '  не называть цену ' }, A);
    expect(mem.fb).toHaveLength(1);
    expect(mem.fb[0]).toMatchObject({ tenantId: A, verdict: 'bad', comment: 'не называть цену', original: 'Добрый вечер 🌷 Airtouch от 59 990 ₸', replyIndex: 0 });
    const b = (await get('/api/tenant/rop/night', A)).json();
    expect(b.nights[0].dialogs.find((d: any) => d.id === 'c1').replies[0].feedback).toEqual({ verdict: 'bad', comment: 'не называть цену' });
    expect(b.stats7.bad).toBe(1);
    expect((await post('/api/tenant/rop/night/feedback', { conversationId: 'c1', night: '2026-11-05', index: 3, verdict: 'good' }, A)).statusCode).toBe(404);
    expect((await post('/api/tenant/rop/night/feedback', { conversationId: 'c1', night: '05.11', index: 0, verdict: 'good' }, A)).statusCode).toBe(400);
  });
});

describe('отправка клиенту', () => {
  it('салон ещё не ответил — уходит с инстанса проекта, помечается, повторно не уходит', async () => {
    const res = await post('/api/tenant/rop/night/send', { conversationId: 'c1', night: '2026-11-05', index: 0 }, A);
    expect(res.statusCode).toBe(200);
    expect(sent).toEqual([{ instance: `inst-${A}`, to: 'c1@s.whatsapp.net', text: 'Добрый вечер 🌷 Airtouch от 59 990 ₸' }]);
    const d = mem.dialogs.find((x) => x.conversationId === 'c1');
    expect(d.replies[0]).toMatchObject({ sent: true, waId: 'out-1', manualAt: NOW.toISOString() });
    const again = await post('/api/tenant/rop/night/send', { conversationId: 'c1', night: '2026-11-05', index: 0 }, A);
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('already_sent');
    expect(sent).toHaveLength(1);
    expect(mem.fb).toEqual([]);   // без правки — не пример
    const b = (await get('/api/tenant/rop/night', A)).json();
    expect(b.stats7.manualSent).toBe(1);
    expect(b.nights[0].dialogs.find((x: any) => x.id === 'c1').replies[0]).toMatchObject({ sent: true, manual: true, canSend: false });
  });
  it('салон уже ответил — 409 с временем ответа, ничего не уходит', async () => {
    const res = await post('/api/tenant/rop/night/send', { conversationId: 'c2', night: '2026-11-05', index: 0 }, A);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'salon_replied', at: at('06', '09:12').toISOString() });
    expect(sent).toEqual([]);
  });
  it('автоответ Altegio и наш же отправленный ответ — не «салон ответил»', async () => {
    msg(A, 'c1', true, '06', '08:00', 'До визита осталось 3 часа. Ждём вас!');
    dialog(A, 'c3', '05', [r('05', '22:10', 'Первый ответ', { sent: true, waId: 'wa-our-1' }), r('05', '22:30', 'Второй ответ')]);
    msg(A, 'c3', false, '05', '22:00', 'Здравствуйте');
    msg(A, 'c3', true, '05', '22:10', 'Первый ответ', 'wa-our-1');
    msg(A, 'c3', false, '05', '22:20', 'А цена?');
    const b = (await get('/api/tenant/rop/night', A)).json();
    const c3 = b.nights[0].dialogs.find((d: any) => d.id === 'c3');
    expect(c3.salon).toBeNull();
    expect(c3.replies.map((x: any) => x.canSend)).toEqual([false, true]);
    expect((await post('/api/tenant/rop/night/send', { conversationId: 'c1', night: '2026-11-05', index: 0 }, A)).statusCode).toBe(200);
    expect((await post('/api/tenant/rop/night/send', { conversationId: 'c3', night: '2026-11-05', index: 1 }, A)).statusCode).toBe(200);
  });
  it('«Изменить и отправить» — уходит правка, сохраняется как пример «как надо»', async () => {
    const text = 'Добрый вечер! Airtouch — от 59 990 ₸, точную цену мастер скажет на консультации 🌷';
    expect((await post('/api/tenant/rop/night/send', { conversationId: 'c1', night: '2026-11-05', index: 0, text }, A)).statusCode).toBe(200);
    expect(sent[0].text).toBe(text);
    expect(mem.dialogs.find((x) => x.conversationId === 'c1').replies[0]).toMatchObject({ text, edited: true, sent: true });
    expect(mem.fb).toEqual([expect.objectContaining({ tenantId: A, verdict: 'edited', original: 'Добрый вечер 🌷 Airtouch от 59 990 ₸', corrected: text })]);
  });
  it('сбой отправки — 502, ответ остаётся неотправленным', async () => {
    setClientSend(async () => { throw new Error('Evolution 500'); });
    expect((await post('/api/tenant/rop/night/send', { conversationId: 'c1', night: '2026-11-05', index: 0 }, A)).statusCode).toBe(502);
    expect(mem.dialogs.find((x) => x.conversationId === 'c1').replies[0].sent).toBe(false);
  });
});

describe('режим', () => {
  it('off / dry / live меняют только enabled и dryRun; часы и лимит не трогаются; кто/когда записано', async () => {
    expect((await post('/api/tenant/rop/night/settings', { mode: 'live' }, A)).json()).toEqual({ ok: true, mode: 'live' });
    let n = mem.tenants.find((t) => t.id === A).ropNight;
    expect(n).toMatchObject({ enabled: true, dryRun: false, from: 21, to: 9, dailyUsd: 0.5, changedAt: NOW.toISOString() });
    expect(n.changedBy).toContain('дашборд клиента');
    await post('/api/tenant/rop/night/settings', { mode: 'off' }, A);
    n = mem.tenants.find((t) => t.id === A).ropNight;
    expect(n).toMatchObject({ enabled: false, dryRun: true });
    expect((await get('/api/tenant/rop/night', A)).json().mode).toBe('off');
    expect(mem.tenants.find((t) => t.id === B).ropNight).toMatchObject({ enabled: true, dryRun: true });   // чужой проект не тронут
    expect((await post('/api/tenant/rop/night/settings', { mode: 'turbo' }, A)).statusCode).toBe(400);
  });
});
