// Импорт истории рекламных WhatsApp-лидов из Evolution — история, которую WhatsApp синхронизирует
// при подключении номера. Переписки у нас заводятся с момента подключения, а реклама шла и раньше:
// у Luma в Evolution 1 500 рекламных чатов с 20.07.2026, у нас — 28 (подключили 15.10).
//
// Пишет ТОЛЬКО в нашу БД, ничего не отправляет. Берёт только рекламные чаты (входящее сообщение с
// externalAdReply.sourceId) — органика дашборду не нужна. Повторный прогон даёт то же состояние:
// lid-переписка прошлого прогона, у которой появился номер, вливается в номерную (см. aliases).
//
// Начало лида = первое рекламное касание, а не первое сообщение чата: у 92 из 1 500 чатов переписка
// была и раньше (постоянные клиенты). Иначе лид уехал бы в месяц без открутки, а запись в салон,
// сделанная до клика по рекламе, засчиталась бы рекламе (altegio-apply сверяет с этой датой).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { isGroupJid, jidToPhone } from '../lib/phone.ts';
import { evolution } from './evolution-client.ts';
import { parseMessageUpsert, type ParsedReferral } from './webhook-parser.ts';
import { resolveAttribution } from './attribution.ts';

const log = logger.child({ component: 'wa-history-import' });

export interface HistoryMsg {
  jid: string;
  altJid?: string;
  fromMe: boolean;
  ts: Date;
  pushName?: string;
  referral?: ParsedReferral;
}

export interface AdChat {
  chatId: string;
  phone: string | null;
  contactName: string | null;
  leadStart: Date;
  lastMessageAt: Date;
  messagesCount: number;
  firstResponseAt: Date | null;
  referral: ParsedReferral & { sourceId: string };
  /** lid-адреса, склеенные под этот номер: переписку под ними (заведённую прошлым импортом) надо влить. */
  aliases: string[];
}

/** Запись Evolution → компактное сообщение. null — группа/рассылка/битая запись. */
export function toHistoryMsg(record: any): HistoryMsg | null {
  const p = parseMessageUpsert(record);
  if (!p || isGroupJid(p.remoteJid) || isGroupJid(p.remoteJidAlt)) return null;
  return {
    jid: p.remoteJid,
    altJid: p.remoteJidAlt,
    fromMe: p.fromMe,
    ts: p.timestamp,
    pushName: p.fromMe ? undefined : p.pushName, // pushName исходящего = имя салона, не клиента
    // По рекламе кликает клиент — касание засчитываем только во входящем.
    referral: !p.fromMe && p.referral?.sourceId ? p.referral : undefined,
  };
}

const isLid = (j?: string) => !!j && j.endsWith('@lid');
const isPn = (j?: string) => !!j && j.endsWith('@s.whatsapp.net');

/** Сообщения → рекламные чаты. Чистая функция — ядро импорта, покрыта тестами.
 *
 *  @lid — внутренний id WhatsApp, а не номер. История приходит с lid без номера (у Luma так 1 249
 *  из 1 416 рекламных чатов), а живые вебхуки — с номером (chat_id у нас — всегда номер). Если хоть
 *  одно сообщение чата несло пару lid+номер, весь чат склеиваем под номер: иначе получили бы вторую
 *  переписку того же человека. Без пары чат остаётся под lid и без телефона — заявка видна, но к
 *  записи Altegio не привяжется (её ищем по телефону). Обратного поиска lid→номер у WhatsApp нет. */
