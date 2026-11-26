// CAPI for Business Messaging (WhatsApp Cloud API / WABA) — на будущее, ВЫКЛЮЧЕНО по умолчанию (tenants.capi_bm).
//
// По документации Meta (Conversions API for Business Messaging, WhatsApp):
//  - action_source = business_messaging, messaging_channel = whatsapp;
//  - датасет — привязанный к WhatsApp Business Account (GET/POST /{WABA_ID}/dataset), токен с whatsapp_business_management
//    и whatsapp_business_manage_events (advanced access);
//  - user_data.whatsapp_business_account_id; ctwa_clid (клик CTWA) — самый надёжный ключ; без ctwa_clid — путь по хешам
//    (ph и т.п.), и тогда page_id обязателен: событие без page_id Meta отклоняет;
//  - только 14 стандартных событий (BM_EVENTS); кастомных имён нет;
//  - Meta такие события НЕ дедуплицирует — дедуп наш (capi_sent_events, pixel_id = 'bm:<dataset>').
// Для проектов с CRM — карта «этап CRM → стандартное событие» (stageMap); этапы «достигнуты» той же функцией
// stagesReachedFor, что и обычный CAPI (jobs/capi-dispatch.ts) — параллельной логики воронки нет.

import { z } from 'zod';
import { buildEvent } from './capi.ts';

export const BM_EVENTS = ['Purchase', 'LeadSubmitted', 'InitiateCheckout', 'AddToCart', 'ViewContent', 'OrderCreated', 'OrderShipped',
  'OrderDelivered', 'OrderCanceled', 'OrderReturned', 'CartAbandoned', 'QualifiedLead', 'RatingProvided', 'ReviewProvided'] as const;
export type BmEvent = (typeof BM_EVENTS)[number];

export const CapiBmConfig = z.object({
  enabled: z.boolean().default(false),
  /** Датасет, привязанный к WABA (не обычный пиксель сайта). */
  datasetId: z.string().regex(/^\d+$/).nullish(),
  wabaId: z.string().regex(/^\d+$/).nullish(),
  /** Нужен для событий без ctwa_clid (матч по хешу телефона). */
  pageId: z.string().regex(/^\d+$/).nullish(),
  /** Этап CRM → стандартное событие Meta. */
  stageMap: z.record(z.string(), z.enum(BM_EVENTS)).default({}),
});
export type CapiBmConfig = z.infer<typeof CapiBmConfig>;
export function parseCapiBm(raw: unknown): CapiBmConfig {
  const r = CapiBmConfig.safeParse(raw ?? {});
  return r.success ? r.data : CapiBmConfig.parse({});
}
/** Готово ли к отправке: включено, есть датасет, WABA и хотя бы один этап. */
export function bmReady(c: CapiBmConfig): c is CapiBmConfig & { datasetId: string; wabaId: string } {
  return c.enabled && !!c.datasetId && !!c.wabaId && Object.keys(c.stageMap).length > 0;
}
export const bmPixelKey = (datasetId: string) => `bm:${datasetId}`;

/** Событие business_messaging для сделки на этапе. null — нечем матчить по правилам Meta (нет ctwa_clid и нет page_id+ph). */
export function bmEvent(p: { eventName: BmEvent; dealId: string; stageId: string; phone: string | null; ctwaClid: string | null; valueUsd: number | null }, c: { wabaId: string; pageId?: string | null }): Record<string, any> | null {
  const ev = buildEvent({
    eventName: p.eventName, phone: p.phone, ctwaClid: p.ctwaClid, value: p.valueUsd, currency: 'USD',
    eventId: `bm_${p.dealId}_${p.stageId.replace(/[^A-Za-z0-9]/g, '_')}`,
    messaging: { wabaId: c.wabaId, pageId: c.pageId ?? null },
  });
  if (ev.user_data.ctwa_clid) return ev;
  if (ev.user_data.ph && ev.user_data.page_id) return ev;
  return null;
}
