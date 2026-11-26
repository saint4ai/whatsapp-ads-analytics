// Страховка от потери сообщений (P0.4b).
//
// Webhook отдаёт 200 и обрабатывает событие асинхронно (fire-and-forget). Если
// handleMessagesUpsert упал (гонка, pool_timeout, транзиентный сбой БД) — сообщение
// могло не дописаться в Message/Conversation. Но СЫРОЙ payload всегда сохраняется в
// EventLog (setImmediate в handleEvent), поэтому мы можем восстановить пропущенное.
//
// Этот крон сканирует свежие EventLog(event='messages.upsert') и для messageId, которых
// НЕТ в Message, идемпотентно создаёт Message (+ Conversation, если её тоже нет).
//
// Идемпотентность: действуем ТОЛЬКО когда Message отсутствует. Существующим диалогам НЕ
// трогаем messagesCount (чтобы не раздувать счётчик). Атрибуцию не резолвим — этим уже
// занимается source-id-backfill (90-дневное окно). Здесь задача — не потерять сам факт
// сообщения/диалога.

import { prisma } from '../lib/prisma.ts';
import { beat } from '../lib/heartbeat.ts';
import { logger } from '../lib/logger.ts';
import { parseMessageUpsert } from '../services/webhook-parser.ts';
import { jidToPhone, isGroupJid } from '../lib/phone.ts';

const log = logger.child({ component: 'msg-reconcile' });

const CHECK_INTERVAL_MS = 15 * 60 * 1000;      // раз в 15 минут
const FIRST_CHECK_DELAY_MS = 5 * 60 * 1000;    // первый прогон через 5 минут после старта
const LOOKBACK_MS = 6 * 60 * 60 * 1000;        // окно 6 часов (транзиентные сбои ловятся быстро)
const MAX_PER_RUN = 500;                       // кэп на прогон

let timer: NodeJS.Timeout | null = null;

interface ReconcileResult {
  scanned: number;
  recoveredMessages: number;
  recoveredConversations: number;
}

export async function runMessageReconcile(): Promise<ReconcileResult> {
  beat('message-reconcile'); // пульс: страховочная джоба потери сообщений — её застой должен быть виден на /health
  const since = new Date(Date.now() - LOOKBACK_MS);
  const logs = await prisma.eventLog.findMany({
    where: { event: 'messages.upsert', createdAt: { gte: since } },
    select: { payload: true },
    orderBy: { createdAt: 'desc' },
    take: MAX_PER_RUN,
  });
  if (logs.length === 0) return { scanned: 0, recoveredMessages: 0, recoveredConversations: 0 };

  // Кэш инстансов на прогон: instanceName → { id, tenantId } | null (чужой/неактивный).
  const instCache = new Map<string, { id: string; tenantId: string } | null>();
  let recoveredMessages = 0;
  let recoveredConversations = 0;

  for (const row of logs) {
    const payload = row.payload as any;
    if (!payload) continue;
    const parsed = parseMessageUpsert(payload.data ?? payload);
    if (!parsed) continue;
    // Тот же фильтр, что в hot-path: группы/broadcast в БД не пишем.
    if (isGroupJid(parsed.remoteJid) || isGroupJid(parsed.remoteJidAlt)) continue;

    // Уже сохранено при live-обработке — самый частый случай, дёшево (индекс по messageId).
    const exists = await prisma.message.findUnique({ where: { messageId: parsed.messageId }, select: { id: true } });
    if (exists) continue;

    // Резолвим инстанс (кэш на прогон). Пропускаем чужие/неактивные — как это делает handleEvent.
    const instanceName = payload.instance ?? payload.instanceName;
    if (!instanceName) continue;
    if (!instCache.has(instanceName)) {
      const inst = await prisma.instance.findUnique({
        where: { instanceName },
        include: { tenant: { select: { active: true, deletedAt: true } } },
      });
      instCache.set(
        instanceName,
        inst && inst.tenant.active && !inst.tenant.deletedAt ? { id: inst.id, tenantId: inst.tenantId } : null,
      );
    }
    const inst = instCache.get(instanceName);
    if (!inst) continue;

    const phone = jidToPhone(parsed.remoteJid) ?? jidToPhone(parsed.remoteJidAlt);

    // Диалог: если есть — используем, НЕ трогая счётчик; если нет — создаём минимальный.
    let conv = await prisma.conversation.findUnique({
      where: { instanceId_chatId: { instanceId: inst.id, chatId: parsed.remoteJid } },
      select: { id: true },
    });
    if (!conv) {
      try {
        conv = await prisma.conversation.create({
          data: {
            tenantId: inst.tenantId,
            instanceId: inst.id,
            chatId: parsed.remoteJid,
            contactName: parsed.fromMe ? null : (parsed.pushName ?? null),
            contactPhone: phone ?? null,
            contactPushName: parsed.fromMe ? null : (parsed.pushName ?? null),
            firstMessageAt: parsed.timestamp,
            lastMessageAt: parsed.timestamp,
            messagesCount: 1,
          },
          select: { id: true },
        });
        recoveredConversations++;
      } catch {
        // Конкурентно создан — перечитываем.
        conv = await prisma.conversation.findUnique({
          where: { instanceId_chatId: { instanceId: inst.id, chatId: parsed.remoteJid } },
          select: { id: true },
        });
      }
      if (!conv) continue;
    }

    try {
      await prisma.message.create({
        data: {
          tenantId: inst.tenantId,
          messageId: parsed.messageId,
          instanceId: inst.id,
          conversationId: conv.id,
          fromMe: parsed.fromMe,
          type: parsed.type,
          text: parsed.text,
          mediaUrl: parsed.mediaUrl,
          pushName: parsed.pushName,
          sourceAdId: parsed.referral?.sourceId,
          sourceUrl: parsed.referral?.sourceUrl,
          ctwaClid: parsed.referral?.ctwaClid,
          referralData: parsed.referral?.raw as any,
          timestamp: parsed.timestamp,
        },
      });
      recoveredMessages++;
      log.warn({ messageId: parsed.messageId, chatId: parsed.remoteJid }, 'восстановлено потерянное сообщение из EventLog');
    } catch {
      // Гонка с live-обработкой (успела записать между findUnique и create) — ок.
    }
  }

  return { scanned: logs.length, recoveredMessages, recoveredConversations };
}

export function startMessageReconcileCron(): void {
  if (timer) return;
  log.info({ intervalMin: CHECK_INTERVAL_MS / 60000, lookbackH: LOOKBACK_MS / 3600000 }, 'message-reconcile cron started');
  setTimeout(() => {
    runMessageReconcile()
      .then(r => { if (r.recoveredMessages > 0) log.warn(r, 'message-reconcile first run recovered'); })
      .catch(e => log.warn({ err: (e as Error).message }, 'message-reconcile first run failed'));
  }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => {
    runMessageReconcile()
      .then(r => { if (r.recoveredMessages > 0) log.warn(r, 'message-reconcile recovered'); })
      .catch(e => log.warn({ err: (e as Error).message }, 'message-reconcile tick failed'));
  }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopMessageReconcileCron(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
