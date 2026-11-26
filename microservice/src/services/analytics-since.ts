// «Начало аналитики» клиента — день, с которого данные полные (решение владельца 18.10.2026): архив
// до подключения WhatsApp сшить нельзя — история с телефона приходит с дырами и без номеров. Дашборд
// показывает дату явно и помечает период раньше неё.
// Явное значение из админки; иначе у Altegio-клиента — день, когда WhatsApp подключили впервые
// (связка рекламы с записями салона держится только на переписке). У amo/Bitrix связка идёт по UTM
// и от WhatsApp не зависит — без явного значения даты нет.

import { prisma } from '../lib/prisma.ts';
import { almatyDayString } from '../lib/date-window.ts';

export async function analyticsSinceOf(t: { id: string; crmType: string; analyticsSince: Date | null }): Promise<string | null> {
  if (t.analyticsSince) return t.analyticsSince.toISOString().slice(0, 10);
  if (t.crmType !== 'altegio') return null;
  const inst = await prisma.instance.findFirst({
    where: { tenantId: t.id, lastConnectedAt: { not: null } }, // заведённый, но не подключённый номер не в счёт
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });
  return inst ? almatyDayString(Math.floor(inst.createdAt.getTime() / 1000)) : null;
}

/** С какого дня у клиента есть данные: раньше в календаре дашборда выбрать нельзя (решение владельца 28.10.2026:
 *  «только с момента подключения дашборда и WhatsApp или с момента, когда в базу начали поступать лиды»).
 *  Порядок: «Аналитика с» → первая переписка клиента → день подключения проекта. */
export async function dataSinceOf(t: { id: string; crmType: string; analyticsSince: Date | null }): Promise<string | null> {
  const since = await analyticsSinceOf(t);
  if (since) return since;
  const first = await prisma.conversation.findFirst({
    where: { tenantId: t.id, firstMessageAt: { not: null } },
    orderBy: { firstMessageAt: 'asc' },
    select: { firstMessageAt: true },
  });
  if (first?.firstMessageAt) return almatyDayString(Math.floor(first.firstMessageAt.getTime() / 1000));
  const tn = await prisma.tenant.findUnique({ where: { id: t.id }, select: { createdAt: true } });
  return tn ? almatyDayString(Math.floor(tn.createdAt.getTime() / 1000)) : null;
}
