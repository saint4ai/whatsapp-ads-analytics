// Разбор вебхука WhatsApp Cloud API (Meta): entry[].changes[].value → те же ParsedMessage, что даёт Evolution
// (services/webhook-parser.ts), чтобы переписки, атрибуция (referral CTWA) и сообщения писались одной функцией
// (handlers/webhook.ts ingestParsed). Типы сообщений приводятся к именам Evolution — их понимают classify (ИИ-РОП),
// оценка качества и дашборд.
//
// statuses (sent/delivered/read) — по исходящим, которые отправил провайдер номера (у Radar — Corta) своим
// приложением: текста исходящих Meta другим приложениям не отдаёт. По ним создаём маркер исходящего (type
// STATUS_MARKER_TYPE, fromMe, без текста) — для времени первого ответа и «кто написал последним».

import type { ParsedMessage, ParsedReferral } from './webhook-parser.ts';

export const STATUS_MARKER_TYPE = 'statusMarker';

export interface CloudStatus { wamid: string; status: string; recipient: string; timestamp: Date; errors?: unknown }
export interface CloudBatch { phoneNumberId: string | null; wabaId: string | null; messages: ParsedMessage[]; statuses: CloudStatus[] }

const tsOf = (v: unknown): Date => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
};
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/** Тип Cloud API → тип Evolution + текст. Неизвестные — cloud_<type> без текста. */
export function cloudContent(m: any): { type: string; text?: string } {
  switch (m?.type) {
    case 'text': return { type: 'conversation', text: str(m.text?.body) };
    case 'image': return { type: 'imageMessage', text: str(m.image?.caption) };
    case 'video': return { type: 'videoMessage', text: str(m.video?.caption) };
    case 'audio': return { type: 'audioMessage' };
    case 'document': return { type: 'documentMessage', text: str(m.document?.caption) };
    case 'sticker': return { type: 'stickerMessage' };
    case 'reaction': return { type: 'reactionMessage', text: str(m.reaction?.emoji) };
    case 'location': return { type: 'locationMessage', text: str(m.location?.name) ?? str(m.location?.address) };
    case 'contacts': return { type: 'contactMessage' };
    case 'button': return { type: 'buttonsResponseMessage', text: str(m.button?.text) ?? str(m.button?.payload) };
    case 'interactive': {
      const i = m.interactive ?? {};
      if (i.type === 'list_reply') return { type: 'listResponseMessage', text: str(i.list_reply?.title) ?? str(i.list_reply?.description) };
      if (i.type === 'nfm_reply') return { type: 'buttonsResponseMessage', text: str(i.nfm_reply?.body) ?? str(i.nfm_reply?.name) };
      return { type: 'buttonsResponseMessage', text: str(i.button_reply?.title) };
    }
    default: return { type: `cloud_${String(m?.type ?? 'unknown')}` };
  }
}

/** referral CTWA (клик по рекламе «Написать в WhatsApp»): source_id = ad_id, ctwa_clid — ключ матча Meta. */
export function cloudReferral(r: any): ParsedReferral | undefined {
  if (!r || typeof r !== 'object') return undefined;
  const sourceId = r.source_id != null ? String(r.source_id) : undefined;
  const ctwaClid = str(r.ctwa_clid);
  if (!sourceId && !ctwaClid && !str(r.source_url)) return undefined;
  return {
    sourceId, sourceUrl: str(r.source_url), sourceType: str(r.source_type), ctwaClid,
    headline: str(r.headline), body: str(r.body),
    raw: {
      source: 'cloud_api', sourceId, sourceUrl: str(r.source_url), sourceType: str(r.source_type), ctwaClid,
      headline: str(r.headline), body: str(r.body), mediaType: str(r.media_type),
      // Ссылки на превью — без base64 (у Evolution referral тяжёлый из-за миниатюры; здесь только URL)
      imageUrl: str(r.image_url), videoUrl: str(r.video_url), thumbnailUrl: str(r.thumbnail_url),
    },
  };
}

/** Весь вебхук → входящие сообщения и статусы исходящих (по одному phone_number_id на change). */
export function parseCloudWebhook(body: any): CloudBatch[] {
  if (!body || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return [];
  const out: CloudBatch[] = [];
  for (const entry of body.entry) {
    for (const ch of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (ch?.field !== 'messages') continue;
      const v = ch.value ?? {};
      const names = new Map<string, string>();
      for (const c of Array.isArray(v.contacts) ? v.contacts : []) {
        if (c?.wa_id && str(c.profile?.name)) names.set(String(c.wa_id), c.profile.name);
      }
      const messages: ParsedMessage[] = [];
      for (const m of Array.isArray(v.messages) ? v.messages : []) {
        const from = m?.from ? String(m.from).replace(/\D/g, '') : '';
        if (!m?.id || !from) continue;
        const { type, text } = cloudContent(m);
        messages.push({
          messageId: String(m.id),
          remoteJid: `${from}@s.whatsapp.net`,   // номер известен всегда (wa_id), @lid в Cloud API нет
          fromMe: false,
          pushName: names.get(from) ?? names.get(String(m.from)),
          type, text,
          timestamp: tsOf(m.timestamp),
          referral: cloudReferral(m.referral),
        });
      }
      const statuses: CloudStatus[] = [];
      for (const s of Array.isArray(v.statuses) ? v.statuses : []) {
        const to = s?.recipient_id ? String(s.recipient_id).replace(/\D/g, '') : '';
        if (!s?.id || !to || !s.status) continue;
        statuses.push({ wamid: String(s.id), status: String(s.status), recipient: to, timestamp: tsOf(s.timestamp), ...(s.errors ? { errors: s.errors } : {}) });
      }
      out.push({ phoneNumberId: v.metadata?.phone_number_id ? String(v.metadata.phone_number_id) : null, wabaId: entry?.id ? String(entry.id) : null, messages, statuses });
    }
  }
  return out;
}

/** Маркер исходящего по статусу: создаётся по первому статусу (обычно sent) этого wamid; failed — не ответ. */
export function markerFromStatus(s: CloudStatus): ParsedMessage | null {
  if (s.status === 'failed' || s.status === 'deleted') return null;
  return { messageId: s.wamid, remoteJid: `${s.recipient}@s.whatsapp.net`, fromMe: true, type: STATUS_MARKER_TYPE, timestamp: s.timestamp };
}
