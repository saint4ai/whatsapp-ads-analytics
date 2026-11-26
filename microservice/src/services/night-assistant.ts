// «Ночной ассистент» ИИ-РОПа: БД, вызов модели, отправка, утренняя сводка. Записи в Altegio не создаём.
// Этап 2 (rop_night.slots): модель берёт реальные свободные окошки из Altegio инструментом free_slots (night-slots.ts,
// только GET), предлагает 2–3 варианта; время не из списка → безопасный ответ; выбор клиента → «Записала ваше
// пожелание…» (текст кода) и первым в утренней сводке с проверкой, что окошко ещё свободно.
// Правила — в night-core.ts. По умолчанию выключен и в пробном режиме (ответы только в лог и админку).
//
// Отправка — evolution.sendText с инстанса тенанта в личный чат клиента. Ошибка/недоступность — тишина: ответ не
// повторяем (клиенту лучше ничего, чем дубль). Расход модели — отдельный ночной бюджет (rop_night.dailyUsd), при
// превышении — только приветствие без модели. Утром — сводка по каждому ночному диалогу в группу продавцов
// (rop_notify) и метка «вела ночью нейросеть» в очереди ИИ-РОПа.

import Anthropic from '@anthropic-ai/sdk';
import { Prisma } from '@prisma/client';
import { config } from '../lib/config.ts';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { tenantStore } from '../lib/tenant-store.ts';
import { evolution } from './evolution-client.ts';
import { safeError } from './conversation-quality.ts';
import { ropSettings } from './ai-rop.ts';
import { parseNotify, sendToGroup } from './rop-notify.ts';
import { aiCost, recordAiUsage, usageOf } from './ai-usage.ts';
import {
  FALLBACK, HANDOFF, INSTANCE_GAP_MS, MAX_REPLIES, NIGHT_MODEL, NIGHT_SCHEMA, NIGHT_SCHEMA_SLOTS, buildNightPrompt, decide, inNight,
  morningSummary, nightKey, nightStart, nightSystemText, parseNight, parseNightReply, violations, withIntro,
  type NightConfig, type NightFeedbackItem, type NightMsg,
} from './night-core.ts';
import {
  CATEGORY_RU, SAFE_SLOTS, TAKEN, choiceReply, dayLabel, findSlots, mentionedOffers, slotsMapFor, slotsTool, stillFree, strayTimes, toolResultText,
  type Offer, type SlotRequest,
} from './night-slots.ts';

const log = logger.child({ component: 'night-assistant' });

export interface NightReply { at: string; text: string; sent: boolean; waId: string | null; by: 'model' | 'fallback' | 'handoff' | 'choice'; error?: string; offers?: Offer[] }
export type NightChoice = Offer & { at: string };

/** Окошко одной строкой: «завтра, сб 08.11 11:00 · Жанар (топ-мастер) · ЖК Nova». */
export function offerLine(o: Offer, now: Date): string {
  return `${dayLabel(o.date, now)} ${o.time} · ${o.staff} (${CATEGORY_RU[o.category]}) · ${o.location}`;
}

/** Тесты подменяют модель, отправку и паузу. */
export let nightModel = async (req: Anthropic.Messages.MessageCreateParamsNonStreaming): Promise<Anthropic.Messages.Message> => {
  const key = config.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY не задан');
  return new Anthropic({ apiKey: key, maxRetries: 1 }).messages.create(req);
};
export let nightSend = (instance: string, to: string, text: string): Promise<unknown> => evolution.sendText(instance, to, text);
export let nightSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export function setNightIo(io: { model?: typeof nightModel; send?: typeof nightSend; sleep?: typeof nightSleep }): void {
  if (io.model) nightModel = io.model;
  if (io.send) nightSend = io.send;
  if (io.sleep) nightSleep = io.sleep;
}
const lastSentByInstance = new Map<string, number>();
export function resetNightState(): void { lastSentByInstance.clear(); }

const dayDate = (key: string) => new Date(`${key}T00:00:00.000Z`);
const num = (d: Prisma.Decimal | number | null | undefined) => (d == null ? 0 : Number(d.toString()));

function costOf(u: Anthropic.Messages.Usage): number {
  return aiCost(NIGHT_MODEL, usageOf(u));   // цены — из единой таблицы (ai-usage.ts)
}

export function nightConfigOf(raw: unknown): NightConfig { return parseNight(raw); }

export interface NightRun { night: string; checked: number; replied: number; sent: number; silenced: number; costUsd: number; summaries: number }

