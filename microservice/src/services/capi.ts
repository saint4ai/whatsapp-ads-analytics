// Meta Conversions API (CAPI) — отправка событий «квал»/«продажа» из CRM обратно в пиксель, чтобы
// Meta оптимизировала WhatsApp-рекламу под качественных лидов, а не под «начало переписки».
//
// Ключевой козырь: у WhatsApp-лида есть ctwa_clid (из переписки) → 100% матч с объявлением.
// Для action_source='business_messaging' Meta принимает ТОЛЬКО стандартные события (Lead/Purchase);
// кастомные имена там нельзя (проверено живым запросом).

import { createHash } from 'node:crypto';
import { getFbAccessToken } from './tenant-fb.ts';
import { normalizePhone } from '../lib/phone.ts';
import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'capi' });
const FB_API = `https://graph.facebook.com/${config.FACEBOOK_API_VERSION}`;

const sha256 = (s: string) => createHash('sha256').update(s.trim().toLowerCase()).digest('hex');

// Русский → латиница (ГОСТ-ish) для генерации имени события из названия этапа. Для Карго даёт ровно их
// формат: «Новая 2023»/«Качественные лиды» → StageUpdate_novaya_2023_kachestvennye_lidy.
const TRANSLIT: Record<string, string> = {
  а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',
  п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'kh',ц:'ts',ч:'ch',ш:'sh',щ:'sch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya',
};
export function slugRu(s: string): string {
  return (s || '').toLowerCase().split('').map((ch) => TRANSLIT[ch] ?? ch).join('')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
// Предел Meta для имени кастомного события — 50 символов: длиннее Meta принимает запрос
// (events_received), но события в пикселе молча не появляются (инцидент Luma 27.10.2026).
export const META_EVENT_NAME_MAX = 50;

/** Дефолтное имя события пикселя для этапа воронки: StageUpdate_<воронка>_<этап>.
 *  Имя длиннее 50 Meta молча не показывает → без воронки (StageUpdate_<этап>), совсем
 *  длинный этап — обрезка до 50 (хвостовые '_' убираем). */
export function suggestEvent(pipelineName: string, stageName: string): string {
  const p = slugRu(pipelineName), s = slugRu(stageName);
  const full = `StageUpdate_${p ? p + '_' : ''}${s}`;
  if (full.length <= META_EVENT_NAME_MAX) return full;
  const name = `StageUpdate_${s}`;
  return (name.length <= META_EVENT_NAME_MAX ? name : name.slice(0, META_EVENT_NAME_MAX)).replace(/_+$/, '');
}
/** Телефон для матчинга: НОРМАЛИЗОВАННЫЙ E.164 без '+' → sha256, как требует Meta.
 *  Критично: без кода страны и без обработки KZ-префикса 8→7 хеш НЕ совпадёт с тем, что хранит Meta
 *  (номер «8 707…» и локальный 10-значный дают другой хеш) → phone-матч = 0. Гоним через общий
 *  normalizePhone (та же нормализация, что и в матчинге переписок), потом снимаем '+'. */
export function hashPhone(raw: string): string | null {
  const e164 = normalizePhone(raw);      // «8 707…»/10-значный → «+7707…»
  if (!e164) return null;
  const d = e164.replace(/\D/g, '');      // Meta ждёт цифры без '+'
  return d.length >= 10 ? sha256(d) : null;
}

export interface CapiEvent {
  eventName: string;            // КАСТОМНОЕ имя ок: 'QualifiedLead' | 'Purchase' | 'StageUpdate_...'
  phone?: string | null;
  ctwaClid?: string | null;     // 100% ключ для WhatsApp-лида
  value?: number | null;        // для продаж
  currency?: string;            // 'KZT'
  eventId?: string;             // дедуп на стороне Meta
  eventTimeSec?: number;        // unix seconds
  sourceUrl?: string | null;    // event_source_url (обязателен для website)
  /** Conversions API for Business Messaging (WhatsApp Cloud API / WABA): action_source=business_messaging,
   *  messaging_channel=whatsapp, user_data.whatsapp_business_account_id (+ page_id для матча по хешам). Только
   *  стандартные события (services/capi-bm.ts), датасет — привязанный к WABA. Без этого поля — прежний website-режим. */
  messaging?: { wabaId: string; pageId?: string | null };
}

/** Собирает payload события для Meta CAPI.
 *  Используем action_source='website' с КАСТОМНЫМИ именами (QualifiedLead и т.п.) + ctwa_clid —
 *  проверено живьём: business_messaging жёстко ограничивает имена стандартными и требует особый
 *  CTWA-dataset, а website-режим принимает любые имена и матчит по ctwa_clid (received:1). Это и есть
 *  рабочая схема Карго (их кампании оптимизируются на кастомные StageUpdate_*-события). */
export function buildEvent(e: CapiEvent): Record<string, any> {
  const user_data: Record<string, any> = {};
  const ph = e.phone ? hashPhone(e.phone) : null;
  if (ph) user_data.ph = [ph];
  if (e.ctwaClid) user_data.ctwa_clid = e.ctwaClid;
  if (e.messaging) {
    user_data.whatsapp_business_account_id = e.messaging.wabaId;
    if (e.messaging.pageId) user_data.page_id = e.messaging.pageId;
  }
  const ev: Record<string, any> = e.messaging
    ? { event_name: e.eventName, event_time: e.eventTimeSec ?? Math.floor(Date.now() / 1000), action_source: 'business_messaging', messaging_channel: 'whatsapp', user_data }
    : {
      event_name: e.eventName,
      event_time: e.eventTimeSec ?? Math.floor(Date.now() / 1000),
      action_source: 'website',
      event_source_url: e.sourceUrl || 'https://wa.me/',
      user_data,
    };
  if (e.eventId) ev.event_id = e.eventId;
  // Валюта по умолчанию — USD: суммы в CAPI шлём в долларах (capi-dispatch: kztToUsd по курсу дня).
  if (e.value != null) ev.custom_data = { value: e.value, currency: e.currency || 'USD' };
  return ev;
}

export interface SendResult { ok: boolean; received?: number; error?: string; fbtrace?: string }

/** Отправляет одно (или несколько) событий в пиксель. testEventCode → уходит в «Тест событий»
 *  Events Manager, без влияния на оптимизацию. */
export async function sendEvents(
  tenantId: string, pixelId: string, events: Record<string, any>[], testEventCode?: string,
): Promise<SendResult> {
  try {
    const token = await getFbAccessToken(tenantId);
    const body = new URLSearchParams();
    body.set('access_token', token);
    body.set('data', JSON.stringify(events));
    if (testEventCode) body.set('test_event_code', testEventCode);
    const res = await fetch(`${FB_API}/${pixelId}/events`, {
      method: 'POST', body, signal: AbortSignal.timeout(15_000),
    });
    const j: any = await res.json().catch(() => ({}));
    if (res.ok && j.events_received != null) return { ok: true, received: j.events_received };
    const err = j.error?.error_user_msg || j.error?.message || `HTTP ${res.status}`;
    log.warn({ tenantId, pixelId, status: res.status, err }, 'capi send failed');
    return { ok: false, error: String(err).slice(0, 300), fbtrace: j.error?.fbtrace_id };
  } catch (e) {
    // Сеть/таймаут(15с)/протухший токен НЕ выбрасываем наружу: иначе один тенант роняет весь тик
    // крона, а ручной /capi/dispatch отдаёт 500. Возвращаем ok:false — вызывающий это уже обрабатывает.
    const err = (e as Error).message || 'network error';
    log.warn({ tenantId, pixelId, err }, 'capi send threw');
    return { ok: false, error: String(err).slice(0, 300) };
  }
}

/** Список пикселей рекламного кабинета — для дропдауна выбора в админке. */
export async function listPixels(tenantId: string, adAccount: string): Promise<{ id: string; name: string; lastFired?: string }[]> {
  const token = await getFbAccessToken(tenantId);
  const res = await fetch(`${FB_API}/${adAccount}/adspixels?fields=id,name,last_fired_time&access_token=${encodeURIComponent(token)}`);
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.data) throw new Error(j.error?.message || `HTTP ${res.status}`);
  return j.data.map((p: any) => ({ id: String(p.id), name: p.name || p.id, lastFired: p.last_fired_time || undefined }));
}
