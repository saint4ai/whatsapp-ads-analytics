// Клиентский Telegram-бот отчётов по таргету — ОТДЕЛЬНЫЙ бот/токен от ops-алёртов
// (services/telegram.ts). Онбординг по коду-паролю: юзер жмёт Start → вводит код клиента
// (по hmac Tenant.reportAccessCodeHash) → подписываем его в report_subscribers на отчёты тенанта.
//
// Фаза A: подключение (/start, ввод кода, /stop, /status). Рассылка отчётов и расписание —
// последующие фазы (report-render / report-scheduler).

import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { prisma } from '../lib/prisma.ts';
import { hmacKey } from '../lib/crypto.ts';
import { buildReport } from './report-render.ts';

const log = logger.child({ component: 'report-bot' });

const TG_API = 'https://api.telegram.org';
const TG_PACING_MS = 50; // ~20 msg/sec — буфер ниже лимита бота (30/sec)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Кнопки вместо слэш-команд. Reply-клавиатура: тап по кнопке шлёт её текст обычным
// сообщением → ловим в диспетчере (без callback_query). Персистентна — висит всегда.
const BTN_REPORT = '📊 Отчёт сейчас';
const BTN_STATUS = '📋 Мои подписки';
const BTN_STOP = '🔕 Отписаться';
const MAIN_KEYBOARD = {
  keyboard: [[{ text: BTN_REPORT }]],
  resize_keyboard: true,
  is_persistent: true,
};
const REMOVE_KEYBOARD = { remove_keyboard: true };

export function isReportBotConfigured(): boolean {
  return !!config.REPORT_BOT_TOKEN;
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
export interface ReportTgUpdate {
  update_id: number;
  message?: TgMessage;
}

async function tgApi<T = any>(method: string, body?: unknown, timeoutMs = 8000): Promise<T> {
  if (!config.REPORT_BOT_TOKEN) throw new Error('REPORT_BOT_TOKEN not configured');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${TG_API}/bot${config.REPORT_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const json: any = await res.json();
    if (!json.ok) {
      const err = new Error(`ReportBot ${method} failed: ${json.description ?? res.statusText}`);
      (err as any).code = json.error_code;
      (err as any).response = json;
      throw err;
    }
    return json.result as T;
  } finally {
    clearTimeout(t);
  }
}

/** Установить webhook у report-бота. Вызывается на старте сервера. */
export async function setReportWebhook(url: string, secretToken: string): Promise<void> {
  if (!isReportBotConfigured()) return;
  await tgApi('setWebhook', { url, secret_token: secretToken, allowed_updates: ['message'], drop_pending_updates: false });
  log.info({ url }, 'report-bot webhook set');
}

export async function sendReportMessage(
  chatId: string | number,
  text: string,
  opts: { parse_mode?: 'HTML'; disable_web_page_preview?: boolean; reply_markup?: unknown } = {},
): Promise<void> {
  await tgApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: opts.parse_mode ?? 'HTML',
    disable_web_page_preview: opts.disable_web_page_preview ?? true,
    ...(opts.reply_markup ? { reply_markup: opts.reply_markup } : {}),
  });
}

/** Диспетчер входящего update (из report-webhook). */
export async function handleReportUpdate(update: ReportTgUpdate): Promise<void> {
  const msg = update.message;
  if (!msg || !msg.text) return;
  const text = msg.text.trim();

  // Ссылка t.me/<бот>?start=<код> присылает «/start <код>» — подписываем сразу, без ручного ввода.
  if (text.startsWith('/start ') && text.slice(7).trim()) return onCodeAttempt(msg.chat, msg.from, text.slice(7).trim());
  if (text === '/start' || text.startsWith('/start ')) return onStart(msg.chat, msg.from);
  if (text === '/stop' || text === '/unsubscribe' || text === BTN_STOP) return onStop(msg.chat);
  if (text === '/status' || text === BTN_STATUS) return onStatus(msg.chat);
  if (text === '/report' || text === BTN_REPORT) return onReportNow(msg.chat);
  // Любой другой текст трактуем как попытку ввода кода-пароля (stateless онбординг).
  return onCodeAttempt(msg.chat, msg.from, text);
}

async function onStart(chat: TgChat, _from: TgUser | undefined): Promise<void> {
  if (chat.type !== 'private') {
    await sendReportMessage(chat.id, 'Отчёты доступны только в личном чате с ботом. Откройте бот напрямую.').catch(() => undefined);
    return;
  }
  await sendReportMessage(
    chat.id,
    '👋 <b>Бот отчётов по рекламе.</b>\n\n' +
      'Введите <b>код доступа</b>, который дал вам менеджер — и всё. ' +
      'Дальше отчёты по рекламным кампаниям будут приходить сюда <b>автоматически</b>, ничего запрашивать не нужно.\n\n' +
      'Просто отправьте код сообщением.',
    { reply_markup: REMOVE_KEYBOARD },
  );
}

async function onCodeAttempt(chat: TgChat, from: TgUser | undefined, raw: string): Promise<void> {
  if (chat.type !== 'private') {
    await sendReportMessage(chat.id, 'Подключение возможно только в личном чате с ботом.').catch(() => undefined);
    return;
  }
  const tenant = await validateAccessCode(raw);
  if (!tenant) {
    await sendReportMessage(
      chat.id,
      '❌ Код не распознан. Проверьте и отправьте ещё раз, либо запросите актуальный код у менеджера.',
    );
    log.info({ chatId: chat.id }, 'invalid access code attempt');
    return;
  }
  await subscribe(tenant.id, chat, from);
  await sendReportMessage(
    chat.id,
    `✅ <b>Готово, вы подписаны на отчёты «${escapeHtml(tenant.name)}».</b>\n` +
      'Каждый день в 08:00 — сводка за вчера, по понедельникам — за неделю, 1-го числа — за месяц.\n' +
      `Кнопка «${BTN_REPORT}» пришлёт отчёт в любой момент.`,
    { reply_markup: MAIN_KEYBOARD },
  );
  log.info({ chatId: chat.id, tenantId: tenant.id }, 'report subscriber added');
}

