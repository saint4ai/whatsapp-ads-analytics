// WhatsApp Cloud API (WABA): подтверждение вебхука (hub.verify_token), подпись X-Hub-Signature-256, разбор
// text/image/referral/statuses, запись теми же функциями, что Evolution (ingestParsed: first-touch атрибуция,
// ctwa_clid, TTFR), идемпотентность по wamid, маркеры исходящих провайдера, маршрутизация по phone_number_id и
// изоляция проектов. БД — память ниже (как RLS: всё по tenantId).

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
import Fastify, { type FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';

const mem = { instances: [] as any[], convs: [] as any[], msgs: [] as any[] };
let seq = 0;
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    instance: {
      findFirst: async ({ where }: any) => {
        const i = mem.instances.find((x) => (where.webhookToken === undefined || x.webhookToken === where.webhookToken)
          && (where.phoneNumberId === undefined || x.phoneNumberId === where.phoneNumberId) && x.kind === where.kind && !x.deletedAt);
        return i ? { ...i, tenant: { active: i.active ?? true, deletedAt: null } } : null;
      },
      update: async ({ where, data }: any) => { const i = mem.instances.find((x) => x.id === where.id); Object.assign(i, data); return i; },
    },
    conversation: {
      upsert: async ({ where, create, update }: any) => {
        const k = where.instanceId_chatId;
        let c = mem.convs.find((x) => x.instanceId === k.instanceId && x.chatId === k.chatId);
        if (!c) { c = { id: `conv${++seq}`, sourceAdId: null, ctwaClid: null, firstResponseAt: null, amoLeadId: null, ...create }; mem.convs.push(c); return { ...c }; }
        const before = { ...c };
        for (const [f, v] of Object.entries(update)) {
          if (v === undefined) continue;
          if (v && typeof v === 'object' && 'increment' in (v as any)) c[f] += (v as any).increment; else c[f] = v;
        }
        return { ...c, firstMessageAt: before.firstMessageAt };
      },
      update: async ({ where, data }: any) => { const c = mem.convs.find((x) => x.id === where.id); for (const [f, v] of Object.entries(data)) if (v !== undefined) c[f] = v; return c; },
      updateMany: async ({ where, data }: any) => { const c = mem.convs.find((x) => x.id === where.id && x.ctwaClid === where.ctwaClid); if (c) Object.assign(c, data); return { count: c ? 1 : 0 }; },
    },
    message: {
      findUnique: async ({ where }: any) => mem.msgs.find((m) => m.messageId === where.messageId) ?? null,
      upsert: async ({ where, create }: any) => { if (!mem.msgs.some((m) => m.messageId === where.messageId)) mem.msgs.push({ ...create }); },
    },
    unmatchedAmoEvent: { findMany: async () => [] },
    eventLog: { create: async () => undefined },
  },
}));
vi.mock('../services/attribution.ts', () => ({
  resolveAttribution: async (adId: string, tenantId: string) => ({ adSetId: 'as1', campaignId: 'c1', creativeId: 'cr1', adName: `Ad ${adId}`, adSetName: 'Set', campaignName: `Camp ${tenantId}`, creativeName: 'Cr', source: 'fb' }),
}));

import { registerWaCloud, handleCloudEvent, signatureOk } from './wa-cloud.ts';
import { parseCloudWebhook, cloudContent } from '../services/cloud-api-parser.ts';
import { encrypt } from '../lib/crypto.ts';
import { classify } from '../services/ai-rop-core.ts';

const TOKEN_A = 'a'.repeat(43); const TOKEN_B = 'b'.repeat(43);
const ts = (s: string) => String(Math.floor(new Date(`2026-11-11T${s}:00+05:00`).getTime() / 1000));
const wh = (pnid: string, value: any) => ({ object: 'whatsapp_business_account', entry: [{ id: '1443328481000724', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '77006263410', phone_number_id: pnid }, ...value } }] }] });
const textMsg = (id: string, from: string, at: string, body: string, extra: any = {}) => ({ from, id, timestamp: ts(at), type: 'text', text: { body }, ...extra });
const instA = () => ({ id: 'iA', tenantId: 'tA', phoneNumberId: 'PN_A', verifyToken: 'verA', appSecretEnc: null, tenant: { active: true, deletedAt: null } });

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify();
  await registerWaCloud(app);
  await app.ready();
});
beforeEach(() => {
  seq = 0; mem.convs = []; mem.msgs = [];
  mem.instances = [
    { id: 'iA', tenantId: 'tA', kind: 'waba', webhookToken: TOKEN_A, verifyToken: 'verA', phoneNumberId: 'PN_A', appSecretEnc: null, deletedAt: null },
    { id: 'iB', tenantId: 'tB', kind: 'waba', webhookToken: TOKEN_B, verifyToken: 'verB', phoneNumberId: 'PN_B', appSecretEnc: encrypt('secretB'), deletedAt: null },
  ];
});

