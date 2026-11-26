// Снятие связки WhatsApp-инстанса перед новым pair.
//
// Root-cause обрыва at_academy (device_removed): повторный phone-pair одного номера
// плодил связанные устройства, а старое снималось best-effort (`.catch(()=>{})`).
// Если logout молча падал — устройство оставалось, WhatsApp упирался в лимит и вытеснял
// живую сессию. Здесь unlink делается «жёстко»: ошибки логируются, delete идёт даже при
// упавшем logout (delete сносит auth-state целиком → гарантированно свежая сессия).

import { prisma } from '../lib/prisma.ts';
import { evolution } from './evolution-client.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'instance-cleanup' });

/** Кого гасить при ДОБАВЛЕНИИ нового WhatsApp-инстанса клиенту.
 *  Мульти-устройство: connected-инстансы СОХРАНЯЕМ (у клиента живут несколько номеров),
 *  а брошенные попытки (connecting/error/disconnected) чистим, чтобы не копились.
 *  Раньше connect сносил ВСЕ активные → второй номер убивал первый. Чистая функция — тестируется
 *  без подъёма endpoint'а. Один и тот же НОМЕР от дублей защищает unlinkActiveByPhone (ниже). */
export function instancesToRetireOnConnect<T extends { status: string }>(active: T[]): T[] {
  return active.filter((i) => i.status !== 'connected');
}

/** Снять инстанс с WhatsApp на Evolution-стороне: logout + deleteInstance.
 *  Ошибки не глотаем молча — логируем; delete пробуем даже если logout упал. */
export async function hardUnlink(instanceName: string): Promise<void> {
  try {
    await evolution.logout(instanceName);
  } catch (e) {
    log.warn({ instanceName, err: (e as Error).message }, 'logout упал — продолжаю delete');
  }
  try {
    await evolution.deleteInstance(instanceName);
  } catch (e) {
    log.warn({ instanceName, err: (e as Error).message }, 'deleteInstance упал');
  }
}

/** Перед новым pair снять все активные инстансы с тем же номером (по ВСЕМ тенантам),
 *  чтобы не накапливать связанные устройства. Возвращает число снятых. */
export async function unlinkActiveByPhone(phone: string, excludeInstanceId?: string): Promise<number> {
  const dups = await prisma.instance.findMany({
    where: {
      phoneNumber: phone,
      deletedAt: null,
      kind: 'evolution',   // номер на Cloud API (waba) — не сессия Evolution, его не снимаем
      ...(excludeInstanceId ? { id: { not: excludeInstanceId } } : {}),
    },
  });
  for (const d of dups) {
    await hardUnlink(d.instanceName);
    await prisma.instance.update({ where: { id: d.id }, data: { deletedAt: new Date(), status: 'disconnected' } });
    log.warn({ instanceName: d.instanceName, phone }, 'снят дубль по номеру перед новым pair');
  }
  return dups.length;
}
