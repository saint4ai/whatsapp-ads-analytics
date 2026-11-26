// «CAPI без CRM (WhatsApp)»: проект без CRM, реклама ведёт в WhatsApp — события из переписок уходят в пиксель Meta.
// Здесь — чистая логика (настройка, какие события случились в переписке, чем матчить). Отправка, дедуп
// (capi_sent_events), логирование — общие с CRM-путём: services/capi.ts + jobs/capi-dispatch.ts (runCapiWa).
//
// События (каждое — не больше одного раза на переписку, event_id детерминированный):
//  - start   «Начата переписка»     — первое входящее сообщение клиента → WA_ChatStarted;
//  - engaged «Переписка состоялась» — клиент написал ≥ N содержательных сообщений (служебные, стикеры, «ок» не
//    считаются — classify из ai-rop-core) ИЛИ салон ответил живым сообщением и клиент ответил на ответ → WA_ChatEngaged.
//
// Только КАСТОМНЫЕ имена (решение владельца 10.11): стандартные события Meta (Lead, Contact, Purchase…) пересекаются с
// системными и с оптимизацией — запрещены. Поэтому action_source=website, как у CAPI Luma: ctwa_clid + хеш телефона,
// Meta матчит CTWA-клик по ctwa_clid (проверено живьём, services/capi.ts). Путь business_messaging +
// messaging_channel=whatsapp не подходит: по документации Meta он принимает только 14 стандартных событий
// (LeadSubmitted, Purchase, QualifiedLead…) и датасет, привязанный к WhatsApp Business Account (у номеров на Evolution
// WABA нет).

import { z } from 'zod';
import { classify, type RopMsg } from './ai-rop-core.ts';
import { CRM_TYPES } from '../integrations/catalog.ts';
import { META_EVENT_NAME_MAX } from './capi.ts';

export const WA_EVENT_KEYS = ['start', 'engaged'] as const;
export type WaEventKey = (typeof WA_EVENT_KEYS)[number];
/** stage_id в capi_sent_events. */
export const WA_STAGE: Record<WaEventKey, string> = { start: 'wa_start', engaged: 'wa_engaged' };
export const WA_DEFAULT_NAME: Record<WaEventKey, string> = { start: 'WA_ChatStarted', engaged: 'WA_ChatEngaged' };
export const waDealId = (conversationId: string) => `wa:${conversationId}`;
export const waEventId = (conversationId: string, key: WaEventKey) => `wa_${conversationId}_${key}`;

/** Стандартные события Meta (пиксель + business messaging): такие имена запрещены. */
export const META_STANDARD_EVENTS = [
  'AddPaymentInfo', 'AddToCart', 'AddToWishlist', 'CompleteRegistration', 'Contact', 'CustomizeProduct', 'Donate', 'FindLocation',
  'InitiateCheckout', 'Lead', 'PageView', 'Purchase', 'Schedule', 'Search', 'StartTrial', 'SubmitApplication', 'Subscribe', 'ViewContent',
  'LeadSubmitted', 'QualifiedLead', 'OrderCreated', 'OrderShipped', 'OrderDelivered', 'OrderCanceled', 'OrderReturned', 'CartAbandoned',
  'RatingProvided', 'ReviewProvided',
] as const;
const STANDARD_LC = new Set(META_STANDARD_EVENTS.map((s) => s.toLowerCase()));

/** Почему имя события не годится (null — годится): латиница/цифры/подчёркивание, ≤50, не стандартное событие Meta. */
export function eventNameProblem(name: string): string | null {
  if (!/^[A-Za-z0-9_]+$/.test(name)) return `«${name}»: только латиница, цифры и подчёркивание`;
  if (name.length > META_EVENT_NAME_MAX) return `«${name}»: длиннее ${META_EVENT_NAME_MAX} символов, Meta его не покажет`;
  if (STANDARD_LC.has(name.toLowerCase())) return `«${name}» — стандартное событие Meta, оно пересекается с системными и оптимизацией. Нужно своё имя, например WA_ChatStarted`;
  return null;
}

const EventName = z.string().trim().superRefine((v, ctx) => { const p = eventNameProblem(v); if (p) ctx.addIssue({ code: 'custom', message: p }); });
const EventCfg = (key: WaEventKey) => z.object({ on: z.boolean().default(true), name: EventName.default(WA_DEFAULT_NAME[key]) })
  .default({ on: true, name: WA_DEFAULT_NAME[key] });
