// Вкладка «Баланс кабинета»: границы, которые нельзя нарушить. Сообщение уходит ОТ номера клиента
// в чат с клиентом — значит, номер только свой, кабинет только свой, отправка только в сохранённую
// группу, включить без выбранного чата нельзя, смена чата сбрасывает отметки «уже предупредили».
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

let saved: any = null;
const updates: any[] = [];
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async () => ({ id: 't1', name: 'Luma', slug: 'luma', balanceAlert: saved }),
      update: async ({ data }: any) => { updates.push(data); saved = data.balanceAlert; return {}; },
    },
    instance: { findMany: async () => [{ instanceName: 'luma_9b536a', phoneNumber: '+77070000000', status: 'connected' }] },
  },
}));
vi.mock('./admin.ts', () => ({ requireAuth: () => true }));
vi.mock('../services/tenant-fb.ts', () => ({ getFbAdAccounts: async () => ['act_111'] }));
const sendText = vi.fn(async (_i: string, _to: string, _t: string): Promise<unknown> => ({ key: { id: 'MSG1' } }));
const fetchGroups = vi.fn(async (_i: string) => [{ id: 'g2@g.us', subject: 'Админы Luma', size: 10 }, { id: 'g1@g.us', subject: 'Luma и Радар', size: 15 }]);
vi.mock('../services/evolution-client.ts', () => ({ evolution: {
  sendText: (i: string, to: string, t: string) => sendText(i, to, t),
  fetchGroups: (i: string) => fetchGroups(i),
} }));
vi.mock('../services/ad-balance-fb.ts', () => ({ readAdBalance: async () => ({
  status: 1, balanceCents: 51, currency: 'USD', perDayCents: 12832,
  remaining: { remainingCents: 28906, anchorAt: '2026-10-31T19:48:10+0000', addedCents: 65000, chargedCents: 36043 },
}) }));

import { registerBalanceAlertAdmin } from './balance-alert-admin.ts';

let app: FastifyInstance;
beforeAll(async () => { app = Fastify(); await app.register(registerBalanceAlertAdmin); await app.ready(); });
beforeEach(() => { saved = null; updates.length = 0; sendText.mockClear(); fetchGroups.mockClear(); });

const BASE = { enabled: true, adAccount: 'act_111', instance: 'luma_9b536a', groupJid: 'g1@g.us', thresholdUsd: -100 };
const put = (body: object) => app.inject({ method: 'PUT', url: '/admin/tenants/t1/balance-alert', payload: body });

describe('PUT /balance-alert', () => {
  it('полная настройка сохраняется', async () => {
    const r = await put(BASE);
    expect(r.statusCode).toBe(200);
    expect(updates[0].balanceAlert).toMatchObject({ ...BASE, state: {} });
  });

  it('включить без чата нельзя; черновик без чата (выключено) — можно', async () => {
    expect((await put({ ...BASE, groupJid: '' })).statusCode).toBe(400);
    expect(updates).toHaveLength(0);
    expect((await put({ ...BASE, enabled: false, groupJid: '' })).statusCode).toBe(200);
  });

  it('чужой номер или чужой кабинет — 400, ничего не пишем', async () => {
    expect((await put({ ...BASE, instance: 'other_client_inst' })).statusCode).toBe(400);
    expect((await put({ ...BASE, adAccount: 'act_999' })).statusCode).toBe(400);
    expect(updates).toHaveLength(0);
  });

  it('тот же кабинет и чат — отметки «уже предупредили» сохраняются; сменили чат — сбрасываются', async () => {
    saved = { ...BASE, state: { lowAt: '2026-11-04T07:00:00.000Z' } };
    await put({ ...BASE, thresholdUsd: -150 });
    expect(updates[0].balanceAlert.state.lowAt).toBe('2026-11-04T07:00:00.000Z');
    await put({ ...BASE, groupJid: 'g2@g.us' });
    expect(updates[1].balanceAlert.state).toEqual({});
  });
});

describe('POST /balance-alert/send', () => {
  it('уходит от сохранённого номера в сохранённую группу', async () => {
    saved = { ...BASE, state: {} };
    const r = await app.inject({ method: 'POST', url: '/admin/tenants/t1/balance-alert/send', payload: { text: 'Привет' } });
    expect(r.statusCode).toBe(200);
    expect(sendText).toHaveBeenCalledWith('luma_9b536a', 'g1@g.us', 'Привет');
  });

  it('без сохранённой группы или с чужим номером в конфиге — не отправляем', async () => {
    saved = { ...BASE, groupJid: '' };
    expect((await app.inject({ method: 'POST', url: '/admin/tenants/t1/balance-alert/send', payload: { text: 'x' } })).statusCode).toBe(400);
    saved = { ...BASE, instance: 'other_client_inst' };
    expect((await app.inject({ method: 'POST', url: '/admin/tenants/t1/balance-alert/send', payload: { text: 'x' } })).statusCode).toBe(400);
    expect(sendText).not.toHaveBeenCalled();
  });

  it('пустой текст — 400', async () => {
    saved = { ...BASE };
    expect((await app.inject({ method: 'POST', url: '/admin/tenants/t1/balance-alert/send', payload: { text: '   ' } })).statusCode).toBe(400);
  });
});

describe('GET /balance-alert/groups и /status, POST /intro', () => {
  it('группы только своего номера, по алфавиту', async () => {
    const r = await app.inject({ method: 'GET', url: '/admin/tenants/t1/balance-alert/groups?instance=luma_9b536a' });
    expect(r.json().groups.map((g: any) => g.subject)).toEqual(['Luma и Радар', 'Админы Luma'].sort((a, b) => a.localeCompare(b, 'ru')));
    expect((await app.inject({ method: 'GET', url: '/admin/tenants/t1/balance-alert/groups?instance=other_client_inst' })).statusCode).toBe(400);
  });

  it('status: остаток, расход и прогноз пересечения порога', async () => {
    const r = await app.inject({ method: 'GET', url: '/admin/tenants/t1/balance-alert/status?adAccount=act_111&thresholdUsd=-100' });
    const s = r.json();
    expect(s.remainingCents).toBe(28906);
    expect(s.perDayCents).toBe(12832);
    expect(s.crossed).toBe(false);
    expect(typeof s.crossWhen).toBe('string');
  });

  it('intro: текст по сохранённому порогу, без отправки', async () => {
    saved = { ...BASE };
    const r = await app.inject({ method: 'POST', url: '/admin/tenants/t1/balance-alert/intro' });
    expect(r.json().text).toContain('реклама уйдёт в долг на 100 $');
    expect(sendText).not.toHaveBeenCalled();
  });
});
