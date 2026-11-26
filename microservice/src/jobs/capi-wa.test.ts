// CAPI без CRM (WhatsApp): события на нужном шаге («Начата переписка» — первое входящее, «Переписка состоялась» —
// N содержательных реплик или ответ салона + ответ клиента; «ок», стикеры, автоответ — не в счёт), однократность и
// дедуп (общая capi_sent_events), матч ctwa_clid / номер (@lid без ctwa_clid и без номера — не шлём), выключенное
// событие, только реклама, тестовый код не помечает дедуп, проекты с CRM не трогаем, только кастомные имена.

import { describe, it, expect, beforeEach, vi } from 'vitest';

const mem = { tenants: [] as any[], convs: [] as any[], msgs: [] as any[], sent: [] as any[], log: [] as any[] };
const calls: Array<{ tenantId: string; pixel: string; events: any[]; test?: string }> = [];
let metaOk = true;

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findMany: async ({ where }: any) => mem.tenants.filter((t) => !where.id || t.id === where.id),
      findUnique: async ({ where }: any) => mem.tenants.find((t) => t.id === where.id) ?? null,
    },
    conversation: {
      findMany: async ({ where }: any) => mem.convs.filter((c) => c.tenantId === where.tenantId && c.firstMessageAt >= where.firstMessageAt.gte && !c.chatId.endsWith('@g.us')
        && (!where.OR || c.attributionType === 'ad' || c.ctwaClid || c.sourceAdId)),
      findFirst: async ({ where }: any) => mem.convs.filter((c) => c.tenantId === where.tenantId && (c.ctwaClid || c.contactPhone)).at(-1) ?? null,
    },
    message: { findMany: async ({ where }: any) => mem.msgs.filter((m) => m.conversationId === where.conversationId).sort((a, b) => a.timestamp - b.timestamp) },
    capiSentEvent: {
      findMany: async ({ where }: any) => mem.sent.filter((s) => s.tenantId === where.tenantId && s.pixelId === where.pixelId && where.dealId.in.includes(s.dealId)),
      createMany: async ({ data }: any) => { for (const d of data) if (!mem.sent.some((s) => s.dealId === d.dealId && s.stageId === d.stageId && s.pixelId === d.pixelId)) mem.sent.push(d); },
    },
    capiWaLog: { createMany: async ({ data }: any) => { mem.log.push(...data); }, create: async ({ data }: any) => { mem.log.push(data); } },
  },
}));
vi.mock('../services/capi.ts', async (orig) => ({
  ...(await orig<typeof import('../services/capi.ts')>()),
  sendEvents: async (tenantId: string, pixel: string, events: any[], test?: string) => {
    calls.push({ tenantId, pixel, events, test });
    return metaOk ? { ok: true, received: events.length } : { ok: false, error: 'Invalid parameter', fbtrace: 'Ab1' };
  },
}));
vi.mock('../integrations/status.ts', () => ({ reportIntegration: async () => undefined }));

import { runCapiWa, sendCapiWaTest } from './capi-dispatch.ts';
import { eventNameProblem, hasNoCrm, matchKeys, waEventTimes, CapiWaConfig, parseCapiWa } from '../services/capi-wa.ts';
import { hashPhone } from '../services/capi.ts';

const NOW = new Date('2026-11-10T15:00:00+05:00');
const at = (hm: string, d = '10') => new Date(`2026-11-${d}T${hm}:00+05:00`);
const m = (conv: string, fromMe: boolean, hm: string, text: string | null, type = 'conversation') => mem.msgs.push({ conversationId: conv, fromMe, type, text, timestamp: at(hm) });
const cfg = (over: any = {}) => ({ enabled: true, engagedMin: 3, adsOnly: true, since: at('09:00').toISOString(), events: { start: { on: true, name: 'WA_ChatStarted' }, engaged: { on: true, name: 'WA_ChatEngaged' } }, ...over });

beforeEach(() => {
  mem.convs = []; mem.msgs = []; mem.sent = []; mem.log = []; calls.length = 0; metaOk = true;
  mem.tenants = [
    { id: 't1', slug: 'nocrm', crmType: 'amocrm', amoAccessTokenEnc: null, bitrixWebhookUrlEnc: null, capiPixelId: '111', capiWa: cfg() },
    { id: 'crm', slug: 'withcrm', crmType: 'amocrm', amoAccessTokenEnc: 'enc', bitrixWebhookUrlEnc: null, capiPixelId: '222', capiWa: cfg() },
  ];
});
function conv(id: string, over: any = {}, tenantId = 't1') {
  mem.convs.push({ id, tenantId, chatId: '77011234567@s.whatsapp.net', contactPhone: '+77011234567', ctwaClid: 'CLID-' + id, attributionType: 'ad', sourceAdId: 'ad1', firstMessageAt: at('10:00'), ...over });
}
const sentNames = () => calls.flatMap((c) => c.events.map((e) => e.event_name));

