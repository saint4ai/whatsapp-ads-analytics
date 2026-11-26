// Расшифровка голосовых: критерии отбора, кеш (повторно не расшифровываем), лимит в день, недоступность сервиса
// (без падений и без пометок), «слишком длинное», переразбор подсказки ИИ-РОПа, промпт ИИ-РОПа и ночного контроля
// качества с расшифровкой. Сеть и БД подменены.

import { describe, it, expect, beforeEach, vi } from 'vitest';

const mem = {
  tenant: { ropEnabled: true, ropSttDaily: 50 } as any,
  usedToday: 0,
  voices: [] as any[],
  after: new Map<string, any[]>(),
  updates: [] as any[],
  states: new Map<string, any>(),
  media: 0,
  aiUsage: [] as any[],
};
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findUnique: async () => mem.tenant },
    aiUsage: { upsert: async ({ create }: any) => { mem.aiUsage.push(create); } },
    message: {
      count: async () => mem.usedToday,
      findMany: async ({ where, take }: any) => {
        if (where.type) return mem.voices.filter((v) => !v.transcriptAt).slice(0, take);
        return mem.after.get(where.conversationId) ?? [];
      },
      update: async ({ where, data }: any) => { mem.updates.push({ id: where.id, ...data }); const v = mem.voices.find((x) => x.id === where.id); if (v) Object.assign(v, data); },
    },
    ropChatState: {
      findFirst: async ({ where }: any) => mem.states.get(where.conversationId) ?? null,
      update: async ({ where, data }: any) => { Object.assign(mem.states.get(where.conversationId), data); },
    },
  },
}));
vi.mock('./evolution-client.ts', () => ({
  evolution: { getMediaBase64: async () => { mem.media++; return { base64: Buffer.from('OggS fake').toString('base64'), mimetype: 'audio/ogg' }; } },
}));

import { config } from '../lib/config.ts';
import { dailyLeft, needsTranscript, resetSttPause, runTenantStt, setSttCaller, type SttResult } from './stt.ts';
import { buildPrompt, ruleVerdict, NO_BOOKING, type RopMsg } from './ai-rop-core.ts';
import { buildTranscript } from './conversation-quality.ts';

const NOW = new Date('2026-11-06T14:00:00+05:00');
const at = (hm: string) => new Date(`2026-11-06T${hm}:00+05:00`);
const voice = (id: string, conv: string, hm = '12:00') => ({ id, messageId: `wa-${id}`, fromMe: false, type: 'audioMessage', transcriptAt: null, timestamp: at(hm), conversationId: conv,
  conversation: { chatId: `${conv}@s.whatsapp.net`, instance: { instanceName: 'luma' } } });
let sttCalls = 0;
let next: SttResult = { ok: true, text: 'Здравствуйте, сколько стоит тотал блонд на длинные волосы?', language: 'ru', duration: 7, processing: 3 };

beforeEach(() => {
  (config as any).STT_URL = 'http://stt:9000';
  resetSttPause();
  mem.tenant = { ropEnabled: true, ropSttDaily: 50 }; mem.usedToday = 0; mem.voices = []; mem.after = new Map(); mem.updates = []; mem.states = new Map(); mem.media = 0; mem.aiUsage = [];
  sttCalls = 0;
  next = { ok: true, text: 'Здравствуйте, сколько стоит тотал блонд на длинные волосы?', language: 'ru', duration: 7, processing: 3 };
  setSttCaller(async () => { sttCalls++; return next; });
});

describe('когда расшифровывать', () => {
  const v = { fromMe: false, type: 'audioMessage', transcriptAt: null };
  const S = (text: string | null, type = 'conversation'): RopMsg => ({ fromMe: true, type, text, timestamp: at('13:00') });
  it('нет ответа салона / «не слышно, напишите» / только шаблон — да', () => {
    expect(needsTranscript(v, [], true)).toBe(true);
    expect(needsTranscript(v, [S('Извините, не слышно, напишите пожалуйста текстом 🙏')], true)).toBe(true);
    expect(needsTranscript(v, [S(null, 'templateMessage'), S('Вас приветствует студия окрашивания LUMA')], true)).toBe(true);
  });
  it('салон ответил по сути, диалог закрыт, уже расшифровано, голосовое салона — нет', () => {
    expect(needsTranscript(v, [S('Да, на завтра есть 12:00 у топ-мастера, записать вас?')], true)).toBe(false);
    expect(needsTranscript(v, [], false)).toBe(false);
    expect(needsTranscript({ ...v, transcriptAt: at('12:30') }, [], true)).toBe(false);
    expect(needsTranscript({ ...v, fromMe: true }, [], true)).toBe(false);
    expect(needsTranscript({ ...v, type: 'imageMessage' }, [], true)).toBe(false);
  });
  it('лимит в день', () => {
    expect(dailyLeft(50, 12)).toBe(38);
    expect(dailyLeft(50, 60)).toBe(0);
  });
});

