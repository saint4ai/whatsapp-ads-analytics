// Ночной ассистент, такт проекта: пробный режим (клиентам не уходит), отправка с паузой 10 с на номер, ночной
// бюджет (без модели — только приветствие), нарушение запретов → «передам администратору», живой ответ салона →
// тишина, ошибка отправки → без повтора, утренняя сводка в группу. БД, модель и отправка подменены.

import { describe, it, expect, beforeEach, vi } from 'vitest';

const mem = {
  tenant: null as any,
  convs: [] as any[],
  msgs: new Map<string, any[]>(),
  dialogs: new Map<string, any>(),
  aiUsage: [] as any[],
  feedback: [] as any[],
};
const key = (c: string, n: Date) => `${c}|${n.toISOString().slice(0, 10)}`;
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findUnique: async () => mem.tenant },
    aiUsage: { upsert: async ({ create }: any) => { mem.aiUsage.push(create); } },
    conversation: { findMany: async () => mem.convs },
    message: { findMany: async ({ where }: any) => [...(mem.msgs.get(where.conversationId) ?? [])].reverse() },
    ropNightFeedback: { findMany: async ({ where, take }: any) => mem.feedback.filter((f) => f.tenantId === where.tenantId).slice(0, take) },
    ropNightDialog: {
      aggregate: async () => ({ _sum: { costUsd: { toString: () => String([...mem.dialogs.values()].reduce((a, d) => a + Number(d.costUsd.toString()), 0)) } } }),
      findUnique: async ({ where }: any) => mem.dialogs.get(key(where.conversationId_night.conversationId, where.conversationId_night.night)) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const k = key(where.conversationId_night.conversationId, where.conversationId_night.night);
        mem.dialogs.set(k, { ...(mem.dialogs.get(k) ?? create), ...update });
      },
      update: async ({ where, data }: any) => { const k = key(where.conversationId_night.conversationId, where.conversationId_night.night); Object.assign(mem.dialogs.get(k), data); },
      findMany: async () => [...mem.dialogs.values()].filter((d) => !d.summarySentAt).map((d) => ({ ...d, conversation: { contactName: 'Айгерим', contactPushName: null, contactPhone: '87011234567' } })),
    },
  },
}));
vi.mock('./ai-rop.ts', () => ({ ropSettings: async () => ({ playbook: 'Сложное окрашивание: топ 49 990 ₸. Администраторы с 09:00.' }) }));
const groupSent: string[] = [];
vi.mock('./rop-notify.ts', () => ({
  parseNotify: (raw: any) => (raw?.groupJid ? raw : null),
  sendToGroup: async (_i: string, _g: string, text: string) => { groupSent.push(text); },
}));

import { config } from '../lib/config.ts';
import { resetNightState, runTenantNight, setNightIo } from './night-assistant.ts';
import { INTRO, FALLBACK, HANDOFF } from './night-core.ts';
import { resetSlotsCache, setSlotsIo } from './night-slots.ts';

const at = (d: string, hm: string) => new Date(`2026-11-${d}T${hm}:00+05:00`);
const sent: Array<{ to: string; text: string }> = [];
let modelReply: any = { reply: 'Тотал блонд у топ-мастера 49 990 ₸ 🌷 Пришлите фото волос?', handoff: false, wants: 'тотал блонд', admin_todo: 'предложить 2 окошка у топ-мастера' };
let modelCalls = 0;
let failSend = false;
let slept = 0;

function chat(id: string, msgs: Array<[boolean, string, string, string]>) {
  mem.convs.push({ id, chatId: `${id}@s.whatsapp.net`, instance: { instanceName: 'luma_9b536a' } });
  mem.msgs.set(id, msgs.map(([fromMe, d, hm, text], i) => ({ id: `${id}-${i}`, messageId: `wa-${id}-${i}`, fromMe, type: 'conversation', text, transcript: null, timestamp: at(d, hm) })));
}
beforeEach(() => {
  (config as any).ANTHROPIC_API_KEY = 'sk-ant-test';
  resetNightState();
  sent.length = 0; groupSent.length = 0; modelCalls = 0; failSend = false; slept = 0;
  modelReply = { reply: 'Тотал блонд у топ-мастера 49 990 ₸ 🌷 Пришлите фото волос?', handoff: false, wants: 'тотал блонд', admin_todo: 'предложить 2 окошка у топ-мастера' };
  mem.tenant = { slug: 'luma', ropEnabled: true, ropNight: { enabled: true, from: 21, to: 9, dailyUsd: 0.5, dryRun: true }, ropNotify: { instance: 'luma_9b536a', groupJid: '1@g.us' } };
  mem.convs = []; mem.msgs = new Map(); mem.dialogs = new Map(); mem.aiUsage = []; mem.feedback = [];
  setNightIo({
    model: async () => { modelCalls++; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(modelReply) }], usage: { input_tokens: 800, output_tokens: 150, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 } } as any; },
    send: async (_i, to, text) => { if (failSend) throw new Error('Evolution 500'); sent.push({ to, text }); return { key: { id: `out-${sent.length}` } }; },
    sleep: async (ms) => { slept += ms; },
  });
});

