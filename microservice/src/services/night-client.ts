// Ночной ассистент глазами клиента (дашборд → «ИИ-РОП» → «Ночной ассистент 🌙»). Решение владельца 06.11:
// к админке у клиента доступа нет, поэтому сам салон оценивает ответы бота, разрешает их отправить и переключает
// режим (Выключен / Пробный / Отвечать клиентам). Часы и лимит остаются в админке агентства.
//
//  - nightOverview: режим, сводка за 7 дней (ответов, 👍/👎, отправлено вручную, записались), ленты 3 ночей:
//    реплики клиента, ответы ассистента (с оценкой), ответил ли потом салон и что, записался ли (Altegio);
//  - setNightFeedback: 👍 / 👎 + комментарий → rop_night_feedback (уходит в промпт ассистента);
//  - sendNightReply: «Отправить клиенту» / «Изменить и отправить» — только если салон ещё не ответил клиенту
//    после этой реплики и ответ ещё не отправлялся; правленый текст сохраняется как пример «как надо»;
//  - setNightMode: только enabled / dryRun; кто и когда переключил — в лог и в rop_night.changedAt.

import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { tenantStore } from '../lib/tenant-store.ts';
import { evolution } from './evolution-client.ts';
import { classify } from './ai-rop-core.ts';
import { nightKey, nightStart, parseNight, type NightConfig } from './night-core.ts';
import { offerLine, type NightReply } from './night-assistant.ts';
import type { Offer } from './night-slots.ts';

const log = logger.child({ component: 'night-client' });
const DAY = 24 * 3600_000;
const dayDate = (key: string) => new Date(`${key}T00:00:00.000Z`);

export type NightMode = 'off' | 'dry' | 'live';
export const modeOf = (c: NightConfig): NightMode => (!c.enabled ? 'off' : c.dryRun ? 'dry' : 'live');

/** Тесты подменяют отправку. */
export let clientSend = (instance: string, to: string, text: string): Promise<unknown> => evolution.sendText(instance, to, text);
export function setClientSend(fn: typeof clientSend): void { clientSend = fn; }

function withTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> { return tenantStore.run({ tenant: tenantId }, fn); }

/** Первое живое сообщение салона после момента (автоприветствия, шаблоны и наши отправленные ответы — не в счёт). */
export function salonReplyAfter(msgs: Array<{ messageId: string; fromMe: boolean; type: string; text: string | null; timestamp: Date }>, after: Date, ourIds: Set<string>) {
  return msgs.find((m) => m.fromMe && m.timestamp > after && !ourIds.has(m.messageId) && classify({ fromMe: true, type: m.type, text: m.text, timestamp: m.timestamp }) === 'salon') ?? null;
}

export interface NightOverview {
  mode: NightMode;
  hours: { from: number; to: number };
  stats7: { replies: number; good: number; bad: number; manualSent: number; booked: number; dialogs: number };
  nights: Array<{
    night: string;
    dialogs: Array<{
      id: string; name: string | null; phone: string | null;
      client: Array<{ at: string; text: string }>;
      replies: Array<{ index: number; at: string; text: string; sent: boolean; manual: boolean; edited: boolean; feedback: { verdict: string; comment: string | null } | null; canSend: boolean; offers: string[] }>;
      choice: string | null;
      salon: { at: string; text: string } | null;
      booked: boolean;
    }>;
  }>;
}

