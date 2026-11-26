// Уведомления ИИ-РОПа в группу продавцов: предикат видимости (тот же, что у очереди), ключ и повтор, тихие часы,
// лимиты (20 с, 40 в час), включение без потопа бэклогом (срочные — шлём), ошибка отправки, закрытая карточка,
// формат сообщения. Очередь (ropQueue), БД и отправка подменены.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { queueVisibility, type NextAction } from './ai-rop-core.ts';
import type { QueueItem } from './ai-rop.ts';

const mem = {
  tenant: null as any,
  queue: [] as QueueItem[],
  states: new Map<string, { notifiedKey: string | null; notifiedAt: Date | null; closed: boolean; status: string }>(),
  sentThisHour: 0,
};
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async () => mem.tenant,
      update: async ({ data }: any) => { Object.assign(mem.tenant, data); },
    },
    ropChatState: {
      findMany: async ({ where }: any) => where.conversationId.in.map((id: string) => ({ conversationId: id, notifiedKey: mem.states.get(id)?.notifiedKey ?? null })),
      findFirst: async ({ where }: any) => mem.states.get(where.conversationId) ?? null,
      update: async ({ where, data }: any) => { Object.assign(mem.states.get(where.conversationId)!, data); },
      count: async () => mem.sentThisHour,
    },
  },
}));
vi.mock('./ai-rop.ts', () => ({ ropQueue: async () => ({ items: mem.queue, upcoming: 0, preparing: 0, generatedAt: '' }) }));

import { formatNotify, inQuietHours, notifyKey, resetNotifyState, runTenantNotify, setNotifyIo } from './rop-notify.ts';

const at = (hm: string) => new Date(`2026-11-06T${hm}:00+05:00`);
const item = (id: string, over: Partial<QueueItem> & { na?: Partial<QueueItem['nextAction']> } = {}): QueueItem => {
  const { na, ...rest } = over;
  return {
    id, name: `Айгерим ${id}`, phone: '87011234567', source: 'ad', campaign: null, silentMin: 1500, waitingMin: null,
    stage: 'price_sent', temperature: 'warm', summary: 's', wants: '', blockers: ['не поняла цену — на свою длину'], unansweredQuestion: null,
    lastClientText: 'А на длинные сколько?', lastClientAt: null, visitedAt: null, hintedAt: '2026-11-06T05:00:00.000Z', group: 'push',
    nextAction: { kind: 'follow_up', text: `Добрый день 🌷 — текст ${id}`, reason: 'r', dueAt: '2026-11-06T04:00:00.000Z', priority: 4, urgent: false, by: 'model', late: false, preparing: false, ...na },
    ...rest,
  };
};
const sent: Array<{ instance: string; group: string; text: string }> = [];
let failSend = false;
let slept = 0;

beforeEach(() => {
  resetNotifyState();
  sent.length = 0; failSend = false; slept = 0;
  mem.tenant = { slug: 'luma', ropEnabled: true, ropNotify: { enabled: true, instance: 'luma_9b536a', groupJid: '120363433121494618@g.us', quietFrom: 21, quietTo: 9, seededAt: '2026-11-01T00:00:00Z' } };
  mem.queue = []; mem.states = new Map(); mem.sentThisHour = 0;
  setNotifyIo({
    sleep: async (ms) => { slept += ms; },
    send: async (instance, group, text) => { if (failSend) throw new Error('Evolution 500'); sent.push({ instance, group, text }); },
  });
});
const put = (...items: QueueItem[]) => { mem.queue = items; for (const i of items) if (!mem.states.has(i.id)) mem.states.set(i.id, { notifiedKey: null, notifiedAt: null, closed: false, status: 'open' }); };

describe('предикат видимости — общий с очередью', () => {
  const a = (over: Partial<NextAction>): NextAction => ({ needed: true, kind: 'follow_up', dueAt: at('10:00').toISOString(), text: 'т', reason: '', priority: 4, urgent: false, by: 'model', ...over });
  it('hidden / upcoming / preparing / show', () => {
    expect(queueVisibility(null, at('12:00'), true)).toBe('hidden');
    expect(queueVisibility(a({ dueAt: at('15:00').toISOString() }), at('12:00'), true)).toBe('upcoming');
    expect(queueVisibility(a({ kind: 'reply_now', dueAt: at('15:00').toISOString() }), at('12:00'), true)).toBe('show');   // клиент ждёт — сразу
    expect(queueVisibility(a({ by: 'rules', pending: true }), at('12:00'), true)).toBe('preparing');
    expect(queueVisibility(a({ by: 'rules', pending: true }), at('12:00'), false)).toBe('show');   // лимит исчерпан — заготовка
    expect(queueVisibility(a({}), at('12:00'), true)).toBe('show');
  });
  it('в группу — только видимые карточки с текстом модели (заготовки правил — нет)', async () => {
    put(item('m1'), item('r1', { na: { by: 'rules', text: 'Заготовка [что уточнить]' } }));
    await runTenantNotify('t1', at('12:00'));
    expect(sent.map((s) => s.text.includes('текст m1'))).toEqual([true]);
  });
});