export function summarizeAdChats(msgs: HistoryMsg[]): AdChat[] {
  const pnOfLid = new Map<string, string>();
  for (const m of msgs) {
    if (isLid(m.jid) && isPn(m.altJid)) pnOfLid.set(m.jid, m.altJid!);
    else if (isPn(m.jid) && isLid(m.altJid)) pnOfLid.set(m.altJid!, m.jid);
  }
  const byChat = new Map<string, HistoryMsg[]>();
  for (const m of msgs) {
    const chatId = pnOfLid.get(m.jid) ?? m.jid;
    (byChat.get(chatId) ?? byChat.set(chatId, []).get(chatId)!).push(m);
  }
  const out: AdChat[] = [];
  for (const [chatId, list] of byChat) {
    list.sort((a, b) => a.ts.getTime() - b.ts.getTime());
    const ad = list.find((m) => m.referral);
    if (!ad) continue;
    const reply = list.find((m) => m.fromMe && m.ts.getTime() > ad.ts.getTime());
    out.push({
      chatId,
      phone: isPn(chatId) ? jidToPhone(chatId) : null,
      contactName: list.find((m) => m.pushName)?.pushName ?? null,
      leadStart: ad.ts,
      lastMessageAt: list[list.length - 1].ts,
      messagesCount: list.length,
      firstResponseAt: reply?.ts ?? null,
      referral: ad.referral as AdChat['referral'],
      aliases: [...new Set(list.map((m) => m.jid).filter((j) => j !== chatId))],
    });
  }
  return out;
}

type ExistingConv = {
  id: string; sourceAdId: string | null; firstMessageAt: Date | null; lastMessageAt: Date | null;
  firstResponseAt: Date | null; messagesCount: number; contactPhone: string | null;
};

/** Что поменять у уже заведённой переписки. first-touch: история — более раннее касание. */
export function planUpdate(ex: ExistingConv, chat: AdChat): { data: Record<string, unknown>; retarget: boolean } {
  const start = ex.firstMessageAt && ex.firstMessageAt < chat.leadStart ? ex.firstMessageAt : chat.leadStart;
  const retarget = !ex.sourceAdId
    || (ex.sourceAdId !== chat.referral.sourceId && !!ex.firstMessageAt && chat.leadStart < ex.firstMessageAt);
  const data: Record<string, unknown> = {};
  if (!ex.firstMessageAt || start.getTime() !== ex.firstMessageAt.getTime()) data.firstMessageAt = start;
  if (!ex.lastMessageAt || chat.lastMessageAt > ex.lastMessageAt) data.lastMessageAt = chat.lastMessageAt;
  if (chat.messagesCount > ex.messagesCount) data.messagesCount = chat.messagesCount;
  if (!ex.contactPhone && chat.phone) data.contactPhone = chat.phone;
  if (chat.firstResponseAt && chat.firstResponseAt > start && (!ex.firstResponseAt || chat.firstResponseAt < ex.firstResponseAt)) {
    data.firstResponseAt = chat.firstResponseAt;
  }
  return { data, retarget };
}

export interface ImportStats {
  scanned: number; adChats: number; created: number; updated: number; retargeted: number; merged: number;
  unchanged: number; noPhone: number; byMonth: Record<string, number>; apply: boolean;
}