/** Код-пароль → тенант (или null). Нормализация: trim. Код уникален по всем тенантам. */
export async function validateAccessCode(code: string): Promise<{ id: string; name: string } | null> {
  const norm = code.trim();
  if (!norm) return null;
  const t = await prisma.tenant.findUnique({
    where: { reportAccessCodeHash: hmacKey(norm) }, // по hmac — плейнтекста кода в БД больше нет
    select: { id: true, name: true, active: true, deletedAt: true },
  });
  if (!t || !t.active || t.deletedAt) return null;
  return { id: t.id, name: t.name };
}

async function subscribe(tenantId: string, chat: TgChat, from: TgUser | undefined): Promise<void> {
  const chatId = String(chat.id);
  await prisma.reportSubscriber.upsert({
    where: { tenantId_chatId: { tenantId, chatId } },
    create: {
      tenantId,
      chatId,
      username: from?.username ?? chat.username ?? null,
      firstName: from?.first_name ?? chat.first_name ?? null,
      active: true,
    },
    update: {
      active: true,
      username: from?.username ?? chat.username ?? undefined,
      firstName: from?.first_name ?? chat.first_name ?? undefined,
    },
  });
}

// /report — собрать дневной отчёт по запросу для всех подписок этого чата.
async function onReportNow(chat: TgChat): Promise<void> {
  const chatId = String(chat.id);
  const subs = await prisma.reportSubscriber.findMany({
    where: { chatId, active: true },
    select: { tenantId: true, tenant: { select: { name: true } } },
  });
  if (subs.length === 0) {
    await sendReportMessage(chatId, 'Вы не подписаны. Отправьте код доступа, чтобы получать отчёты.');
    return;
  }
  await sendReportMessage(chatId, '⏳ Собираю отчёт…');
  for (const s of subs) {
    try {
      const html = await buildReport(s.tenantId, s.tenant.name, 'daily');
      await sendReportMessage(chatId, html, { disable_web_page_preview: true });
    } catch (e) {
      log.warn({ chatId, tenantId: s.tenantId, err: (e as Error).message }, 'on-demand report failed');
      await sendReportMessage(chatId, 'Не удалось собрать отчёт, попробуйте позже.').catch(() => undefined);
    }
  }
}

/** Разослать готовый отчёт всем активным подписчикам тенанта (пейсинг + ретрай 429,
 *  деактивация на 403). Используется планировщиком. disable_web_page_preview=false —
 *  чтобы разворачивалось превью ссылок на креативы. */
export async function deliverReport(tenantId: string, html: string): Promise<{ sent: number; failed: number }> {
  const subs = await prisma.reportSubscriber.findMany({ where: { tenantId, active: true } });
  let sent = 0, failed = 0;
  for (let i = 0; i < subs.length; i++) {
    const s = subs[i];
    if (i > 0) await sleep(TG_PACING_MS);
    try {
      await sendReportMessage(s.chatId, html, { disable_web_page_preview: true });
      sent++;
      await prisma.reportSubscriber.update({ where: { id: s.id }, data: { lastSentAt: new Date() } }).catch(() => undefined);
    } catch (e: any) {
      const m = String(e?.message ?? '');
      if (m.includes('403') || m.includes('blocked') || m.includes('Forbidden')) {
        await prisma.reportSubscriber.update({ where: { id: s.id }, data: { active: false } }).catch(() => undefined);
        log.info({ tenantId, chatId: s.chatId }, 'report subscriber auto-deactivated (bot blocked)');
      } else if (m.includes('429') || m.includes('Too Many Requests')) {
        await sleep(1000);
        try { await sendReportMessage(s.chatId, html, { disable_web_page_preview: true }); sent++; } catch { failed++; }
      } else {
        log.warn({ tenantId, chatId: s.chatId, err: m }, 'report send failed');
        failed++;
      }
    }
  }
  return { sent, failed };
}

async function onStop(chat: TgChat): Promise<void> {
  const chatId = String(chat.id);
  await prisma.reportSubscriber.updateMany({ where: { chatId }, data: { active: false } });
  await sendReportMessage(chatId, 'Вы отписаны от отчётов. Вернуться: отправьте код доступа снова.', { reply_markup: REMOVE_KEYBOARD });
  log.info({ chatId }, 'report subscriber unsubscribed');
}

async function onStatus(chat: TgChat): Promise<void> {
  const chatId = String(chat.id);
  const subs = await prisma.reportSubscriber.findMany({
    where: { chatId, active: true },
    select: { subscribedAt: true, tenant: { select: { name: true } } },
  });
  if (subs.length === 0) {
    await sendReportMessage(chatId, 'Вы не подписаны. Отправьте код доступа, чтобы получать отчёты.');
    return;
  }
  const lines = subs.map((s) => `• <b>${escapeHtml(s.tenant.name)}</b> — с ${s.subscribedAt.toLocaleDateString('ru-RU')}`);
  await sendReportMessage(chatId, `Активные подписки:\n${lines.join('\n')}`);
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!));
}
