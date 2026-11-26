// Per-tenant Telegram-уведомления. В отличие от services/telegram.ts (broadcast
// всем активным subscribers, legacy Orbita-путь) — фильтрует подписчиков по tenantId.
//
// Альтернативно — алёрт в один спец-канал клиента (Tenant.tgAlertChatId), без
// per-user-subscribe (для случаев "критическое уведомление в общий чат команды").

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { sendMessage, isTelegramConfigured, notifyAllSubscribers } from './telegram.ts';

const log = logger.child({ component: 'tenant-telegram' });

/**
 * Отправить алёрт в специальный chat tenant'а (Tenant.tgAlertChatId). Подходит
 * для критических уведомлений в общий чат команды клиента.
 */
export async function sendTenantAlert(
  tenantId: string,
  text: string,
  opts: { parse_mode?: 'HTML' } = {},
): Promise<boolean> {
  if (!isTelegramConfigured()) return false;
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!t?.tgAlertChatId) return false;
  try {
    await sendMessage(t.tgAlertChatId, text, opts);
    return true;
  } catch (e) {
    log.warn({ tenantId, chatId: t.tgAlertChatId, err: (e as Error).message }, 'tenant alert send failed');
    return false;
  }
}

/**
 * Алёрт, контент которого несёт данные КОНКРЕТНОГО тенанта (квалы/продажи, статус токенов, пробелы
 * атрибуции, organic-дайджест). Шлём в чат этого тенанта (Tenant.tgAlertChatId).
 *
 * Зачем: раньше такие алёрты уходили notifyAllSubscribers() — broadcast ВСЕМ подписчикам ops-бота без
 * фильтра по тенанту. Пока подписчики = наша команда, это внутренняя рассылка; но в self-serve режиме
 * оператор клиента B получал бы выручку/воронку клиента A. Закрываем до того, как это случится.
 *
 * Фолбэк на ops-подписчиков, если у тенанта чат не задан — иначе алёрт молча пропал бы (агентская
 * модель: тенант без своего чата = наш клиент, и алёрт должен дойти до нас).
 */
export async function alertTenantOrOps(tenantId: string, text: string, opts: { parse_mode?: 'HTML' } = {}): Promise<void> {
  if (await sendTenantAlert(tenantId, text, opts)) return;
  await notifyAllSubscribers(text, opts);
}