describe('ключ и повтор', () => {
  it('одну подсказку шлём один раз; новая (сменился срок) — снова', async () => {
    put(item('p1'));
    expect((await runTenantNotify('t1', at('12:00'))).sent).toBe(1);
    expect((await runTenantNotify('t1', at('12:01'))).sent).toBe(0);
    mem.queue = [item('p1', { na: { dueAt: '2026-11-07T04:00:00.000Z' } })];
    expect((await runTenantNotify('t1', at('12:02'))).sent).toBe(1);
    expect(mem.states.get('p1')!.notifiedKey).toBe(notifyKey(mem.queue[0]));
  });
  it('карточку закрыли или отметили «сделано» до отправки — не шлём', async () => {
    put(item('a'), item('b'));
    mem.states.get('a')!.status = 'done';
    mem.states.get('b')!.closed = true;
    expect((await runTenantNotify('t1', at('12:00'))).sent).toBe(0);
  });
  it('уведомления выключены или раздел выключен — ничего', async () => {
    put(item('p1'));
    mem.tenant.ropNotify.enabled = false;
    expect((await runTenantNotify('t1', at('12:00'))).sent).toBe(0);
    mem.tenant.ropNotify.enabled = true; mem.tenant.ropEnabled = false;
    expect((await runTenantNotify('t1', at('12:00'))).sent).toBe(0);
  });
});

describe('тихие часы', () => {
  it('21:00–09:00 копим; в 09:00 шлём по порядку очереди (срочные первыми)', async () => {
    expect(inQuietHours(at('22:30'), 21, 9)).toBe(true);
    expect(inQuietHours(at('08:59'), 21, 9)).toBe(true);
    expect(inQuietHours(at('09:00'), 21, 9)).toBe(false);
    expect(inQuietHours(at('20:59'), 21, 9)).toBe(false);
    expect(inQuietHours(at('03:00'), 9, 9)).toBe(false);
    put(item('urgent', { na: { urgent: true, kind: 'reply_now' }, group: 'waiting' }), item('push'));
    const night = await runTenantNotify('t1', new Date('2026-11-06T23:30:00+05:00'));
    expect(night).toMatchObject({ quiet: true, sent: 0, candidates: 2 });
    const morning = await runTenantNotify('t1', at('09:00'));
    expect(morning.sent).toBe(2);
    expect(sent[0].text).toContain('срочно');
  });
});

describe('лимиты', () => {
  it('пауза 20 с между сообщениями, до 3 за такт; не больше 40 в час', async () => {
    put(item('a'), item('b'), item('c'), item('d'));
    const r = await runTenantNotify('t1', at('12:00'));
    expect(r.sent).toBe(3);
    expect(slept).toBeGreaterThanOrEqual(2 * 19_000);   // между 1→2 и 2→3
    mem.sentThisHour = 40;
    expect((await runTenantNotify('t1', at('12:30'))).sent).toBe(0);
    mem.sentThisHour = 0;
    expect((await runTenantNotify('t1', at('13:00'))).sent).toBe(1);
  });
});

describe('включение без потопа', () => {
  it('бэклог помечается без отправки, срочные и «ждёт < 3 ч» — уходят; дальше обычный режим', async () => {
    mem.tenant.ropNotify.seededAt = null;
    put(
      item('old1'), item('old2'),
      item('late', { group: 'waiting', waitingMin: 600, na: { kind: 'answer_question' } }),     // ждёт 10 ч — не срочно для включения
      item('fresh', { group: 'waiting', waitingMin: 40, na: { kind: 'reply_now' } }),
      item('urg', { na: { urgent: true, kind: 'reply_now' }, group: 'waiting', waitingMin: 300 }),
    );
    const r = await runTenantNotify('t1', at('12:00'));
    expect(r.seeded).toBe(3);
    expect(r.sent).toBe(2);
    expect(sent.map((s) => /текст (\w+)/.exec(s.text)![1]).sort()).toEqual(['fresh', 'urg']);
    expect(mem.tenant.ropNotify.seededAt).toBeTruthy();
    expect(mem.states.get('old1')!.notifiedAt).toBeNull();     // помечено без отправки
    expect((await runTenantNotify('t1', at('12:05'))).sent).toBe(0);
  });
});

describe('ошибка отправки', () => {
  it('не помечаем, без падения; повтор через 5 минут', async () => {
    put(item('p1'));
    failSend = true;
    const r = await runTenantNotify('t1', at('12:00'));
    expect(r).toMatchObject({ sent: 0 });
    expect(r.error).toContain('Evolution 500');
    expect(mem.states.get('p1')!.notifiedKey).toBeNull();
    failSend = false;
    expect((await runTenantNotify('t1', at('12:03'))).sent).toBe(0);   // ждём 5 мин
    expect((await runTenantNotify('t1', at('12:05'))).sent).toBe(1);
  });
});

describe('формат сообщения', () => {
  it('вид, сколько ждёт, клиент, вопрос ≤160, что мешает, готовый текст, wa.me, ссылка на раздел; без длинного тире', () => {
    const long = 'можете пожалуйста у мастера спросить, каким шампунем и масками мыли мне голову '.repeat(4);
    const t = formatNotify(item('x', { group: 'waiting', waitingMin: 45, unansweredQuestion: long, na: { kind: 'answer_question', urgent: true } }), 'luma');
    const lines = t.split('\n');
    expect(lines[0]).toBe('🔔 *Вопрос без ответа* · ждёт 45 мин · срочно');
    expect(lines[1]).toBe('👤 Айгерим x · +7 701 123 45 67 · реклама');
    expect(lines[2].startsWith('💬 «можете')).toBe(true);
    expect(lines[2].length).toBeLessThanOrEqual(166);
    expect(t).toContain('🧩 не поняла цену - на свою длину');
    expect(t).toContain('✍️ *Готовый текст:*\nДобрый день 🌷 - текст x');
    expect(t).toContain('📲 Открыть чат: https://wa.me/77011234567');
    expect(t).toContain('_ИИ-РОП · https://dash.example.kz/luma#rop_');
    expect(t).not.toContain('—');
    const silent = formatNotify(item('y', { name: null, blockers: [] }), 'luma');
    expect(silent.split('\n')[0]).toBe('🔔 *Повторное касание* · молчит 25 ч');
    expect(silent).toContain('👤 +7 701 123 45 67 · реклама');
    expect(silent).not.toContain('🧩');
  });
});