/** Такт ночного ассистента проекта (раз в 20 с): ночью — ответы, утром — сводки. */
export function runTenantNight(tenantId: string, now: Date = new Date()): Promise<NightRun> {
  return tenantStore.run({ tenant: tenantId }, async () => {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true, ropEnabled: true, ropNight: true, ropNotify: true } });
    const cfg = parseNight(t?.ropNight);
    const night = nightKey(now, cfg.to);
    const res: NightRun = { night, checked: 0, replied: 0, sent: 0, silenced: 0, costUsd: 0, summaries: 0 };
    if (!t?.ropEnabled || !cfg.enabled) return res;
    if (!inNight(now, cfg.from, cfg.to)) {
      res.summaries = await sendMorningSummaries(tenantId, t.slug, t.ropNotify, now, cfg);
      return res;
    }
    const start = nightStart(night, cfg.from);
    const spent = await prisma.ropNightDialog.aggregate({ where: { tenantId, night: dayDate(night) }, _sum: { costUsd: true } });
    let budget = cfg.dailyUsd - num(spent._sum.costUsd);
    const settings = await ropSettings(tenantId);
    const slotsMap = cfg.slots ? slotsMapFor(t.slug) : null;   // этап 2: окошки из Altegio (только GET)
    // Оценки салона из дашборда (последние 10) — в системный промпт: так не отвечать / образцы тона.
    const feedback = (await prisma.ropNightFeedback.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take: 10 }).catch(() => []))
      .map((f) => ({ verdict: f.verdict as NightFeedbackItem['verdict'], original: f.original, comment: f.comment, corrected: f.corrected }));

    const convs = await prisma.conversation.findMany({
      // Отвечаем только с номеров Evolution: у waba (Cloud API) клиентам отвечает провайдер номера, мы не пишем
      where: { tenantId, lastMessageAt: { gte: new Date(start.getTime() - 30 * 60_000) }, NOT: { chatId: { endsWith: '@g.us' } }, instance: { kind: 'evolution' } },
      select: { id: true, chatId: true, instance: { select: { instanceName: true } } },
      take: 200,
    });
    for (const c of convs) {
      res.checked++;
      const rows = await prisma.message.findMany({
        where: { tenantId, conversationId: c.id }, orderBy: { timestamp: 'desc' }, take: 40,
        select: { id: true, messageId: true, fromMe: true, type: true, text: true, transcript: true, timestamp: true },
      });
      const msgs: NightMsg[] = rows.reverse().map((m) => ({ id: m.messageId, fromMe: m.fromMe, type: m.type, text: m.text, transcript: m.transcript, timestamp: m.timestamp }));
      const dlg = await prisma.ropNightDialog.findUnique({ where: { conversationId_night: { conversationId: c.id, night: dayDate(night) } } });
      const replies = (Array.isArray(dlg?.replies) ? dlg!.replies : []) as unknown as NightReply[];
      const ourIds = new Set(replies.map((r) => r.waId).filter((x): x is string => !!x));
      const ourTexts = new Set(replies.filter((r) => r.sent).map((r) => r.text.trim()));
      // Пробный режим: «наши» ответы не уходят клиенту — для решения считаем их отправленными в момент записи.
      const virtual: NightMsg[] = replies.filter((r) => !r.sent).map((r, i) => ({ id: `dry-${i}`, fromMe: true, type: 'conversation', text: r.text, timestamp: new Date(r.at) }));
      const all = [...msgs, ...virtual];
      for (const v of virtual) ourIds.add(v.id);
      const d = decide({ msgs: all, ourIds, ourTexts, now, cfg, replies: replies.length, status: dlg?.status ?? 'active', isGroup: c.chatId.endsWith('@g.us') });
      if (d.action === 'silence') {
        if (dlg && dlg.status === 'active') { await prisma.ropNightDialog.update({ where: { conversationId_night: { conversationId: c.id, night: dayDate(night) } }, data: { status: 'silenced', updatedAt: now } }); res.silenced++; }
        continue;
      }
      if (d.action !== 'reply') continue;

      // Ответ: модель (в пределах ночного бюджета) или приветствие без модели.
      let text = '';
      let by: NightReply['by'] = 'fallback';
      let handoff = false;
      let wants = dlg?.wants ?? null;
      let todo = dlg?.adminTodo ?? null;
      let cost = 0;
      let offers: Offer[] = [];
      let choice: NightChoice | null = null;
      const offered = replies.flatMap((x) => x.offers ?? []);   // окошки, предложенные этой ночью (нумерация для chosen)
      if (budget >= 0.02 && config.ANTHROPIC_API_KEY) {
        try {
          const prompt = buildNightPrompt({ msgs: all, ourIds, now, first: d.first, lang: d.lang, repliesLeft: MAX_REPLIES - replies.length, offered: slotsMap ? offered.map((o) => offerLine(o, now)) : undefined });
          const messages: Anthropic.Messages.MessageParam[] = [{ role: 'user', content: prompt }];
          const found: Offer[] = [];
          let r: Anthropic.Messages.Message | null = null;
          // Не больше 2 вызовов инструмента за ответ; дальше модель обязана ответить текстом.
          for (let round = 0; round < 3; round++) {
            const req = {
              model: NIGHT_MODEL, max_tokens: 800,
              system: [{ type: 'text', text: nightSystemText(settings?.playbook ?? null, feedback, !!slotsMap), cache_control: { type: 'ephemeral' } }],
              messages,
              // Окошки нашлись — второй поиск не нужен: модель отвечает (меньше вызовов модели и Altegio)
              ...(slotsMap ? { tools: [slotsTool(slotsMap)], tool_choice: round < 2 && !found.length ? { type: 'auto' } : { type: 'none' } } : {}),
              thinking: { type: 'between_tools' }, output_config: { effort: 'low', format: { type: 'json_schema', schema: slotsMap ? NIGHT_SCHEMA_SLOTS : NIGHT_SCHEMA } },
            } as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming;
            r = await nightModel(req);
            const c1 = costOf(r.usage);
            cost += c1;
            budget -= c1;
            await recordAiUsage({ tenantId, feature: 'night', model: NIGHT_MODEL, usage: usageOf(r.usage), costUsd: c1, at: now });
            const uses = r.content.filter((b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use');
            if (r.stop_reason !== 'tool_use' || !uses.length || !slotsMap) break;
            messages.push({ role: 'assistant', content: r.content as unknown as Anthropic.Messages.ContentBlockParam[] });
            const results: Anthropic.Messages.ToolResultBlockParam[] = [];
            for (const u of uses) {
              let out: string;
              try {
                const got = await findSlots(slotsMap, u.input as SlotRequest, now);
                found.push(...got);
                out = toolResultText(got, now);
              } catch (e) {
                log.warn({ slug: t.slug, err: safeError(e) }, 'night: Altegio не ответил — окошки не предлагаем');
                out = 'Система записи сейчас не отвечает. Не называй время: скажи, что утром администратор подберёт ближайшее свободное.';
              }
              results.push({ type: 'tool_result', tool_use_id: u.id, content: out });
            }
            messages.push({ role: 'user', content: results });
          }
          const parsed = r ? parseNightReply((r.content.find((b): b is Anthropic.Messages.TextBlock => b.type === 'text')?.text) ?? '') : null;
          if (parsed) {
            wants = parsed.wants || wants;
            todo = parsed.adminTodo || todo;
            const pick = slotsMap && parsed.chosen > 0 ? offered[parsed.chosen - 1] : undefined;
            if (pick) {
              // Выбор клиента: проверяем свежим GET, что окошко ещё свободно; текст пишет код, не модель.
              const free = await stillFree(pick, now);
              if (free === false) { text = TAKEN[d.lang]; by = 'model'; }
              else {
                choice = { ...pick, at: now.toISOString() };
                text = choiceReply(pick, now, d.lang);
                by = 'choice';
                todo = `Клиент выбрал ${offerLine(pick, now)} — подтвердить запись и отправить ссылку на предоплату`;
              }
            } else {
              const pool = [...offered, ...found];
              const stray = slotsMap ? strayTimes(parsed.reply, pool, settings?.playbook ?? null) : [];
              const bad = violations(parsed.reply, settings?.playbook ?? null, new Set(pool.map((o) => o.time)));
              if (stray.length) {
                // Время не из ответа Altegio — клиенту не уходит: безопасный ответ без времени.
                log.warn({ slug: t.slug, stray }, 'night: время не из списка свободных окошек — безопасный ответ');
                text = SAFE_SLOTS[d.lang];
                by = 'model';
              } else {
                handoff = parsed.handoff || bad.length > 0;
                text = bad.length ? HANDOFF[d.lang] : parsed.reply;
                by = handoff ? 'handoff' : 'model';
                if (bad.length) log.warn({ slug: t.slug, bad }, 'night: ответ модели нарушил запреты — передаём администратору');
                // Предложенные окошки — те из найденных, чьё время есть в тексте (по ним потом считаем выбор)
                if (!handoff) offers = mentionedOffers(text, found);
              }
            }
          }
        } catch (e) {
          log.warn({ slug: t.slug, err: safeError(e) }, 'night: модель недоступна — приветствие без модели');
        }
      }
      if (!text) {
        if (!d.first) continue;                 // без модели — только приветствие, и только один раз
        text = FALLBACK[d.lang];
      } else {
        text = withIntro(text, d.first, d.lang);
      }

      // Отправка (не в пробном режиме): не чаще 1 сообщения в 10 с на номер; ошибка — тишина, без повтора.
      let sent = false;
      let waId: string | null = null;
      let error: string | undefined;
      if (!cfg.dryRun) {
        const inst = c.instance.instanceName;
        const wait = (lastSentByInstance.get(inst) ?? 0) + INSTANCE_GAP_MS - Date.now();
        if (wait > 0) await nightSleep(wait);
        try {
          const r = (await nightSend(inst, c.chatId, text)) as { key?: { id?: string } } | null;
          waId = r?.key?.id ?? null;
          sent = true;
          lastSentByInstance.set(inst, Date.now());
        } catch (e) {
          error = safeError(e).slice(0, 160);
          log.warn({ slug: t.slug, err: error }, 'night: отправка не удалась — молчим, не повторяем');
        }
      }
      const reply: NightReply = { at: now.toISOString(), text, sent, waId, by, ...(error ? { error } : {}), ...(offers.length ? { offers } : {}) };
      const nextReplies = [...replies, reply];
      const status = handoff ? 'handed_off' : nextReplies.length >= MAX_REPLIES ? 'limit' : 'active';
      const data = {
        replies: nextReplies as unknown as Prisma.InputJsonValue, status, lang: d.lang, wants, adminTodo: todo,
        ...(choice ? { choice: choice as unknown as Prisma.InputJsonValue } : {}),
        costUsd: new Prisma.Decimal((num(dlg?.costUsd) + cost).toFixed(6)), updatedAt: now,
      };
      await prisma.ropNightDialog.upsert({
        where: { conversationId_night: { conversationId: c.id, night: dayDate(night) } },
        create: { conversationId: c.id, night: dayDate(night), tenantId, ...data },
        update: data,
      });
      res.replied++;
      if (sent) res.sent++;
      res.costUsd += cost;
    }
    return res;
  });
}