describe('пробный режим и отправка', () => {
  it('пробный режим: ответ записан в админку, клиенту НЕ отправлен', async () => {
    chat('c1', [[false, '06', '23:00', 'Сколько стоит тотал блонд?']]);
    const r = await runTenantNight('t1', at('06', '23:11'));
    expect(r).toMatchObject({ replied: 1, sent: 0 });
    expect(sent).toHaveLength(0);
    const d = [...mem.dialogs.values()][0];
    expect(d.replies[0]).toMatchObject({ sent: false, by: 'model' });
    expect(d.replies[0].text.startsWith(`Здравствуйте! ${INTRO.ru}`)).toBe(true);
    expect(d.adminTodo).toBe('предложить 2 окошка у топ-мастера');
    // единый учёт: вызов ночного ассистента записан функцией night
    expect(mem.aiUsage).toEqual([expect.objectContaining({ tenantId: 't1', feature: 'night', model: 'claude-sonnet-5-5', calls: 1, cacheRead: 3000 })]);
    // пробный ответ считается «нашим»: повторно тот же клиент не получает второй ответ без нового сообщения
    expect((await runTenantNight('t1', at('06', '23:13'))).replied).toBe(0);
  });
  it('боевой режим: отправка в личный чат, не чаще 1 в 10 с на номер; ошибка — без повтора', async () => {
    mem.tenant.ropNight.dryRun = false;
    chat('c1', [[false, '06', '23:00', 'Сколько стоит?']]);
    chat('c2', [[false, '06', '23:01', 'Можно фото прислать?']]);
    const r = await runTenantNight('t1', at('06', '23:12'));
    expect(r.sent).toBe(2);
    expect(sent.map((s) => s.to)).toEqual(['c1@s.whatsapp.net', 'c2@s.whatsapp.net']);
    expect(slept).toBeGreaterThan(9_000);
    failSend = true;
    chat('c3', [[false, '06', '23:02', 'Есть окошко?']]);
    await runTenantNight('t1', at('06', '23:15'));
    const d3 = [...mem.dialogs.entries()].find(([k]) => k.startsWith('c3'))![1];
    expect(d3.replies[0]).toMatchObject({ sent: false });
    expect(d3.replies[0].error).toContain('Evolution 500');
    failSend = false;
    await runTenantNight('t1', at('06', '23:20'));
    expect(sent.filter((s) => s.to.startsWith('c3'))).toHaveLength(0);   // не повторяем клиенту
  });
});

describe('бюджет и запреты', () => {
  it('ночной бюджет исчерпан — только приветствие без модели, и только первым ответом', async () => {
    mem.tenant.ropNight.dailyUsd = 0;
    chat('c1', [[false, '06', '23:00', 'Сколько стоит?']]);
    await runTenantNight('t1', at('06', '23:11'));
    expect(modelCalls).toBe(0);
    expect([...mem.dialogs.values()][0].replies[0]).toMatchObject({ text: FALLBACK.ru, by: 'fallback' });
  });
  it('ответ модели с окошком или ссылкой — не отправляем его, «передам администратору» и стоп', async () => {
    modelReply = { ...modelReply, reply: 'Завтра есть 12:00, оплатите https://pay.kaspi.kz/x' };
    chat('c1', [[false, '06', '23:00', 'Есть окошко на завтра?']]);
    await runTenantNight('t1', at('06', '23:11'));
    const d = [...mem.dialogs.values()][0];
    expect(d.status).toBe('handed_off');
    expect(d.replies[0].text).toContain(HANDOFF.ru);
    expect(d.replies[0].text).not.toMatch(/12:00|kaspi/);
  });
});

