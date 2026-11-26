// Telegram Bot API клиент + multi-subscriber broadcast.
// Подписка через deep-link `https://t.me/<username>?start=subscribe` —
// юзер жмёт Start → мы получаем `/start subscribe` в webhook'е → сохраняем chat_id.
//
// Для рассылки алёртов: вызываем `notifyAllSubscribers(text)`.
// Telegram-нить сообщений отправляется параллельно, неактивных подписчиков (block/leave)
// помечаем active=false и больше не дёргаем.

import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { prisma } from '../lib/prisma.ts';

const log = logger.child({ component: 'telegram' });

const TG_API = 'https://api.telegram.org';

export function isTelegramConfigured(): boolean {
  return !!config.TELEGRAM_BOT_TOKEN && !!config.TELEGRAM_BOT_USERNAME;
}

export function deepLinkUrl(start = 'subscribe'): string | null {
  if (!config.TELEGRAM_BOT_USERNAME) return null;
  return `https://t.me/${config.TELEGRAM_BOT_USERNAME}?start=${encodeURIComponent(start)}`;
}

interface TgUser {
  id: number;
  is_bot: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

async function tgApi<T = any>(method: string, body?: unknown, timeoutMs = 8000): Promise<T> {
  if (!config.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN not configured');
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${TG_API}/bot${config.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const json: any = await res.json();
    if (!json.ok) {
      const err = new Error(`Telegram ${method} failed: ${json.description ?? res.statusText}`);
      (err as any).code = json.error_code;
      (err as any).response = json;
      throw err;
    }
    return json.result as T;
  } finally {
    clearTimeout(t);
  }
}

/** Установить webhook у Telegram. Вызывается на старте сервера. */
export async function setWebhook(url: string, secretToken: string): Promise<void> {
  if (!isTelegramConfigured()) return;
  await tgApi('setWebhook', {
    url,
    secret_token: secretToken,
    allowed_updates: ['message'],
    drop_pending_updates: false,
  });
  log.info({ url }, 'telegram webhook set');
}

export async function deleteWebhook(): Promise<void> {
  if (!isTelegramConfigured()) return;
  await tgApi('deleteWebhook', { drop_pending_updates: false });
}

export async function sendMessage(chatId: string | number, text: string, opts: { parse_mode?: 'HTML' | 'MarkdownV2'; disable_web_page_preview?: boolean } = {}): Promise<TgMessage> {
  return tgApi<TgMessage>('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: opts.parse_mode ?? 'HTML',
    disable_web_page_preview: opts.disable_web_page_preview ?? true,
  });
}

/** Обработка входящего update. Вызывается из webhook handler'а. */
export async function handleUpdate(update: TgUpdate): Promise<void> {
  const msg = update.message;
  if (!msg || !msg.text) return;

  const chat = msg.chat;
  const text = msg.text.trim();

  // /start [subscribe|...] — подписка
  if (text === '/start' || text.startsWith('/start ')) {
    const arg = text === '/start' ? '' : text.slice(7).trim();
    await onStartCommand(chat, msg.from, arg);
    return;
  }

  // /stop или /unsubscribe — отписка
  if (text === '/stop' || text === '/unsubscribe') {
    await onStopCommand(chat);
    return;
  }

  // /status — узнать что подключено
  if (text === '/status') {
    await onStatusCommand(chat);
    return;
  }

  // Любое другое — короткая инструкция
  await sendMessage(
    chat.id,
    'Бот сквозной аналитики Orbita. Команды:\n• /start — подписаться на алёрты\n• /stop — отписаться\n• /status — статус подписки',
  ).catch((e) => log.warn({ err: e.message, chatId: chat.id }, 'replyHelp failed'));
}

async function onStartCommand(chat: TgChat, from: TgUser | undefined, _arg: string): Promise<void> {
  // SECURITY: только private chat. В групповом чате бот не должен подписываться,
  // иначе телефон клиента и другие чувствительные данные попадут всем участникам.
  if (chat.type !== 'private') {
    await sendMessage(
      chat.id,
      'Подписка на алёрты возможна только в личном чате с ботом. Откройте бот напрямую: ' +
        (deepLinkUrl('subscribe') ?? ''),
    ).catch(() => undefined);
    log.warn({ chatId: chat.id, chatType: chat.type }, 'rejected subscription from non-private chat');
    return;
  }

  const chatId = String(chat.id);
  // Multi-tenant: deep-link arg = 'tenant_<slug>' резолвится в tenantId, иначе fallback.
  // Phase 5 расширит этот хендлер на полноценный tenant-binding; пока Orbita-default.
  const tenantId = config.DEFAULT_TENANT_ID;
  const sub = await prisma.telegramSubscriber.upsert({
    where: { tenantId_chatId: { tenantId, chatId } },
    create: {
      tenantId,
      chatId,
      username: from?.username ?? chat.username ?? null,
      firstName: from?.first_name ?? chat.first_name ?? null,
      lastName: from?.last_name ?? chat.last_name ?? null,
      active: true,
    },
    update: {
      active: true,
      username: from?.username ?? chat.username ?? undefined,
      firstName: from?.first_name ?? chat.first_name ?? undefined,
      lastName: from?.last_name ?? chat.last_name ?? undefined,
    },
  });

  const name = sub.firstName ?? sub.username ?? 'друг';
  await sendMessage(
    chatId,
    `✅ <b>${escapeHtml(name)}, вы подписаны на алёрты Orbita Dashboard.</b>\n\n` +
      `Будете получать уведомления о:\n` +
      `• отвале WhatsApp-инстанса\n` +
      `• критичных ошибках микросервиса\n\n` +
      `Отписаться: /stop`,
  );
  log.info({ chatId, username: sub.username }, 'subscriber added');
}

async function onStopCommand(chat: TgChat): Promise<void> {
  const chatId = String(chat.id);
  await prisma.telegramSubscriber.updateMany({
    where: { chatId },
    data: { active: false },
  });
  await sendMessage(chatId, 'Отписаны от алёртов. Возврат: /start');
  log.info({ chatId }, 'subscriber unsubscribed');
}

async function onStatusCommand(chat: TgChat): Promise<void> {
  const chatId = String(chat.id);
  const tenantId = config.DEFAULT_TENANT_ID;
  const sub = await prisma.telegramSubscriber.findUnique({
    where: { tenantId_chatId: { tenantId, chatId } },
  });
  if (!sub || !sub.active) {
    await sendMessage(chatId, 'Вы не подписаны. Нажмите /start чтобы получать алёрты.');
    return;
  }
  const since = sub.subscribedAt.toLocaleString('ru-RU');
  await sendMessage(chatId, `Подписка активна с <b>${escapeHtml(since)}</b>.`);
}

/**
 * Разослать сообщение всем активным подписчикам.
 * Возвращает {sent, failed}. Подписчики с 403/Forbidden (бот заблокирован)
 * автоматически переводятся в active=false.
 */
export async function notifyAllSubscribers(text: string, opts: { parse_mode?: 'HTML' } = {}): Promise<{ sent: number; failed: number }> {
  if (!isTelegramConfigured()) return { sent: 0, failed: 0 };
  const subs = await prisma.telegramSubscriber.findMany({ where: { active: true } });
  let sent = 0;
  let failed = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await sendMessage(s.chatId, text, opts);
        sent++;
        await prisma.telegramSubscriber.update({
          where: { id: s.id },
          data: { lastNotifiedAt: new Date() },
        }).catch(() => undefined);
      } catch (e: any) {
        failed++;
        const code = e?.code;
        // 403 = бот заблокирован, 400 при chat not found — деактивируем
        if (code === 403 || (e?.response?.description ?? '').includes('chat not found')) {
          await prisma.telegramSubscriber.update({
            where: { id: s.id },
            data: { active: false },
          }).catch(() => undefined);
          log.info({ chatId: s.chatId, code }, 'subscriber deactivated (blocked/not found)');
        } else {
          log.warn({ err: e?.message, chatId: s.chatId }, 'send failed');
        }
      }
    }),
  );
  log.info({ sent, failed, total: subs.length }, 'broadcast done');
  return { sent, failed };
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!));
}