/** Утро: сводка по каждому ночному диалогу прошедшей ночи в группу продавцов (если уведомления настроены). */
async function sendMorningSummaries(tenantId: string, slug: string, notifyRaw: unknown, now: Date, cfg: NightConfig): Promise<number> {
  const night = nightKey(new Date(now.getTime() - 12 * 3600_000), cfg.to);   // прошедшая ночь
  const dialogs = await prisma.ropNightDialog.findMany({
    where: { tenantId, night: dayDate(night), summarySentAt: null },
    include: { conversation: { select: { contactName: true, contactPushName: true, contactPhone: true } } },
    take: 50,
  });
  const notify = parseNotify({ enabled: true, ...((notifyRaw ?? {}) as object) });
  let n = 0;
  dialogs.sort((a, b) => Number(b.choice != null) - Number(a.choice != null));   // выбрал окошко — самый горячий, первым
  for (const d of dialogs) {
    const replies = (Array.isArray(d.replies) ? d.replies : []) as unknown as NightReply[];
    if (!replies.length) continue;
    if (notify && !cfg.dryRun) {
      const text = morningSummary({
        name: d.conversation.contactName || d.conversation.contactPushName || null, phone: d.conversation.contactPhone,
        wants: d.wants ?? '', adminTodo: d.adminTodo ?? '', lastReply: replies[replies.length - 1].text, replies: replies.length,
        handedOff: d.status === 'handed_off', slug,
        choice: d.choice ? { text: offerLine(d.choice as unknown as Offer, now), free: await stillFree(d.choice as unknown as Offer, now) } : null,
      });
      try { await sendToGroup(notify.instance, notify.groupJid, text); } catch (e) {
        log.warn({ slug, err: safeError(e) }, 'night: утренняя сводка не ушла в группу — повтор следующим тактом');
        break;
      }
      await nightSleep(20_000);
    }
    await prisma.ropNightDialog.update({ where: { conversationId_night: { conversationId: d.conversationId, night: d.night } }, data: { summarySentAt: now } });
    n++;
  }
  return n;
}

