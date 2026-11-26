// CAPI for Business Messaging (WABA, выкл по умолчанию): поля по требованиям Meta (business_messaging, whatsapp,
// whatsapp_business_account_id, page_id), только стандартные события, без ctwa_clid — только с page_id и телефоном,
// дедуп bm:<dataset>, этапы CRM — той же stagesReachedFor. Плюс понятные ошибки подписки приложения на WABA.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mem = { sent: [] as any[] };
const calls: Array<{ pixel: string; events: any[] }> = [];
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    capiSentEvent: {
      findMany: async ({ where }: any) => mem.sent.filter((s) => s.tenantId === where.tenantId && s.pixelId === where.pixelId),
      createMany: async ({ data }: any) => { mem.sent.push(...data); },
    },
    fxRate: { findFirst: async () => null },
  },
}));
vi.mock('../jobs/fx-rate.ts', () => ({ getFxRates: async () => new Map([[new Date().toISOString().slice(0, 10), new Map([['USD', 500]])]]) }));
vi.mock('./capi.ts', async (orig) => ({
  ...(await orig<typeof import('./capi.ts')>()),
  sendEvents: async (_t: string, pixel: string, events: any[]) => { calls.push({ pixel, events }); return { ok: true, received: events.length }; },
}));

import { buildEvent, hashPhone } from './capi.ts';
import { bmEvent, bmReady, parseCapiBm, CapiBmConfig } from './capi-bm.ts';
import { dispatchBm } from '../jobs/capi-dispatch.ts';
import { subscribeError } from './waba.ts';

beforeEach(() => { mem.sent = []; calls.length = 0; });

describe('событие business_messaging', () => {
  it('action_source=business_messaging, messaging_channel=whatsapp, WABA id, без event_source_url', () => {
    const ev = buildEvent({ eventName: 'QualifiedLead', ctwaClid: 'CLID', phone: '+77011112233', eventId: 'x', messaging: { wabaId: '1443328481000724', pageId: '555' } });
    expect(ev).toMatchObject({ event_name: 'QualifiedLead', action_source: 'business_messaging', messaging_channel: 'whatsapp', event_id: 'x' });
    expect(ev.event_source_url).toBeUndefined();
    expect(ev.user_data).toEqual({ ctwa_clid: 'CLID', ph: [hashPhone('+77011112233')], whatsapp_business_account_id: '1443328481000724', page_id: '555' });
    // прежний режим не изменился
    expect(buildEvent({ eventName: 'X', ctwaClid: 'C' })).toMatchObject({ action_source: 'website', event_source_url: 'https://wa.me/' });
  });
  it('без ctwa_clid — только с page_id и телефоном (иначе Meta отклонит)', () => {
    const base = { eventName: 'Purchase' as const, dealId: 'd1', stageId: 's1', valueUsd: 10 };
    expect(bmEvent({ ...base, phone: '+77011112233', ctwaClid: null }, { wabaId: 'W' })).toBeNull();
    expect(bmEvent({ ...base, phone: '+77011112233', ctwaClid: null }, { wabaId: 'W', pageId: 'P' })).not.toBeNull();
    expect(bmEvent({ ...base, phone: null, ctwaClid: 'C' }, { wabaId: 'W' })!.custom_data).toEqual({ value: 10, currency: 'USD' });
  });
  it('настройка: выключено по умолчанию, только стандартные события', () => {
    expect(parseCapiBm(null)).toMatchObject({ enabled: false, stageMap: {} });
    expect(bmReady(parseCapiBm({ enabled: true, datasetId: '1', wabaId: '2', stageMap: { s: 'QualifiedLead' } }))).toBe(true);
    expect(bmReady(parseCapiBm({ enabled: false, datasetId: '1', wabaId: '2', stageMap: { s: 'QualifiedLead' } }))).toBe(false);
    expect(CapiBmConfig.safeParse({ stageMap: { s: 'WA_ChatEngaged' } }).success).toBe(false);
  });
});

describe('отправка по этапам CRM', () => {
  const meta = new Map([['q', { pipelineId: 'p', sort: 10, kind: 'normal' }], ['won', { pipelineId: 'p', sort: 20, kind: 'won' }]]);
  const cfg = { enabled: true, datasetId: '900', wabaId: 'W', pageId: null, stageMap: { q: 'QualifiedLead' as const, won: 'Purchase' as const } };
  const items = [
    { id: 'deal1', statusId: 'won', pipelineId: 'p', price: 50000, phone: '+77011112233', ctwaClid: 'CLID1' },
    { id: 'deal2', statusId: 'q', pipelineId: 'p', price: 0, phone: '+77011112244', ctwaClid: null },   // без ctwa и page_id — не шлём
  ];
  it('пройденные этапы → стандартные события в датасет WABA, сумма в USD, дедуп bm:<dataset>', async () => {
    const r = await dispatchBm('t1', cfg, items, () => meta, new Set(['won']), false);
    expect(r.sent).toBe(2);
    expect(calls[0].pixel).toBe('900');
    expect(calls[0].events.map((e) => [e.event_name, e.event_id, e.custom_data?.value ?? null])).toEqual([['QualifiedLead', 'bm_deal1_q', null], ['Purchase', 'bm_deal1_won', 100]]);
    expect(mem.sent.every((s) => s.pixelId === 'bm:900')).toBe(true);
    const again = await dispatchBm('t1', cfg, items, () => meta, new Set(['won']), false);
    expect(again).toMatchObject({ sent: 0, alreadySent: 2 });
  });
});

describe('подписка приложения на WABA: понятные ошибки', () => {
  it('права, токен, WABA', () => {
    expect(subscribeError({ code: 200, message: 'Permissions error' }, 403)).toContain('whatsapp_business_management');
    expect(subscribeError({ code: 190 }, 401)).toContain('Токен проекта недействителен');
    expect(subscribeError({ code: 100 }, 400)).toContain('WABA не найден');
    expect(subscribeError(undefined, 500)).toContain('HTTP 500');
  });
});