/** null — ночной ассистент у проекта не настроен (раздел скрыт). */
export function nightOverview(tenantId: string, now: Date = new Date()): Promise<NightOverview | null> {
  return withTenant(tenantId, async () => {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { ropEnabled: true, ropNight: true } });
    if (!t?.ropEnabled || t.ropNight == null) return null;
    const cfg = parseNight(t.ropNight);
    const lastNight = nightKey(now, cfg.to);
    const since7 = dayDate(nightKey(new Date(now.getTime() - 7 * DAY), cfg.to));
    const since3 = dayDate(nightKey(new Date(now.getTime() - 2 * DAY), cfg.to));
    const dialogs = await prisma.ropNightDialog.findMany({
      where: { tenantId, night: { gte: since7, lte: dayDate(lastNight) } },
      include: { conversation: { select: { contactName: true, contactPushName: true, contactPhone: true } } },
      orderBy: [{ night: 'desc' }, { updatedAt: 'desc' }],
      take: 300,
    });
    const fb = await prisma.ropNightFeedback.findMany({ where: { tenantId, night: { gte: since7 } } });
    const fbKey = (c: string, n: Date, i: number) => `${c}|${n.toISOString().slice(0, 10)}|${i}`;
    const fbMap = new Map(fb.map((f) => [fbKey(f.conversationId, f.night, f.replyIndex), f]));
    const stats7 = { replies: 0, good: 0, bad: 0, manualSent: 0, booked: 0, dialogs: 0 };
    const nights = new Map<string, NightOverview['nights'][number]>();
    for (const d of dialogs) {
      const replies = (Array.isArray(d.replies) ? d.replies : []) as unknown as Array<NightReply & { manualAt?: string; edited?: boolean }>;
      if (!replies.length) continue;
      const nk = d.night.toISOString().slice(0, 10);
      const start = nightStart(nk, cfg.from);
      const end = new Date(start.getTime() + 18 * 3600_000);   // до 15:00 следующего дня — видно утренний ответ салона
      const msgs = await prisma.message.findMany({
        where: { tenantId, conversationId: d.conversationId, timestamp: { gte: new Date(start.getTime() - 2 * 3600_000), lte: end } },
        orderBy: { timestamp: 'asc' }, take: 80,
        select: { messageId: true, fromMe: true, type: true, text: true, transcript: true, timestamp: true },
      });
      const ourIds = new Set(replies.map((r) => r.waId).filter((x): x is string => !!x));
      const lastReplyAt = new Date(replies[replies.length - 1].at);
      const firstReplyAt = new Date(replies[0].at);
      const salon = salonReplyAfter(msgs, firstReplyAt, ourIds);
      const recs = await prisma.altegioRecord.findMany({ where: { tenantId, conversationId: d.conversationId, deleted: false, bookedAt: { gte: start } }, select: { bookedAt: true } });
      const booked = recs.length > 0;
      stats7.dialogs++;
      stats7.replies += replies.length;
      if (booked) stats7.booked++;
      const view = {
        id: d.conversationId,
        name: d.conversation.contactName || d.conversation.contactPushName || null,
        phone: d.conversation.contactPhone,
        client: msgs.filter((m) => !m.fromMe && (m.text || m.transcript || m.type !== 'conversation'))
          .map((m) => ({ at: m.timestamp.toISOString(), text: m.text ?? (m.transcript ? `🎤 ${m.transcript}` : m.type === 'imageMessage' ? '[фото]' : m.type === 'audioMessage' ? '[голосовое]' : '[вложение]') }))
          .filter((m) => new Date(m.at) <= (salon?.timestamp ?? lastReplyAt) || new Date(m.at) <= new Date(lastReplyAt.getTime() + 3600_000)).slice(-12),
        replies: replies.map((r, i) => {
          const f = fbMap.get(fbKey(d.conversationId, d.night, i));
          if (f?.verdict === 'good') stats7.good++;
          if (f?.verdict === 'bad') stats7.bad++;
          if (r.manualAt) stats7.manualSent++;
          return {
            index: i, at: r.at, text: r.text, sent: r.sent, manual: !!r.manualAt, edited: !!r.edited,
            feedback: f ? { verdict: f.verdict, comment: f.comment } : null,
            canSend: !r.sent && !salonReplyAfter(msgs, new Date(r.at), ourIds),
            offers: (r.offers ?? []).map((o) => offerLine(o, new Date(r.at))),   // «завтра» — относительно момента ответа
          };
        }),
        salon: salon ? { at: salon.timestamp.toISOString(), text: (salon.text ?? '').slice(0, 300) } : null,
        choice: d.choice ? offerLine(d.choice as unknown as Offer, new Date((d.choice as unknown as { at: string }).at)) : null,
        booked,
      };
      if (d.night >= since3) {
        if (!nights.has(nk)) nights.set(nk, { night: nk, dialogs: [] });
        nights.get(nk)!.dialogs.push(view);
      }
    }
    return { mode: modeOf(cfg), hours: { from: cfg.from, to: cfg.to }, stats7, nights: [...nights.values()] };
  });
}

export type FeedbackVerdict = 'good' | 'bad';

/** 👍 / 👎 + комментарий. false — нет такого ответа у проекта. */
export function setNightFeedback(tenantId: string, conversationId: string, night: string, index: number, verdict: FeedbackVerdict, comment: string | null): Promise<boolean> {
  return withTenant(tenantId, async () => {
    const d = await prisma.ropNightDialog.findFirst({ where: { tenantId, conversationId, night: dayDate(night) } });
    const replies = (Array.isArray(d?.replies) ? d!.replies : []) as unknown as NightReply[];
    const r = replies[index];
    if (!d || !r) return false;
    const data = { tenantId, verdict, comment: comment?.trim() || null, original: r.text, createdAt: new Date() };
    await prisma.ropNightFeedback.upsert({
      where: { conversationId_night_replyIndex: { conversationId, night: dayDate(night), replyIndex: index } },
      create: { conversationId, night: dayDate(night), replyIndex: index, ...data },
      update: data,
    });
    return true;
  });
}