describe('когда случаются события', () => {
  it('start — первое входящее; engaged — 3-я содержательная реплика («ок», стикер, служебные не в счёт)', () => {
    const msgs = [
      { fromMe: false, type: 'conversation', text: 'Здравствуйте, сколько стоит?', timestamp: at('10:00') },
      { fromMe: false, type: 'conversation', text: 'ок', timestamp: at('10:01') },
      { fromMe: false, type: 'stickerMessage', text: null, timestamp: at('10:02') },
      { fromMe: false, type: 'conversation', text: 'А на длинные?', timestamp: at('10:03') },
      { fromMe: false, type: 'conversation', text: 'Есть время завтра?', timestamp: at('10:05') },
    ];
    const t = waEventTimes(msgs, 3);
    expect(t.start).toEqual(at('10:00'));
    expect(t.engaged).toEqual(at('10:05'));
  });
  it('салон ответил (живой, не автоответ) и клиент ответил на ответ → engaged раньше порога', () => {
    const t = waEventTimes([
      { fromMe: false, type: 'conversation', text: 'Сколько стоит?', timestamp: at('10:00') },
      { fromMe: true, type: 'conversation', text: 'Здравствуйте! Спасибо за обращение', timestamp: at('10:00') },   // автоответ — секунды
      { fromMe: false, type: 'conversation', text: 'Жду ответа', timestamp: at('10:02') },
      { fromMe: true, type: 'conversation', text: 'Тотал блонд 49 990 ₸', timestamp: at('10:20') },
      { fromMe: false, type: 'conversation', text: 'А завтра можно?', timestamp: at('10:25') },
    ], 5);
    expect(t.engaged).toEqual(at('10:25'));
  });
  it('автоответ сразу после реплики — не «салон ответил»', () => {
    const t = waEventTimes([
      { fromMe: false, type: 'conversation', text: 'Сколько стоит?', timestamp: at('10:00') },
      { fromMe: true, type: 'conversation', text: 'Здравствуйте! Мы скоро ответим', timestamp: new Date(at('10:00').getTime() + 5000) },
      { fromMe: false, type: 'conversation', text: 'Жду', timestamp: at('10:02') },
    ], 5);
    expect(t.engaged).toBeUndefined();
  });
});

describe('ключи матча и имена событий', () => {
  it('@lid без ctwa_clid и без номера — нечем; @lid с ctwa_clid — только ctwa_clid; номер из jid', () => {
    expect(matchKeys({ chatId: '1234567890@lid', contactPhone: null, ctwaClid: null })).toBeNull();
    expect(matchKeys({ chatId: '1234567890@lid', contactPhone: null, ctwaClid: 'X' })).toEqual({ phone: null, ctwaClid: 'X' });
    expect(matchKeys({ chatId: '77011234567@s.whatsapp.net', contactPhone: null, ctwaClid: null })).toEqual({ phone: '77011234567', ctwaClid: null });
  });
  it('стандартные события Meta запрещены, только латиница/цифры/«_», по умолчанию WA_ChatStarted / WA_ChatEngaged', () => {
    expect(eventNameProblem('Lead')).toContain('стандартное событие Meta');
    expect(eventNameProblem('purchase')).toContain('стандартное событие Meta');
    expect(eventNameProblem('Начало')).toContain('латиница');
    expect(eventNameProblem('WA_ChatStarted')).toBeNull();
    expect(CapiWaConfig.safeParse({ events: { start: { on: true, name: 'Contact' } } }).success).toBe(false);
    expect(parseCapiWa({}).events).toEqual({ start: { on: true, name: 'WA_ChatStarted' }, engaged: { on: true, name: 'WA_ChatEngaged' } });
  });
  it('нет CRM: amo/Bitrix не подключены или тип пуст; Altegio и подключённая amo — CRM', () => {
    expect(hasNoCrm({ crmType: 'amocrm', amoAccessTokenEnc: null })).toBe(true);
    expect(hasNoCrm({ crmType: 'none' })).toBe(true);
    expect(hasNoCrm({ crmType: '' })).toBe(true);
    expect(hasNoCrm({ crmType: 'amocrm', amoAccessTokenEnc: 'x' })).toBe(false);
    expect(hasNoCrm({ crmType: 'altegio' })).toBe(false);
    expect(hasNoCrm({ crmType: 'bitrix24', bitrixWebhookUrlEnc: null })).toBe(true);
  });
});

