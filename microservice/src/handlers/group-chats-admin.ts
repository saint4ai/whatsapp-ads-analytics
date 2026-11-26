// Админка → вкладка «Групповые чаты»: просмотр (только чтение) групп WhatsApp-номеров клиента
// из хранилища Evolution. Личные переписки с клиентами салона — во вкладке «Переписки»; здесь
// только группы (@g.us), чтобы эндпоинт не стал обходным путём к личным чатам.
//
//   GET /admin/tenants/:id/group-chats            — номера клиента и их группы
//   GET /admin/tenants/:id/group-chats/messages   — страница ленты группы (от новых к старым)
//
// Границы: номер — только инстанс ЭТОГО клиента; чат — только группа, в которой номер состоит.
// Каждое открытие пишется в лог (кто какой чат смотрел — для разбора, если спросят).

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { requireAuth } from './admin.ts';
import { evolution } from '../services/evolution-client.ts';
import { mapEvoMessage } from '../services/group-chat-view.ts';

const log = logger.child({ component: 'group-chats-admin' });
const PER_PAGE = 50;

async function tenantInstances(tenantId: string) {
  return prisma.instance.findMany({
    where: { tenantId, deletedAt: null, kind: 'evolution' },
    select: { instanceName: true, phoneNumber: true, status: true },
    orderBy: { createdAt: 'asc' },
  });
}

export async function registerGroupChatsAdmin(app: FastifyInstance): Promise<void> {
  app.get('/admin/tenants/:id/group-chats', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const own = await tenantInstances(id);
    const instances = await Promise.all(own.map(async (i) => {
      if (i.status !== 'connected') return { ...i, groups: [], error: 'номер не подключён' };
      try {
        const groups = await evolution.fetchGroups(i.instanceName);
        groups.sort((a, b) => a.subject.localeCompare(b.subject, 'ru'));
        return { ...i, groups };
      } catch (e) { return { ...i, groups: [], error: (e as Error).message.slice(0, 200) }; }
    }));
    return { instances };
  });

  app.get('/admin/tenants/:id/group-chats/messages', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const q = z.object({
      instance: z.string().min(1).max(80),
      jid: z.string().regex(/^[\d-]+@g\.us$/),
      page: z.coerce.number().int().min(1).max(10_000).default(1),
    }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'нужны номер и групповой чат' });
    const own = await tenantInstances(id);
    if (!own.some(i => i.instanceName === q.data.instance)) return reply.code(400).send({ error: 'номер не подключён к этому клиенту' });
    try {
      const groups = await evolution.fetchGroups(q.data.instance);
      const group = groups.find(g => g.id === q.data.jid);
      if (!group) return reply.code(404).send({ error: 'номер не состоит в этой группе' });
      const r = await evolution.findChatMessages(q.data.instance, q.data.jid, q.data.page, PER_PAGE);
      log.info({ tenantId: id, instance: q.data.instance, jid: q.data.jid, subject: group.subject, page: q.data.page }, 'group chat opened in admin');
      return {
        subject: group.subject, size: group.size,
        total: r.total, pages: r.pages, page: r.page,
        messages: r.records.map(mapEvoMessage).filter(Boolean),
      };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message.slice(0, 200) }); }
  });
}