export type SendResult = { ok: true } | { ok: false; reason: 'not_found' | 'already_sent' | 'salon_replied' | 'empty' | 'send_failed'; at?: string };

/**
 * «Отправить клиенту» / «Изменить и отправить»: только неотправленный ответ, только если салон после него ещё
 * не ответил. Отправленное помечается (повторно не уйдёт). Правка → оценка «edited» с текстом «как надо».
 */
export function sendNightReply(tenantId: string, conversationId: string, night: string, index: number, edited: string | null, now: Date = new Date()): Promise<SendResult> {
  return withTenant(tenantId, async () => {
    const d = await prisma.ropNightDialog.findFirst({ where: { tenantId, conversationId, night: dayDate(night) } });
    const conv = await prisma.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { chatId: true, instance: { select: { instanceName: true, kind: true } } } });
    const replies = (Array.isArray(d?.replies) ? d!.replies : []) as unknown as Array<NightReply & { manualAt?: string; edited?: boolean }>;
    const r = replies[index];
    if (!d || !r || !conv) return { ok: false, reason: 'not_found' };
    if (conv.instance.kind === 'waba') return { ok: false, reason: 'send_failed' };   // waba: отвечает провайдер номера
    if (r.sent) return { ok: false, reason: 'already_sent' };
    const text = (edited ?? r.text).trim();
    if (!text) return { ok: false, reason: 'empty' };
    const msgs = await prisma.message.findMany({
      where: { tenantId, conversationId, timestamp: { gt: new Date(r.at) } }, orderBy: { timestamp: 'asc' }, take: 50,
      select: { messageId: true, fromMe: true, type: true, text: true, timestamp: true },
    });
    const ourIds = new Set(replies.map((x) => x.waId).filter((x): x is string => !!x));
    const salon = salonReplyAfter(msgs, new Date(r.at), ourIds);
    if (salon) return { ok: false, reason: 'salon_replied', at: salon.timestamp.toISOString() };
    let waId: string | null = null;
    try {
      const res = (await clientSend(conv.instance.instanceName, conv.chatId, text)) as { key?: { id?: string } } | null;
      waId = res?.key?.id ?? null;
    } catch (e) {
      log.warn({ tenantId, err: (e as Error).message }, 'night-client: отправка не удалась');
      return { ok: false, reason: 'send_failed' };
    }
    const isEdited = edited != null && edited.trim() !== r.text.trim();
    replies[index] = { ...r, text, sent: true, waId, manualAt: now.toISOString(), ...(isEdited ? { edited: true } : {}) };
    await prisma.ropNightDialog.update({
      where: { conversationId_night: { conversationId, night: dayDate(night) } },
      data: { replies: replies as unknown as Prisma.InputJsonValue, updatedAt: now },
    });
    if (isEdited) {
      const data = { tenantId, verdict: 'edited', comment: null, original: r.text, corrected: text, createdAt: now };
      await prisma.ropNightFeedback.upsert({
        where: { conversationId_night_replyIndex: { conversationId, night: dayDate(night), replyIndex: index } },
        create: { conversationId, night: dayDate(night), replyIndex: index, ...data },
        update: data,
      });
    }
    log.info({ tenantId, conversationId, night, index, edited: isEdited }, 'night-client: ответ ассистента отправлен клиентом дашборда');
    return { ok: true };
  });
}

/** Режим из дашборда клиента: меняются только enabled / dryRun; часы и лимит — в админке агентства. */
export function setNightMode(tenantId: string, mode: NightMode, who: string, now: Date = new Date()): Promise<NightConfig | null> {
  return withTenant(tenantId, async () => {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { ropEnabled: true, ropNight: true } });
    if (!t?.ropEnabled || t.ropNight == null) return null;
    const cfg = parseNight(t.ropNight);
    const next = { ...(t.ropNight as object), ...cfg, enabled: mode !== 'off', dryRun: mode !== 'live', changedAt: now.toISOString(), changedBy: who };
    await prisma.tenant.update({ where: { id: tenantId }, data: { ropNight: next as Prisma.InputJsonValue } });
    log.info({ tenantId, from: modeOf(cfg), to: mode, who }, 'night-client: режим ночного ассистента изменён в дашборде клиента');
    return parseNight(next);
  });
}