describe('подтверждение вебхука (GET)', () => {
  it('верный verify_token → challenge текстом; неверный или чужой токен URL → 403', async () => {
    const ok = await app.inject({ method: 'GET', url: `/wa/cloud/${TOKEN_A}?hub.mode=subscribe&hub.verify_token=verA&hub.challenge=12345` });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('12345');
    expect((await app.inject({ method: 'GET', url: `/wa/cloud/${TOKEN_A}?hub.mode=subscribe&hub.verify_token=verB&hub.challenge=1` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/wa/cloud/${'z'.repeat(43)}?hub.mode=subscribe&hub.verify_token=verA&hub.challenge=1` })).statusCode).toBe(403);
  });
});

describe('подпись (POST)', () => {
  const body = JSON.stringify(wh('PN_B', { messages: [textMsg('wamid.B1', '77011112233', '10:00', 'Здравствуйте')] }));
  it('app secret задан: верная X-Hub-Signature-256 → 200, неверная или нет → 401', async () => {
    const sig = 'sha256=' + createHmac('sha256', 'secretB').update(body).digest('hex');
    expect(signatureOk(body, sig, 'secretB')).toBe(true);
    expect((await app.inject({ method: 'POST', url: `/wa/cloud/${TOKEN_B}`, payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/wa/cloud/${TOKEN_B}`, payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + 'f'.repeat(64) } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/wa/cloud/${TOKEN_B}`, payload: body, headers: { 'content-type': 'application/json' } })).statusCode).toBe(401);
  });
  it('без секрета — только по неугадываемому токену URL; неизвестный токен → 404; ответ сразу, запись после', async () => {
    const b = JSON.stringify(wh('PN_A', { messages: [textMsg('wamid.A1', '77011112233', '10:00', 'Привет')] }));
    expect((await app.inject({ method: 'POST', url: `/wa/cloud/${TOKEN_A}`, payload: b, headers: { 'content-type': 'application/json' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/wa/cloud/${'q'.repeat(43)}`, payload: b, headers: { 'content-type': 'application/json' } })).statusCode).toBe(404);
    await new Promise((r) => setTimeout(r, 30));
    expect(mem.msgs.map((m) => m.messageId)).toEqual(['wamid.A1']);
    expect(mem.instances[0].lastWebhookAt).toBeInstanceOf(Date);
  });
});

describe('разбор Cloud API', () => {
  it('text / image / audio / interactive / button / reaction → типы Evolution', () => {
    expect(cloudContent({ type: 'text', text: { body: 'Привет' } })).toEqual({ type: 'conversation', text: 'Привет' });
    expect(cloudContent({ type: 'image', image: { caption: 'вот так хочу', id: 'm1' } })).toEqual({ type: 'imageMessage', text: 'вот так хочу' });
    expect(cloudContent({ type: 'audio', audio: { id: 'a1', voice: true } })).toEqual({ type: 'audioMessage' });
    expect(cloudContent({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'b', title: 'Записаться' } } })).toEqual({ type: 'buttonsResponseMessage', text: 'Записаться' });
    expect(cloudContent({ type: 'button', button: { text: 'Да', payload: 'yes' } })).toEqual({ type: 'buttonsResponseMessage', text: 'Да' });
    expect(cloudContent({ type: 'reaction', reaction: { emoji: '👍', message_id: 'x' } })).toEqual({ type: 'reactionMessage', text: '👍' });
    expect(cloudContent({ type: 'sticker', sticker: { id: 's' } })).toEqual({ type: 'stickerMessage' });
  });
  it('имя из contacts, номер из wa_id, referral CTWA, статусы', () => {
    const [b] = parseCloudWebhook(wh('PN_A', {
      contacts: [{ wa_id: '77011112233', profile: { name: 'Айгерим' } }],
      messages: [textMsg('wamid.1', '77011112233', '10:00', 'Хочу на курс', { referral: { source_url: 'https://fb.me/x', source_id: '120200001', source_type: 'ad', headline: 'Курс', body: 'Скидка', ctwa_clid: 'CLID1', media_type: 'image', image_url: 'https://x/img.jpg' } })],
      statuses: [{ id: 'wamid.out1', status: 'sent', timestamp: ts('10:05'), recipient_id: '77011112233' }],
    }));
    expect(b.phoneNumberId).toBe('PN_A');
    expect(b.messages[0]).toMatchObject({ messageId: 'wamid.1', remoteJid: '77011112233@s.whatsapp.net', fromMe: false, pushName: 'Айгерим', type: 'conversation', text: 'Хочу на курс' });
    expect(b.messages[0].referral).toMatchObject({ sourceId: '120200001', ctwaClid: 'CLID1', sourceUrl: 'https://fb.me/x', headline: 'Курс', body: 'Скидка' });
    expect(b.statuses[0]).toMatchObject({ wamid: 'wamid.out1', status: 'sent', recipient: '77011112233' });
    expect(parseCloudWebhook({ object: 'page', entry: [] })).toEqual([]);
  });
});

