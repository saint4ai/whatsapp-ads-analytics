// Сообщение группового чата из Evolution API (POST /chat/findMessages) → строка ленты в админке
// (вкладка «Групповые чаты», handlers/group-chats-admin.ts). Чистая функция, без I/O.
// Медиа не скачиваем — показываем пометку и подпись: просмотр только текста ленты.

export interface GroupChatLine {
  id: string;
  at: string;                 // ISO
  fromMe: boolean;            // от подключённого номера клиента
  author: string;             // имя в WhatsApp (pushName) или номер
  phone: string | null;       // +7… если известен
  kind: 'text' | 'media' | 'reaction' | 'system';
  text: string;
}

/** Номер из JID: '77071234567@s.whatsapp.net' → '+77071234567'. LID-идентификаторы (@lid) — не номер. */
function phoneOf(jid: unknown): string | null {
  const m = /^(\d{7,15})@s\.whatsapp\.net$/.exec(String(jid ?? ''));
  return m ? `+${m[1]}` : null;
}

function withCaption(label: string, caption: unknown): string {
  const c = typeof caption === 'string' ? caption.trim() : '';
  return c ? `${label}\n${c}` : label;
}

/** null — служебная запись без смысла для чтения (правка/удаление, шифрованные служебные). */
export function mapEvoMessage(rec: any): GroupChatLine | null {
  const key = rec?.key ?? {};
  const msg = rec?.message ?? {};
  const type = String(rec?.messageType ?? '');
  const ts = Number(rec?.messageTimestamp);
  if (!key.id || !Number.isFinite(ts)) return null;

  let kind: GroupChatLine['kind'] = 'media';
  let text: string;
  switch (type) {
    case 'conversation': kind = 'text'; text = String(msg.conversation ?? ''); break;
    case 'extendedTextMessage': kind = 'text'; text = String(msg.extendedTextMessage?.text ?? ''); break;
    case 'imageMessage': text = withCaption('📷 Фото', msg.imageMessage?.caption); break;
    case 'albumMessage': text = '🖼 Альбом фото'; break;
    case 'associatedChildMessage': text = '📷 Фото из альбома'; break;
    case 'videoMessage': text = withCaption('🎬 Видео', msg.videoMessage?.caption); break;
    case 'ptvMessage': text = '🎥 Видеосообщение'; break;
    case 'audioMessage': text = msg.audioMessage?.ptt === false ? '🎵 Аудио' : '🎙 Голосовое сообщение'; break;
    case 'documentMessage': text = withCaption(`📄 Документ${msg.documentMessage?.fileName ? ': ' + msg.documentMessage.fileName : ''}`, msg.documentMessage?.caption); break;
    case 'stickerMessage': text = 'Стикер'; break;
    case 'reactionMessage': kind = 'reaction'; text = `реакция ${String(msg.reactionMessage?.text ?? '').trim() || '(снята)'}`; break;
    case 'pollCreationMessage': case 'pollCreationMessageV2': case 'pollCreationMessageV3': {
      const p = msg[type] ?? {};
      const opts = Array.isArray(p.options) ? p.options.map((o: any) => `• ${o?.optionName ?? ''}`).join('\n') : '';
      text = `📊 Опрос: ${p.name ?? ''}${opts ? '\n' + opts : ''}`; break;
    }
    case 'pinInChatMessage': kind = 'system'; text = '📌 закрепил(а) сообщение'; break;
    case 'locationMessage': text = '📍 Геолокация'; break;
    case 'contactMessage': text = `👤 Контакт: ${msg.contactMessage?.displayName ?? ''}`; break;
    case 'protocolMessage': case 'secretEncryptedMessage': case 'senderKeyDistributionMessage': case 'messageContextInfo':
      return null;
    default: kind = 'system'; text = `[${type || 'сообщение'}]`;
  }
  if (kind === 'text' && !text.trim()) return null;

  const phone = key.fromMe ? null : (phoneOf(key.participantAlt) ?? phoneOf(key.participant));
  const name = typeof rec?.pushName === 'string' ? rec.pushName.trim() : '';
  return {
    id: String(key.id),
    at: new Date(ts * 1000).toISOString(),
    fromMe: !!key.fromMe,
    author: key.fromMe ? (name || 'этот номер') : (name || phone || 'участник'),
    phone,
    kind,
    text,
  };
}