describe('такт расшифровки', () => {
  it('расшифровывает, кеширует в сообщении и ставит подсказку на переразбор; повторно не трогает', async () => {
    mem.voices = [voice('v1', 'c1')];
    mem.states.set('c1', { closed: false, nextAction: { kind: 'answer_question', by: 'rules', text: '' } });
    const r = await runTenantStt('t1', NOW);
    expect(r).toMatchObject({ picked: 1, transcribed: 1, failed: 0 });
    expect(mem.updates[0]).toMatchObject({ id: 'v1', transcript: next.ok && next.text, transcriptLang: 'ru' });
    expect(mem.states.get('c1').nextAction.pending).toBe(true);
    // единый учёт: расшифровка записана функцией stt, свой сервер — $0
    expect(mem.aiUsage).toEqual([expect.objectContaining({ tenantId: 't1', feature: 'stt', model: 'faster-whisper', calls: 1 })]);
    expect(Number(mem.aiUsage[0].costUsd.toString())).toBe(0);
    const r2 = await runTenantStt('t1', NOW);
    expect(r2.picked).toBe(0);
    expect(sttCalls).toBe(1);
  });
  it('салон уже ответил по сути — не расшифровываем', async () => {
    mem.voices = [voice('v1', 'c1')];
    mem.after.set('c1', [{ fromMe: true, type: 'conversation', text: 'Да, на завтра есть 12:00 у топ-мастера, записать вас?', timestamp: at('12:05') }]);
    expect((await runTenantStt('t1', NOW)).picked).toBe(0);
    expect(mem.media).toBe(0);
  });
  it('лимит в день исчерпан — ничего не качаем', async () => {
    mem.voices = [voice('v1', 'c1')];
    mem.usedToday = 50;
    expect((await runTenantStt('t1', NOW)).picked).toBe(0);
    expect(mem.media).toBe(0);
  });
  it('сервис недоступен: без падения, сообщение не помечено (повторим), пауза 10 мин', async () => {
    mem.voices = [voice('v1', 'c1'), voice('v2', 'c2')];
    next = { ok: false, reason: 'unavailable', detail: 'ECONNREFUSED' };
    const r = await runTenantStt('t1', NOW);
    expect(r.unavailable).toBe(true);
    expect(mem.updates).toHaveLength(0);
    expect(sttCalls).toBe(1);
    next = { ok: true, text: 'ок', language: 'ru', duration: 1, processing: 1 };
    expect((await runTenantStt('t1', NOW)).unavailable).toBe(true);   // пауза
    expect(sttCalls).toBe(1);
  });
  it('длиннее 3 минут — помечаем too_long и больше не пробуем', async () => {
    mem.voices = [voice('v1', 'c1')];
    next = { ok: false, reason: 'too_long', detail: '240' };
    await runTenantStt('t1', NOW);
    expect(mem.updates[0]).toMatchObject({ transcript: null, transcriptLang: 'too_long' });
    expect((await runTenantStt('t1', NOW)).picked).toBe(0);
  });
  it('нет STT_URL или раздел выключен — ничего не делаем', async () => {
    mem.voices = [voice('v1', 'c1')];
    (config as any).STT_URL = undefined;
    expect((await runTenantStt('t1', NOW)).unavailable).toBe(true);
    (config as any).STT_URL = 'http://stt:9000';
    mem.tenant.ropEnabled = false;
    expect((await runTenantStt('t1', NOW)).picked).toBe(0);
    expect(mem.media).toBe(0);
  });
});

describe('промпты с расшифровкой', () => {
  const msgs: RopMsg[] = [
    { fromMe: true, type: 'conversation', text: 'Какое окрашивание вас интересует?', timestamp: at('11:00') },
    { fromMe: false, type: 'audioMessage', text: null, timestamp: at('13:30'), transcript: 'Сколько стоит тотал блонд, мой номер 8 701 123 45 67' },
  ];
  it('ИИ-РОП: «[голосовое, расшифровка] текст» без телефонов; вопрос клиента из расшифровки', () => {
    const v = ruleVerdict({ messages: msgs, booking: NO_BOOKING, now: NOW });
    expect(v.closed).toBe(false);
    if (v.closed) return;
    expect(v.facts.question).toContain('тотал блонд');
    expect(v.facts.lastClientShown).toContain('🎤');
    const p = buildPrompt({ now: NOW, facts: v.facts, verdict: v, booking: NO_BOOKING, source: { ad: false, campaign: null }, prevSummary: null, newMessages: msgs, totalNew: 2 });
    expect(p).toContain('[голосовое, расшифровка] Сколько стоит тотал блонд');
    expect(p).not.toMatch(/701|45 67/);
  });
  it('без расшифровки — по-прежнему «[голосовое]»', () => {
    const v = ruleVerdict({ messages: [msgs[0], { ...msgs[1], transcript: null }], booking: NO_BOOKING, now: NOW });
    if (v.closed) return;
    const p = buildPrompt({ now: NOW, facts: v.facts, verdict: v, booking: NO_BOOKING, source: { ad: false, campaign: null }, prevSummary: null, newMessages: [msgs[0], { ...msgs[1], transcript: null }], totalNew: 2 });
    expect(p).toContain('Клиент: [голосовое]');
  });
  it('ночной контроль качества берёт расшифровку', () => {
    const t = buildTranscript([{ ...msgs[0] }, { ...msgs[1] }], 2)!;
    expect(t).toContain('[голосовое сообщение, расшифровка] Сколько стоит тотал блонд');
    expect(t).not.toMatch(/701/);
  });
});
