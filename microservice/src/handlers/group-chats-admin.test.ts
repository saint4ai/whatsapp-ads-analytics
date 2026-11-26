// «Групповые чаты»: границы эндпоинта — только номера этого клиента, только группы (@g.us), только
// те, где номер состоит. Личные чаты через этот путь не читаются.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', () => ({
  prisma: { instance: { findMany: async () => [
    { instanceName: 'luma_9b536a', phoneNumber: '+77070000000', status: 'connected' },
    { instanceName: 'luma_old', phoneNumber: null, status: 'disconnected' },
  ] } },
}));
vi.mock('./admin.ts', () => ({ requireAuth: () => true }));
const findMessages = vi.fn(async (_i: string, _jid: string, page: number, _per: number) => ({ total: 120, pages: 3, page, records: [
  { key: { id: 'A', fromMe: false, participantAlt: '77071234567@s.whatsapp.net' }, pushName: 'Айгерим', messageType: 'conversation', message: { conversation: 'новое' }, messageTimestamp: 1793512921 },
  { key: { id: 'B', fromMe: false }, messageType: 'protocolMessage', message: {}, messageTimestamp: 1793512900 },
] }));
const fetchGroups = vi.fn(async (_i: string) => [{ id: '120363401213049425@g.us', subject: 'Менеджеры ОП', size: 6 }, { id: '1@g.us', subject: 'Админы', size: 10 }]);
vi.mock('../services/evolution-client.ts', () => ({ evolution: {
  fetchGroups: (i: string) => fetchGroups(i),
  findChatMessages: (i: string, j: string, p: number, per: number) => findMessages(i, j, p, per),
} }));

import { registerGroupChatsAdmin } from './group-chats-admin.ts';

let app: FastifyInstance;
beforeAll(async () => { app = Fastify(); await app.register(registerGroupChatsAdmin); await app.ready(); });
beforeEach(() => { findMessages.mockClear(); fetchGroups.mockClear(); });

const msgs = (q: string) => app.inject({ method: 'GET', url: `/admin/tenants/t1/group-chats/messages?${q}` });

describe('GET /group-chats', () => {
  it('группы подключённых номеров по алфавиту; у отключённого — пометка, Evolution не дёргаем', async () => {
    const r = (await app.inject({ method: 'GET', url: '/admin/tenants/t1/group-chats' })).json();
    expect(r.instances[0].groups.map((g: any) => g.subject)).toEqual(['Админы', 'Менеджеры ОП']);
    expect(r.instances[1]).toMatchObject({ groups: [], error: 'номер не подключён' });
    expect(fetchGroups).toHaveBeenCalledTimes(1);
  });
});

describe('GET /group-chats/messages', () => {
  it('лента группы: страница, всего, служебные отфильтрованы', async () => {
    const r = await msgs('instance=luma_9b536a&jid=120363401213049425@g.us&page=2');
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b).toMatchObject({ subject: 'Менеджеры ОП', total: 120, pages: 3, page: 2 });
    expect(b.messages).toHaveLength(1);
    expect(b.messages[0]).toMatchObject({ author: 'Айгерим', phone: '+77071234567', text: 'новое' });
    expect(findMessages).toHaveBeenCalledWith('luma_9b536a', '120363401213049425@g.us', 2, 50);
  });

  it('личный чат (не @g.us) — 400, Evolution не трогаем', async () => {
    expect((await msgs('instance=luma_9b536a&jid=77071234567@s.whatsapp.net')).statusCode).toBe(400);
    expect(findMessages).not.toHaveBeenCalled();
  });

  it('чужой номер — 400', async () => {
    expect((await msgs('instance=other_client&jid=1@g.us')).statusCode).toBe(400);
    expect(findMessages).not.toHaveBeenCalled();
  });

  it('группа, в которой номер не состоит — 404', async () => {
    expect((await msgs('instance=luma_9b536a&jid=999@g.us')).statusCode).toBe(404);
    expect(findMessages).not.toHaveBeenCalled();
  });
});