/** Прогон по инстансу. apply=false — только считает (ничего не пишет). */
export async function importWaHistory(opts: { tenantId: string; instanceName: string; apply: boolean; pageSize?: number }): Promise<ImportStats> {
  const inst = await prisma.instance.findUnique({ where: { instanceName: opts.instanceName } });
  if (!inst || inst.tenantId !== opts.tenantId) throw new Error(`инстанс ${opts.instanceName} не принадлежит тенанту`);

  const msgs: HistoryMsg[] = [];
  let scanned = 0;
  for (let page = 1; ; page++) {
    const r = await evolution.findMessages(opts.instanceName, page, opts.pageSize ?? 500);
    scanned += r.records.length;
    for (const rec of r.records) { const m = toHistoryMsg(rec); if (m) msgs.push(m); }
    if (page % 20 === 0) log.info({ page, pages: r.pages, scanned }, 'wa history scan');
    if (page >= r.pages || !r.records.length) break;
  }
  const chats = summarizeAdChats(msgs);

  const stats: ImportStats = { scanned, adChats: chats.length, created: 0, updated: 0, retargeted: 0, merged: 0, unchanged: 0, noPhone: 0, byMonth: {}, apply: opts.apply };
  const attCache = new Map<string, Awaited<ReturnType<typeof resolveAttribution>>>();
  const attOf = async (adId: string) => {
    if (!attCache.has(adId)) attCache.set(adId, await resolveAttribution(adId, opts.tenantId));
    return attCache.get(adId)!;
  };

  for (const chat of chats) {
    if (!chat.phone) stats.noPhone++;
    const month = new Date(chat.leadStart.getTime() + 5 * 3600_000).toISOString().slice(0, 7); // месяц Almaty
    stats.byMonth[month] = (stats.byMonth[month] ?? 0) + 1;

    // Человек из истории без номера написал снова — теперь чат склеен под номер. Переписку под lid,
    // заведённую прошлым прогоном, вливаем: иначе у одного человека две рекламные заявки.
    for (const alias of chat.aliases) {
      const lidConv = await prisma.conversation.findUnique({
        where: { instanceId_chatId: { instanceId: inst.id, chatId: alias } },
        select: { id: true, qualifiedAt: true, saleCompleted: true, _count: { select: { messages: true } } },
      });
      if (!lidConv) continue;
      stats.merged++;
      if (!opts.apply) continue;
      const pnConv = await prisma.conversation.findUnique({
        where: { instanceId_chatId: { instanceId: inst.id, chatId: chat.chatId } }, select: { id: true },
      });
      if (!pnConv) {
        await prisma.conversation.update({ where: { id: lidConv.id }, data: { chatId: chat.chatId, contactPhone: chat.phone } });
      } else if (!lidConv.qualifiedAt && !lidConv.saleCompleted && !lidConv._count.messages) {
        await prisma.conversation.delete({ where: { id: lidConv.id } }); // атрибуцию получит номерная ниже
      } else {
        log.warn({ lidConvId: lidConv.id, pnConvId: pnConv.id }, 'lid-переписку не влил: на ней квал/продажа/сообщения');
      }
    }

    const ex = await prisma.conversation.findUnique({
      where: { instanceId_chatId: { instanceId: inst.id, chatId: chat.chatId } },
      select: { id: true, sourceAdId: true, firstMessageAt: true, lastMessageAt: true, firstResponseAt: true, messagesCount: true, contactPhone: true },
    });
    const source = async () => {
      const att = await attOf(chat.referral.sourceId);
      return {
        sourceAdId: chat.referral.sourceId, sourceAdSetId: att.adSetId, sourceCampaignId: att.campaignId,
        sourceCreativeId: att.creativeId, sourceAdName: att.adName, sourceAdSetName: att.adSetName,
        sourceCampaignName: att.campaignName, sourceCreativeName: att.creativeName,
        ctwaClid: chat.referral.ctwaClid ?? undefined, attributionType: 'ad', referralData: chat.referral.raw as any,
      };
    };

    if (!ex) {
      stats.created++;
      if (!opts.apply) continue;
      await prisma.conversation.create({
        data: {
          tenantId: opts.tenantId, instanceId: inst.id, chatId: chat.chatId,
          contactName: chat.contactName, contactPushName: chat.contactName, contactPhone: chat.phone,
          firstMessageAt: chat.leadStart, lastMessageAt: chat.lastMessageAt, messagesCount: chat.messagesCount,
          firstResponseAt: chat.firstResponseAt,
          ...(await source()),
        },
      });
      continue;
    }
    const { data, retarget } = planUpdate(ex, chat);
    if (!retarget && !Object.keys(data).length) { stats.unchanged++; continue; }
    stats.updated++;
    if (retarget) stats.retargeted++;
    if (!opts.apply) continue;
    await prisma.conversation.update({ where: { id: ex.id }, data: { ...data, ...(retarget ? await source() : {}) } });
  }
  log.info(stats, 'wa history import done');
  return stats;
}