describe('запись (те же переписки и атрибуция, что у Evolution)', () => {
  it('referral → атрибуция first-touch, ctwa_clid, attributionType=ad; маркер исходящего → время первого ответа', async () => {
    await handleCloudEvent(instA(), wh('PN_A', {
      contacts: [{ wa_id: '77011112233', profile: { name: 'Айгерим' } }],
      messages: [textMsg('wamid.1', '77011112233', '10:00', 'Хочу на курс', { referral: { source_id: '120200001', source_type: 'ad', ctwa_clid: 'CLID1', source_url: 'https://fb.me/x' } })],
    }));
    await handleCloudEvent(instA(), wh('PN_A', { statuses: [{ id: 'wamid.out1', status: 'sent', timestamp: ts('10:07'), recipient_id: '77011112233' }] }));
    const c = mem.convs[0];
    expect(c).toMatchObject({ tenantId: 'tA', instanceId: 'iA', chatId: '77011112233@s.whatsapp.net', contactPhone: '+77011112233', contactName: 'Айгерим', sourceAdId: '120200001', ctwaClid: 'CLID1', attributionType: 'ad', sourceCampaignName: 'Camp tA' });
    expect(c.firstResponseAt).toEqual(new Date(Number(ts('10:07')) * 1000));
    const marker = mem.msgs.find((m) => m.messageId === 'wamid.out1');
    expect(marker).toMatchObject({ fromMe: true, type: 'statusMarker', tenantId: 'tA' });
    expect(marker.text).toBeUndefined();
    // В ИИ-РОП маркер — «салон ответил» (не служебное)
    expect(classify({ fromMe: true, type: 'statusMarker', text: null, timestamp: new Date() })).toBe('salon');
  });
  it('идемпотентность: ретрай вебхука и delivered/read того же wamid не пишут дубли и не растят счётчик', async () => {
    const m1 = wh('PN_A', { messages: [textMsg('wamid.1', '77011112233', '10:00', 'Привет')] });
    await handleCloudEvent(instA(), m1);
    const r = await handleCloudEvent(instA(), m1);
    expect(r.duplicates).toBe(1);
    for (const st of ['sent', 'delivered', 'read']) await handleCloudEvent(instA(), wh('PN_A', { statuses: [{ id: 'wamid.out', status: st, timestamp: ts('10:01'), recipient_id: '77011112233' }] }));
    expect(mem.msgs.filter((m) => m.messageId === 'wamid.out')).toHaveLength(1);
    expect(mem.convs[0].messagesCount).toBe(2);
  });
  it('failed — не ответ (маркер не создаётся)', async () => {
    await handleCloudEvent(instA(), wh('PN_A', { statuses: [{ id: 'wamid.f', status: 'failed', timestamp: ts('10:01'), recipient_id: '77011112233', errors: [{ code: 131047 }] }] }));
    expect(mem.msgs).toEqual([]);
  });
  it('изоляция: один Callback URL на приложение — события уходят номеру по phone_number_id; чужой номер — пропуск', async () => {
    const r = await handleCloudEvent(instA(), {
      object: 'whatsapp_business_account',
      entry: [{ id: 'W', changes: [
        { field: 'messages', value: { metadata: { phone_number_id: 'PN_A' }, messages: [textMsg('wamid.a', '77010000001', '10:00', 'для A')] } },
        { field: 'messages', value: { metadata: { phone_number_id: 'PN_B' }, messages: [textMsg('wamid.b', '77010000002', '10:00', 'для B')] } },
        { field: 'messages', value: { metadata: { phone_number_id: 'PN_X' }, messages: [textMsg('wamid.x', '77010000003', '10:00', 'чужой')] } },
      ] }],
    });
    expect(r).toMatchObject({ messages: 2, skipped: 1 });
    expect(mem.msgs.find((m) => m.messageId === 'wamid.a')).toMatchObject({ tenantId: 'tA', instanceId: 'iA' });
    expect(mem.msgs.find((m) => m.messageId === 'wamid.b')).toMatchObject({ tenantId: 'tB', instanceId: 'iB' });
    expect(mem.msgs.some((m) => m.messageId === 'wamid.x')).toBe(false);
  });
  it('неактивный проект — не пишем', async () => {
    await handleCloudEvent({ ...instA(), tenant: { active: false, deletedAt: null } }, wh('PN_A', { messages: [textMsg('wamid.1', '77011112233', '10:00', 'Привет')] }));
    expect(mem.msgs).toEqual([]);
  });
});
