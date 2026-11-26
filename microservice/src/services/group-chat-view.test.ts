// mapEvoMessage: запись Evolution (findMessages) → строка ленты «Групповых чатов». Формы записей —
// как в хранилище Evolution v2.3 (ключи сверены на живом инстансе, без содержимого).
import { describe, it, expect } from 'vitest';
import { mapEvoMessage } from './group-chat-view.ts';

const rec = (messageType: string, message: object, over: object = {}) => ({
  key: { id: 'ID1', fromMe: false, remoteJid: '1203@g.us', participant: '123456789012345@lid', participantAlt: '77071234567@s.whatsapp.net' },
  pushName: 'Айгерим', messageType, message, messageTimestamp: 1793512921, ...over,
});

describe('mapEvoMessage', () => {
  it('текст: автор — имя WhatsApp, номер — из participantAlt (participant бывает LID)', () => {
    const m = mapEvoMessage(rec('conversation', { conversation: 'Привет' }))!;
    expect(m).toMatchObject({ id: 'ID1', fromMe: false, author: 'Айгерим', phone: '+77071234567', kind: 'text', text: 'Привет' });
    expect(m.at).toBe(new Date(1793512921 * 1000).toISOString());
  });

  it('extendedTextMessage — тоже текст', () => {
    expect(mapEvoMessage(rec('extendedTextMessage', { extendedTextMessage: { text: 'со ссылкой' } }))!.text).toBe('со ссылкой');
  });

  it('фото с подписью, видео, голосовое, документ, стикер — пометки', () => {
    expect(mapEvoMessage(rec('imageMessage', { imageMessage: { caption: 'до/после' } }))!.text).toBe('📷 Фото\nдо/после');
    expect(mapEvoMessage(rec('imageMessage', { imageMessage: {} }))!.text).toBe('📷 Фото');
    expect(mapEvoMessage(rec('audioMessage', { audioMessage: { ptt: true } }))!.text).toBe('🎙 Голосовое сообщение');
    expect(mapEvoMessage(rec('documentMessage', { documentMessage: { fileName: 'прайс.pdf' } }))!.text).toBe('📄 Документ: прайс.pdf');
    expect(mapEvoMessage(rec('stickerMessage', {}))!.kind).toBe('media');
    expect(mapEvoMessage(rec('ptvMessage', {}))!.text).toBe('🎥 Видеосообщение');
  });

  it('реакция и закреп — компактные строки', () => {
    expect(mapEvoMessage(rec('reactionMessage', { reactionMessage: { text: '👍' } }))).toMatchObject({ kind: 'reaction', text: 'реакция 👍' });
    expect(mapEvoMessage(rec('pinInChatMessage', {}))!.kind).toBe('system');
  });

  it('служебные (правка/удаление, шифрованные) и пустой текст — не показываем', () => {
    expect(mapEvoMessage(rec('protocolMessage', { protocolMessage: {} }))).toBeNull();
    expect(mapEvoMessage(rec('secretEncryptedMessage', {}))).toBeNull();
    expect(mapEvoMessage(rec('conversation', { conversation: '  ' }))).toBeNull();
    expect(mapEvoMessage({ key: {}, messageType: 'conversation', message: { conversation: 'x' } })).toBeNull();
  });

  it('своё сообщение (номер клиента): номер не показываем, автор — имя профиля', () => {
    const m = mapEvoMessage(rec('conversation', { conversation: 'ok' }, { key: { id: 'X', fromMe: true, remoteJid: '1203@g.us' }, pushName: 'Luma' }))!;
    expect(m).toMatchObject({ fromMe: true, author: 'Luma', phone: null });
  });

  it('неизвестный тип — видно, что сообщение было', () => {
    expect(mapEvoMessage(rec('eventMessage', {}))).toMatchObject({ kind: 'system', text: '[eventMessage]' });
  });
});