describe('отправка (общие buildEvent / sendEvents / capi_sent_events)', () => {
  it('события на нужном шаге: сначала только start, после 3-й реплики — engaged; каждое один раз', async () => {
    conv('c1');
    m('c1', false, '10:00', 'Здравствуйте, сколько стоит?');
    await runCapiWa({ now: NOW });
    expect(sentNames()).toEqual(['WA_ChatStarted']);
    const e = calls[0].events[0];
    expect(e).toMatchObject({ action_source: 'website', event_id: 'wa_c1_start', event_time: Math.floor(at('10:00').getTime() / 1000) });
    expect(e.user_data).toEqual({ ctwa_clid: 'CLID-c1', ph: [hashPhone('+77011234567')] });
    expect(calls[0].pixel).toBe('111');
    m('c1', false, '10:05', 'А на длинные?');
    m('c1', false, '10:06', 'Есть время завтра?');
    await runCapiWa({ now: NOW });
    expect(sentNames()).toEqual(['WA_ChatStarted', 'WA_ChatEngaged']);
    await runCapiWa({ now: NOW });
    expect(calls).toHaveLength(2);   // однократно: дедуп по capi_sent_events
    expect(mem.sent.map((s) => `${s.dealId}|${s.stageId}`)).toEqual(['wa:c1|wa_start', 'wa:c1|wa_engaged']);
    expect(mem.log.map((l) => [l.eventName, l.ok, l.response])).toEqual([['WA_ChatStarted', true, 'events_received: 1'], ['WA_ChatEngaged', true, 'events_received: 1']]);
  });
  it('без ctwa_clid и без номера (@lid) — не шлём и не помечаем; @lid с ctwa_clid — шлём только с ctwa_clid', async () => {
    conv('lid0', { chatId: '555@lid', contactPhone: null, ctwaClid: null, attributionType: 'ad' });
    conv('lid1', { chatId: '556@lid', contactPhone: null, ctwaClid: 'CLID-L' });
    m('lid0', false, '10:00', 'Привет'); m('lid1', false, '10:00', 'Привет');
    const r = await runCapiWa({ now: NOW });
    expect(r.noKey).toBe(1);
    expect(calls[0].events.map((e) => e.event_id)).toEqual(['wa_lid1_start']);
    expect(calls[0].events[0].user_data).toEqual({ ctwa_clid: 'CLID-L' });
    expect(mem.sent.some((s) => s.dealId === 'wa:lid0')).toBe(false);
  });
  it('выключенное событие не шлём; только реклама по умолчанию; «все переписки» — опция', async () => {
    mem.tenants[0].capiWa = cfg({ events: { start: { on: false, name: 'WA_ChatStarted' }, engaged: { on: true, name: 'WA_ChatEngaged' } } });
    conv('ad'); conv('org', { attributionType: 'organic', ctwaClid: null, sourceAdId: null });
    for (const c of ['ad', 'org']) { m(c, false, '10:00', 'Раз вопрос'); m(c, false, '10:01', 'Два вопрос'); m(c, false, '10:02', 'Три вопрос'); }
    await runCapiWa({ now: NOW });
    expect(calls[0].events.map((e) => e.event_id)).toEqual(['wa_ad_engaged']);
    mem.tenants[0].capiWa = cfg({ adsOnly: false });
    await runCapiWa({ now: NOW });
    expect(calls[1].events.map((e) => e.event_id).sort()).toEqual(['wa_ad_start', 'wa_org_engaged', 'wa_org_start']);
  });
  it('проекты с CRM не трогаем; выключенный режим не шлёт; переписки до включения не шлём', async () => {
    conv('x', {}, 'crm'); m('x', false, '10:00', 'Привет');
    conv('old', { firstMessageAt: at('08:00') }); m('old', false, '08:00', 'Привет');
    await runCapiWa({ now: NOW });
    expect(calls).toEqual([]);
    mem.tenants[0].capiWa = cfg({ enabled: false });
    conv('c2'); m('c2', false, '10:00', 'Привет');
    await runCapiWa({ now: NOW });
    expect(calls).toEqual([]);
  });
  it('Meta отклонила — дедуп не помечен (уйдёт в следующий такт), ответ Meta в журнале', async () => {
    metaOk = false;
    conv('c1'); m('c1', false, '10:00', 'Привет');
    const r = await runCapiWa({ now: NOW });
    expect(r.failed).toBe(1);
    expect(mem.sent).toEqual([]);
    expect(mem.log[0]).toMatchObject({ ok: false, response: 'Invalid parameter (fbtrace Ab1)' });
  });
  it('тестовое событие: test_event_code, дедуп не помечает, пишется в журнал', async () => {
    conv('c1');
    const r = await sendCapiWaTest('t1', 'TEST123');
    expect(r).toMatchObject({ ok: true, eventName: 'WA_ChatStarted', matchedBy: 'ctwa_clid' });
    expect(calls[0].test).toBe('TEST123');
    expect(mem.sent).toEqual([]);
    expect(mem.log[0]).toMatchObject({ test: true, ok: true });
  });
});

describe('CAPI · WhatsApp при подключённой CRM', () => {
  it('waAllowed: без CRM — да; Altegio — только с withCrm', async () => {
    const { waAllowed } = await import('../services/capi-wa.ts');
    expect(waAllowed({ crmType: null, capiWa: {} })).toBe(true);
    expect(waAllowed({ crmType: 'altegio', capiWa: {} })).toBe(false);
    expect(waAllowed({ crmType: 'altegio', capiWa: { withCrm: true } })).toBe(true);
  });
});