export const CapiWaConfig = z.object({
  enabled: z.boolean().default(false),
  events: z.object({ start: EventCfg('start'), engaged: EventCfg('engaged') })
    .default({ start: { on: true, name: WA_DEFAULT_NAME.start }, engaged: { on: true, name: WA_DEFAULT_NAME.engaged } }),
  /** Порог «Переписка состоялась»: содержательных сообщений клиента. */
  engagedMin: z.number().int().min(1).max(20).default(3),
  /** Только переписки с рекламы (attributionType=ad / ctwa_clid). false — все переписки. */
  adsOnly: z.boolean().default(true),
  /** С какого момента слать (момент включения): только новые переписки. Кнопка «за 7 дней» сдвигает назад. */
  since: z.string().datetime().nullish(),
  /** Слать и при подключённой CRM (Altegio/amo/Bitrix) — ДОПОЛНИТЕЛЬНО к событиям этапов CRM. Нужно, когда событий CRM
   *  (записей/продаж) мало для оптимизации Meta, а переписок много (Luma, 17.11). */
  withCrm: z.boolean().default(false),
});
export type CapiWaConfig = z.infer<typeof CapiWaConfig>;
export function parseCapiWa(raw: unknown): CapiWaConfig {
  const r = CapiWaConfig.safeParse(raw ?? {});
  return r.success ? r.data : CapiWaConfig.parse({});
}

/** Режим «CAPI · WhatsApp» разрешён: у проекта нет CRM, или в настройке явно включено «и при CRM». */
export function waAllowed(t: { crmType: string | null; amoAccessTokenEnc?: string | null; bitrixWebhookUrlEnc?: string | null; capiWa?: unknown }): boolean {
  return hasNoCrm(t) || parseCapiWa(t.capiWa).withCrm;
}

/** У проекта нет CRM: тип не из списка, или amoCRM/Bitrix24 так и не подключены. Altegio — источник записей (CRM). */
export function hasNoCrm(t: { crmType: string | null; amoAccessTokenEnc?: string | null; bitrixWebhookUrlEnc?: string | null }): boolean {
  const type = String(t.crmType ?? '').trim();
  if (!type || type === 'none' || !(CRM_TYPES as readonly string[]).includes(type)) return true;
  if (type === 'amocrm') return !t.amoAccessTokenEnc;
  if (type === 'bitrix24') return !t.bitrixWebhookUrlEnc;
  return false;
}

/** Переписка с рекламы: метка атрибуции, ctwa_clid или объявление-источник. */
export const isAdConversation = (c: { attributionType: string | null; ctwaClid: string | null; sourceAdId?: string | null }) =>
  c.attributionType === 'ad' || !!c.ctwaClid || !!c.sourceAdId;

/** Ответ салона ближе этого к реплике клиента — автоприветствие WhatsApp Business, а не живой ответ. */
export const AUTO_REPLY_MS = 60_000;

/**
 * Когда в переписке случились события (момент сообщения, которое их вызвало). Чистая функция.
 *  start   — первое входящее сообщение клиента (не служебное);
 *  engaged — N-е содержательное сообщение клиента, или первая содержательная реплика клиента после живого ответа
 *            салона (не автоответ: позже AUTO_REPLY_MS после последней реплики клиента), что раньше.
 */
export function waEventTimes(msgs: RopMsg[], engagedMin: number): Partial<Record<WaEventKey, Date>> {
  const sorted = [...msgs].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  const out: Partial<Record<WaEventKey, Date>> = {};
  let clientN = 0;
  let lastClientAt: Date | null = null;
  let salonAnswered = false;
  for (const m of sorted) {
    const c = classify(m);
    if (!m.fromMe) {
      if (c === 'service') continue;
      out.start ??= m.timestamp;
      if (c === 'client') {
        clientN++;
        if (!out.engaged && (clientN >= engagedMin || salonAnswered)) out.engaged = m.timestamp;
      }
      lastClientAt = m.timestamp;
    } else if (c === 'salon' && lastClientAt && m.timestamp.getTime() - lastClientAt.getTime() >= AUTO_REPLY_MS) {
      salonAnswered = true;
    }
    if (out.start && out.engaged) break;
  }
  return out;
}

/** Чем матчить в Meta: ctwa_clid (главный для CTWA) и/или номер. @lid без номера — только ctwa_clid. Ничего — null. */
export function matchKeys(c: { chatId: string; contactPhone: string | null; ctwaClid: string | null }): { phone: string | null; ctwaClid: string | null } | null {
  const fromJid = c.chatId.endsWith('@s.whatsapp.net') ? c.chatId.split('@')[0] : null;   // @lid — не номер
  const phone = c.contactPhone || fromJid || null;
  const ctwaClid = c.ctwaClid || null;
  if (!phone && !ctwaClid) return null;
  return { phone, ctwaClid };
}

/** Meta принимает события не старше 7 дней — берём с запасом в час. */
export const MAX_EVENT_AGE_MS = 7 * 86_400_000 - 3_600_000;
