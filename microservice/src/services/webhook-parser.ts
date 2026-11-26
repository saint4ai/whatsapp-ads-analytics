// Парсинг webhook payload от Evolution API.
// Цель: извлечь sourceAdId / ctwa_clid / referral из любого места,
// где WhatsApp может их закодировать. Прошёл несколько fallback-путей —
// логика собрана из практики AI-targetolog.

export interface ParsedReferral {
  sourceId?: string;       // FB Ad ID
  sourceUrl?: string;
  sourceType?: string;     // обычно 'ad'
  ctwaClid?: string;
  headline?: string;
  body?: string;
  raw: unknown;            // полный externalAdReply / referralData блок
}

export interface ParsedMessage {
  messageId: string;
  remoteJid: string;
  remoteJidAlt?: string;   // на случай @lid
  fromMe: boolean;
  pushName?: string;
  type: string;            // conversation | extendedText | imageMessage | ...
  text?: string;
  mediaUrl?: string;
  timestamp: Date;
  referral?: ParsedReferral;
}

// FB Ad ID: только цифры, длина 14-20. Валидируем чтобы НЕ записать чужой ad_id
// из forwarded-сообщения или поломанного payload.
const FB_AD_ID_REGEX = /^\d{14,20}$/;

function isValidAdId(s: unknown): s is string {
  return typeof s === 'string' && FB_AD_ID_REGEX.test(s);
}

/** Извлечь externalAdReply / referralData с fallback'ами. */
export function extractReferral(message: any): ParsedReferral | undefined {
  if (!message) return undefined;

  // Кандидатные пути, отсортированы от самого частого к редкому
  const candidates: any[] = [
    message?.contextInfo?.externalAdReply,
    message?.extendedTextMessage?.contextInfo?.externalAdReply,
    message?.imageMessage?.contextInfo?.externalAdReply,
    message?.videoMessage?.contextInfo?.externalAdReply,
    message?.audioMessage?.contextInfo?.externalAdReply,
    message?.documentMessage?.contextInfo?.externalAdReply,
    message?.stickerMessage?.contextInfo?.externalAdReply,
    message?.buttonsResponseMessage?.contextInfo?.externalAdReply,
    message?.listResponseMessage?.contextInfo?.externalAdReply,
    message?.referralData,
    message?.contextInfo?.referralData,
  ].filter(Boolean);

  // Также пробуем получить ctwa_clid из conversationContext (новый формат WA)
  const conversationCtx = message?.contextInfo?.conversationContext
    ?? message?.extendedTextMessage?.contextInfo?.conversationContext;

  for (const ext of candidates) {
    const rawSourceId = ext.sourceId ?? ext.source_id ?? ext.adId ?? ext.ad_id;
    const sourceId = rawSourceId != null ? String(rawSourceId) : undefined;
    const ctwaClid = ext.ctwaClid ?? ext.ctwa_clid;
    // Защита от forwarded-injection: если sourceId не похож на FB Ad ID (14-20 цифр) —
    // пропускаем. Это валидный case когда externalAdReply пришёл от чужого баннера через
    // forward/quoted message — записывать чужой ad_id в наш conv нельзя.
    if (sourceId && !isValidAdId(sourceId)) {
      continue;
    }
    if (sourceId || ctwaClid) {
      return {
        sourceId,
        sourceUrl: ext.sourceUrl ?? ext.source_url ?? ext.url,
        sourceType: ext.sourceType ?? ext.source_type ?? 'ad',
        ctwaClid: ctwaClid ? String(ctwaClid) : conversationCtx?.ctwaClid,
        headline: ext.title ?? ext.headline,
        body: ext.body ?? ext.greetingMessageBody,
        raw: ext,
      };
    }
  }

  // Атендай-форк патч: message.key.sourceId. Сюда не дойдёт без отдельного парсинга,
  // т.к. это level выше message-объекта. Обработаем в parseMessageUpsert ниже.
  return undefined;
}

/** Достать text/media из любого варианта типа сообщения. */
function extractContent(message: any): { type: string; text?: string; mediaUrl?: string } {
  if (!message) return { type: 'unknown' };
  if (typeof message.conversation === 'string') return { type: 'conversation', text: message.conversation };
  if (message.extendedTextMessage?.text) return { type: 'extendedText', text: String(message.extendedTextMessage.text) };
  if (message.imageMessage) return { type: 'imageMessage', text: message.imageMessage.caption ?? undefined, mediaUrl: message.imageMessage.url };
  if (message.videoMessage) return { type: 'videoMessage', text: message.videoMessage.caption ?? undefined, mediaUrl: message.videoMessage.url };
  if (message.audioMessage) return { type: 'audioMessage', mediaUrl: message.audioMessage.url };
  if (message.documentMessage) return { type: 'documentMessage', text: message.documentMessage.fileName, mediaUrl: message.documentMessage.url };
  if (message.stickerMessage) return { type: 'stickerMessage', mediaUrl: message.stickerMessage.url };
  if (message.buttonsResponseMessage) return { type: 'buttonsResponseMessage', text: message.buttonsResponseMessage.selectedDisplayText };
  if (message.listResponseMessage) return { type: 'listResponseMessage', text: message.listResponseMessage.title };
  return { type: Object.keys(message)[0] ?? 'unknown' };
}

/** Парсинг блока data из messages.upsert webhook'а. */
export function parseMessageUpsert(data: any): ParsedMessage | null {
  if (!data?.key?.id) return null;
  const messageId = String(data.key.id);
  const remoteJid = String(data.key.remoteJid ?? '');
  if (!remoteJid) return null;

  const content = extractContent(data.message);

  // Защита от forwarded-injection: если сообщение — пересланное (есть quotedMessage
  // в contextInfo), externalAdReply внутри него относится к ЧУЖОЙ переписке. Записывать
  // такой sourceId в наш conv нельзя — мы запишем чужой ad_id.
  const hasQuotedMessage = !!(
    data.message?.contextInfo?.quotedMessage
    || data.message?.extendedTextMessage?.contextInfo?.quotedMessage
    || data.contextInfo?.quotedMessage
  );

  let referral: ParsedReferral | undefined;
  if (!hasQuotedMessage) {
    referral = extractReferral(data.message);

    // Fallback 1: для type=conversation (простой текст) Evolution v2.3.x кладёт
    // externalAdReply на уровне data.contextInfo (не внутри message). Это
    // основной путь для реальных CTWA-сообщений с короткими текстами вроде
    // "Хочу бесплатный урок" — без extendedTextMessage оборачивания.
    if (!referral && data.contextInfo) {
      referral = extractReferral({ contextInfo: data.contextInfo });
    }
  }

  // Fallback 2: Атендай-форк — sourceId в data.key
  if (!referral && data.key?.sourceId) {
    referral = {
      sourceId: String(data.key.sourceId),
      sourceType: 'ad',
      raw: { from: 'key.sourceId' },
    };
  }

  const tsRaw = data.messageTimestamp;
  const ts = tsRaw
    ? new Date(typeof tsRaw === 'number' ? tsRaw * 1000 : Number(tsRaw) * 1000)
    : new Date();

  return {
    messageId,
    remoteJid,
    remoteJidAlt: data.key.remoteJidAlt ?? undefined,
    fromMe: !!data.key.fromMe,
    pushName: data.pushName ?? undefined,
    ...content,
    timestamp: isNaN(ts.getTime()) ? new Date() : ts,
    referral,
  };
}