describe('живой ответ салона', () => {
  it('салон ответил сам — ассистент в чате замолкает', async () => {
    chat('c1', [[false, '06', '23:00', 'Сколько стоит?']]);
    await runTenantNight('t1', at('06', '23:11'));
    mem.msgs.get('c1')!.push({ id: 'h', messageId: 'wa-human', fromMe: true, type: 'conversation', text: 'Добрый вечер, это администратор, сейчас подскажу', transcript: null, timestamp: at('06', '23:12') });
    mem.msgs.get('c1')!.push({ id: 'c', messageId: 'wa-c', fromMe: false, type: 'conversation', text: 'Спасибо, жду', transcript: null, timestamp: at('06', '23:13') });
    const r = await runTenantNight('t1', at('06', '23:20'));
    expect(r.silenced).toBe(1);
    expect([...mem.dialogs.values()][0].status).toBe('silenced');
    expect(modelCalls).toBe(1);
  });
});

describe('утро', () => {
  it('в 09:00 — сводка по ночному диалогу в группу продавцов (не в пробном режиме)', async () => {
    mem.tenant.ropNight.dryRun = false;
    chat('c1', [[false, '06', '23:00', 'Сколько стоит тотал блонд?']]);
    await runTenantNight('t1', at('06', '23:11'));
    const r = await runTenantNight('t1', at('07', '09:01'));
    expect(r.summaries).toBe(1);
    expect(groupSent[0]).toContain('🌙 *Ночью вела нейросеть*');
    expect(groupSent[0]).toContain('Администратору:* предложить 2 окошка у топ-мастера');
    expect((await runTenantNight('t1', at('07', '09:30'))).summaries).toBe(0);
  });
  it('выключен — ничего не делает', async () => {
    mem.tenant.ropNight.enabled = false;
    chat('c1', [[false, '06', '23:00', 'Сколько стоит?']]);
    expect((await runTenantNight('t1', at('06', '23:11'))).replied).toBe(0);
  });
});

// Оценки салона из дашборда («Ночной ассистент 🌙») попадают в системный промпт: «так не отвечать» с комментарием и
// правкой, хорошие — как образец тона; чужой проект не подмешивается.
describe('оценки салона в промпте', () => {
  it('👎 с комментарием, правка и 👍 — в промпте; оценки другого проекта — нет', async () => {
    mem.feedback = [
      { tenantId: 't1', verdict: 'bad', original: 'Кератин точно поможет!', comment: 'Не обещать результат', corrected: null },
      { tenantId: 't1', verdict: 'edited', original: 'Цена 49 990', corrected: 'Тотал блонд — 49 990 ₸, цена фиксированная 🌷', comment: null },
      { tenantId: 't1', verdict: 'good', original: 'Пришлите фото волос — мастер подскажет 🤍', comment: null, corrected: null },
      { tenantId: 'other', verdict: 'bad', original: 'ЧУЖОЙ ОТВЕТ', comment: 'чужой', corrected: null },
    ];
    let system = '';
    setNightIo({ model: async (req: any) => { system = req.system[0].text; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(modelReply) }], usage: { input_tokens: 1, output_tokens: 1 } } as any; } });
    chat('c1', [[false, '06', '23:00', 'Сколько стоит тотал блонд?']]);
    await runTenantNight('t1', at('06', '23:11'));
    expect(system).toContain('ОЦЕНКИ САЛОНА');
    expect(system).toContain('ТАК НЕ ОТВЕЧАТЬ: «Кератин точно поможет!»');
    expect(system).toContain('Не обещать результат');
    expect(system).toContain('Тотал блонд — 49 990 ₸, цена фиксированная 🌷');
    expect(system).toContain('Пришлите фото волос — мастер подскажет 🤍');
    expect(system).not.toContain('ЧУЖОЙ');
  });
});