/** Ночные диалоги для очереди ИИ-РОПа (метка «вела ночью нейросеть»): последняя ночь, где ассистент отвечал. */
export interface NightInfo { replies: number; wants: string | null; adminTodo: string | null; lastReply: string | null; dryRun: boolean; choice: string | null }
export async function nightInfo(tenantId: string, conversationIds: string[], now: Date): Promise<Map<string, NightInfo>> {
  const out = new Map<string, NightInfo>();
  if (!conversationIds.length) return out;
  const since = dayDate(nightKey(new Date(now.getTime() - 36 * 3600_000), 9));
  const rows = await prisma.ropNightDialog.findMany({ where: { tenantId, conversationId: { in: conversationIds }, night: { gte: since } }, orderBy: { night: 'desc' } });
  for (const r of rows) {
    if (out.has(r.conversationId)) continue;
    const replies = (Array.isArray(r.replies) ? r.replies : []) as unknown as NightReply[];
    if (!replies.length) continue;
    out.set(r.conversationId, { replies: replies.length, wants: r.wants, adminTodo: r.adminTodo, lastReply: replies[replies.length - 1].text, dryRun: replies.every((x) => !x.sent), choice: r.choice ? offerLine(r.choice as unknown as Offer, now) : null });
  }
  return out;
}
