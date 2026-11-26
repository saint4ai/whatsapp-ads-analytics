// Импорт истории рекламных WhatsApp-лидов. Формы записей — как отдаёт Evolution /chat/findMessages.
import { describe, it, expect } from 'vitest';
import { toHistoryMsg, summarizeAdChats, planUpdate } from './wa-history-import.ts';

const AD = '120250000000000001';
const ts = (s: string) => Math.floor(Date.parse(s) / 1000);
const rec = (id: string, jid: string, fromMe: boolean, at: string, over: Record<string, unknown> = {}) => ({
  id, key: { id, fromMe, remoteJid: jid, remoteJidAlt: null, addressingMode: 'pn' },
  pushName: fromMe ? 'Luma Studio' : 'Айгерим', messageType: 'conversation',
  message: { conversation: 'текст' }, messageTimestamp: ts(at), contextInfo: null, ...over,
});
const adCtx = { externalAdReply: { sourceId: AD, ctwaClid: 'clid-1', sourceType: 'ad', thumbnail: '...' } };
const JID = '77011112233@s.whatsapp.net';

describe('toHistoryMsg', () => {
  it('входящее с рекламой → касание', () => {
    const m = toHistoryMsg(rec('a', JID, false, '2026-08-01T10:00:00Z', { contextInfo: adCtx }))!;
    expect(m).toMatchObject({ jid: JID, fromMe: false, pushName: 'Айгерим' });
    expect(m.referral).toMatchObject({ sourceId: AD, ctwaClid: 'clid-1' });
  });

  it('исходящее: без имени салона и без рекламного касания', () => {
    const m = toHistoryMsg(rec('c', JID, true, '2026-08-01T10:01:00Z', { contextInfo: adCtx }))!;
    expect(m.pushName).toBeUndefined();
    expect(m.referral).toBeUndefined();
  });

  it('группы и рассылки отбрасываются', () => {
    expect(toHistoryMsg(rec('d', '120363000000@g.us', false, '2026-08-01T10:00:00Z'))).toBeNull();
    expect(toHistoryMsg(rec('e', 'status@broadcast', false, '2026-08-01T10:00:00Z'))).toBeNull();
  });
});

describe('summarizeAdChats — @lid', () => {
  const LID = '201234567890123@lid';
  const withAlt = (r: any, alt: string) => { r.key.remoteJidAlt = alt; return r; };

  // РЕГРЕССИЯ (сухой прогон 16.10.2026): история пришла под lid, живые переписки — под номером;
  // без склейки 28 уже заведённых рекламных лидов завелись бы второй раз.
  it('lid с парой номер в любом сообщении чата → весь чат под номером', () => {
    const chats = summarizeAdChats([
      rec('1', LID, false, '2026-08-01T10:00:00Z', { contextInfo: adCtx }), // история: lid без номера
      withAlt(rec('2', LID, false, '2026-10-16T10:00:00Z'), JID),          // живое: lid + номер
    ].map(toHistoryMsg) as any);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ chatId: JID, phone: '+77011112233', messagesCount: 2, aliases: [LID] });
  });

  it('lid без пары → заявка без телефона, внутренний id телефоном не считаем', () => {
    const [c] = summarizeAdChats([rec('1', LID, false, '2026-08-01T10:00:00Z', { contextInfo: adCtx })].map(toHistoryMsg) as any);
    expect(c).toMatchObject({ chatId: LID, phone: null, aliases: [] });
  });
});

describe('summarizeAdChats', () => {
  const msgs = [
    rec('1', JID, false, '2026-06-01T10:00:00Z'),                       // давняя органика
    rec('2', JID, false, '2026-08-01T10:00:00Z', { contextInfo: adCtx }), // клик по рекламе
    rec('3', JID, true, '2026-08-01T10:05:00Z'),                        // ответ салона
    rec('4', JID, false, '2026-08-02T09:00:00Z'),
    rec('5', '77059998877@s.whatsapp.net', false, '2026-08-03T10:00:00Z'), // органика без рекламы
  ].reverse().map(toHistoryMsg).filter(Boolean) as any; // Evolution отдаёт свежие первыми

  it('только рекламные чаты; начало лида = рекламное касание, а не давняя органика', () => {
    const [c, ...rest] = summarizeAdChats(msgs);
    expect(rest).toEqual([]);
    expect(c).toMatchObject({ chatId: JID, phone: '+77011112233', contactName: 'Айгерим', messagesCount: 4 });
    expect(c.leadStart.toISOString()).toBe('2026-08-01T10:00:00.000Z');
    expect(c.firstResponseAt!.toISOString()).toBe('2026-08-01T10:05:00.000Z');
    expect(c.lastMessageAt.toISOString()).toBe('2026-08-02T09:00:00.000Z');
    expect(c.referral.sourceId).toBe(AD);
  });
});

describe('planUpdate — переписка уже заведена после подключения', () => {
  const chat = summarizeAdChats([
    rec('2', JID, false, '2026-08-01T10:00:00Z', { contextInfo: adCtx }),
    rec('3', JID, true, '2026-08-01T10:05:00Z'),
  ].map(toHistoryMsg) as any)[0];
  const ex = (over = {}) => ({ id: 'c1', sourceAdId: null, firstMessageAt: new Date('2026-10-15T12:00:00Z'),
    lastMessageAt: new Date('2026-10-16T12:00:00Z'), firstResponseAt: null, messagesCount: 3, contactPhone: '+77011112233', ...over });

  it('органика с 15.10 + реклама в истории → рекламный лид с даты касания', () => {
    const { data, retarget } = planUpdate(ex(), chat);
    expect(retarget).toBe(true);
    expect(data.firstMessageAt).toEqual(new Date('2026-08-01T10:00:00Z'));
    expect(data.lastMessageAt).toBeUndefined(); // живая переписка свежее истории
    expect(data.firstResponseAt).toEqual(new Date('2026-08-01T10:05:00Z'));
  });

  it('то же объявление уже стоит, даты совпадают → ничего не меняем', () => {
    const { data, retarget } = planUpdate(ex({ sourceAdId: AD, firstMessageAt: new Date('2026-08-01T10:00:00Z'), firstResponseAt: new Date('2026-08-01T10:05:00Z') }), chat);
    expect(retarget).toBe(false);
    expect(data).toEqual({});
  });

  it('first-touch: более раннее объявление из истории побеждает позднее живое', () => {
    expect(planUpdate(ex({ sourceAdId: '120250000000000999' }), chat).retarget).toBe(true);
  });
});