// Этап 2: окошки из Altegio инструментом free_slots (только GET), время только из списка, выбор клиента → текст
// кода и первым в утренней сводке с проверкой «ещё свободно»; Altegio недоступен → без времени.
describe('этап 2: свободные окошки', () => {
  const ALT: Record<string, string[]> = {};
  let altFail = false;
  const altCalls: string[] = [];
  beforeEach(() => {
    mem.tenant.ropNight.slots = true;
    altFail = false; altCalls.length = 0; resetSlotsCache();
    Object.assign(ALT, { '2854471|2026-11-07': ['10:30', '11:00', '15:00'], '2846479|2026-11-07': ['15:30'] });
    setSlotsIo({
      get: async (path: string) => {
        altCalls.push(path);
        if (altFail) throw new Error('Altegio 503');
        if (path === '/book_staff/700001') return [{ id: 2854471, name: 'Жанар Ж', specialization: 'ТОП Мастер', bookable: true }] as any;
        if (path === '/book_staff/700002') return [{ id: 2846479, name: 'Томирис', specialization: 'ТОП Мастер', bookable: true }] as any;
        const t = path.match(/^\/book_times\/\d+\/(\d+)\/(\d{4}-\d{2}-\d{2})$/);
        return (t ? ALT[`${t[1]}|${t[2]}`] ?? [] : []).map((x) => ({ time: x, seance_length: 19800 })) as any;
      },
    });
  });
  // Модель: 1-й ход — вызов free_slots, 2-й — JSON-ответ
  function scripted(final: (toolText: string) => any, input: any = { service: 'complex', location: 'any', category: 'top', day: 'tomorrow', part: 'any' }) {
    const reqs: any[] = [];
    setNightIo({
      model: async (req: any) => {
        reqs.push(JSON.parse(JSON.stringify(req)));
        const usage = { input_tokens: 900, output_tokens: 120 };
        const last = req.messages[req.messages.length - 1];
        if (Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
          return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(final(last.content[0].content)) }], usage } as any;
        }
        if (req.tools) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'free_slots', input }], usage } as any;
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(final('')) }], usage } as any;
      },
    });
    return reqs;
  }
  const ans = (reply: string, chosen = 0) => ({ reply, handoff: false, wants: 'тотал блонд у топ-мастера', admin_todo: 'подтвердить время', chosen });

  it('предлагает время из Altegio; варианты сохранены; в промпте — инструмент и правило «только из списка»', async () => {
    const reqs = scripted((tool) => { expect(tool).toContain('11:00 · Жанар Ж (топ-мастер)'); return ans('Завтра в 11:00 у топ-мастера Жанар или в 15:30 у Томирис — какое удобнее? 🌷'); });
    chat('c1', [[false, '06', '23:00', 'Хочу тотал блонд к топ-мастеру на завтра']]);
    await runTenantNight('t1', at('06', '23:11'));
    expect(reqs[0].tools[0].name).toBe('free_slots');
    expect(reqs[0].system[0].text).toContain('ОКОШКИ (система записи');
    expect(reqs[0].output_config.format.schema.required).toContain('chosen');
    expect(altCalls.every((p) => p.startsWith('/book_'))).toBe(true);
    const d = [...mem.dialogs.values()][0];
    expect(d.replies[0].text).toContain('11:00 у топ-мастера Жанар');
    expect(d.replies[0].offers.map((o: any) => `${o.staff} ${o.time}`)).toEqual(['Жанар Ж 11:00', 'Томирис 15:30']);
    expect(mem.aiUsage).toHaveLength(2);   // два хода модели — оба в учёте расхода
  });

  it('время не из списка — клиенту уходит безопасный ответ без времени', async () => {
    scripted(() => ans('Завтра есть 12:00 у Жанар 🌷'));
    chat('c1', [[false, '06', '23:00', 'Хочу тотал блонд']]);
    await runTenantNight('t1', at('06', '23:11'));
    const d = [...mem.dialogs.values()][0];
    expect(d.replies[0].text).toContain('Утром администратор подберёт ближайшее свободное время');
    expect(d.replies[0].text).not.toContain('12:00');
    expect(d.replies[0].offers).toBeUndefined();
  });

  it('Altegio недоступен — инструмент говорит «не называй время», ответ без времени', async () => {
    altFail = true;
    scripted((tool) => { expect(tool).toContain('не отвечает'); return ans('Утром администратор подберёт время 🌷'); });
    chat('c1', [[false, '06', '23:00', 'Хочу тотал блонд']]);
    await runTenantNight('t1', at('06', '23:11'));
    expect([...mem.dialogs.values()][0].replies[0].text).toContain('Утром администратор подберёт время');
  });

  it('клиент выбрал → «Записала ваше пожелание…» (текст кода), выбор в диалоге, задача администратору', async () => {
    scripted(() => ans('Завтра в 11:00 у Жанар или в 15:30 у Томирис?'));
    chat('c1', [[false, '06', '23:00', 'Хочу тотал блонд к топу']]);
    await runTenantNight('t1', at('06', '23:11'));
    const reqs = scripted(() => ans('Отлично!', 1));
    mem.msgs.get('c1')!.push({ id: 'c1-x', messageId: 'wa-c1-x', fromMe: false, type: 'conversation', text: 'Давайте 11:00 к Жанар', transcript: null, timestamp: at('06', '23:20') });
    await runTenantNight('t1', at('06', '23:22'));
    expect(reqs[0].messages[0].content).toContain("1. завтра, сб 07.11 11:00 · Жанар Ж (топ-мастер) · ЖК Nova");
    const d = [...mem.dialogs.values()][0];
    expect(d.replies[1]).toMatchObject({ by: 'choice', text: "Записала ваше пожелание: завтра, сб 07.11 11:00, топ-мастер Жанар Ж, ЖК Nova. Утром администратор подтвердит запись и пришлёт ссылку на предоплату 🌷" });
    expect(d.choice).toMatchObject({ date: '2026-11-07', time: '11:00', staff: 'Жанар Ж', locId: 700001 });
    expect(d.adminTodo).toContain('подтвердить запись и отправить ссылку на предоплату');
  });

  it('выбранное время успели занять — «уже заняли», выбор не записан', async () => {
    scripted(() => ans('Завтра в 11:00 у Жанар?'));
    chat('c1', [[false, '06', '23:00', 'Хочу тотал блонд']]);
    await runTenantNight('t1', at('06', '23:11'));
    ALT['2854471|2026-11-07'] = ['15:00'];
    scripted(() => ans('Хорошо', 1));
    mem.msgs.get('c1')!.push({ id: 'c1-x', messageId: 'wa-c1-x', fromMe: false, type: 'conversation', text: 'Да, 11:00', transcript: null, timestamp: at('06', '23:20') });
    await runTenantNight('t1', at('06', '23:22'));
    const d = [...mem.dialogs.values()][0];
    expect(d.replies[1].text).toContain('только что заняли');
    expect(d.choice).toBeUndefined();
  });

  it('утренняя сводка: выбравший время — первым, с проверкой «ещё свободно»', async () => {
    mem.tenant.ropNight.dryRun = false;
    mem.dialogs.set('a|2026-11-06', { conversationId: 'a', night: new Date('2026-11-06T00:00:00Z'), replies: [{ at: at('06', '23:00').toISOString(), text: 'Пришлите фото', sent: true }], status: 'active', wants: 'цена', adminTodo: 'ответить', costUsd: { toString: () => '0' } });
    mem.dialogs.set('b|2026-11-06', { conversationId: 'b', night: new Date('2026-11-06T00:00:00Z'), replies: [{ at: at('06', '23:30').toISOString(), text: 'Записала ваше пожелание', sent: true }], status: 'active', wants: 'тотал блонд', adminTodo: 'подтвердить',
      choice: { date: '2026-11-07', time: '11:00', staffId: 2854471, staff: 'Жанар Ж', category: 'top', locId: 700001, location: "ЖК Nova", service: 'Сложное окрашивание', serviceId: 11885647, minutes: 330, at: at('06', '23:30').toISOString() },
      costUsd: { toString: () => '0' } });
    await runTenantNight('t1', at('07', '09:01'));
    expect(groupSent).toHaveLength(2);
    expect(groupSent[0]).toContain("🔥 *Клиент выбрал время: сегодня, сб 07.11 11:00 · Жанар Ж (топ-мастер) · ЖК Nova* — подтвердить и отправить предоплату");
    expect(groupSent[0]).toContain('Окошко сейчас ещё свободно');
    expect(groupSent[1]).not.toContain('Клиент выбрал');
  });

  it('этап 2 выключен — инструмента нет, правило этапа 1 («окошки не называем»)', async () => {
    mem.tenant.ropNight.slots = false;
    const reqs = scripted(() => ({ reply: 'Пришлите фото 🌷', handoff: false, wants: '', admin_todo: '' }));
    chat('c1', [[false, '06', '23:00', 'Хочу тотал блонд']]);
    await runTenantNight('t1', at('06', '23:11'));
    expect(reqs[0].tools).toBeUndefined();
    expect(reqs[0].system[0].text).toContain('Называть свободные окошки');
    expect(altCalls).toEqual([]);
  });
});
