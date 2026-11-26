// ИИ-РОП, прогон проекта (runTenant) на памяти вместо БД и подменённой модели (без сети):
//   - закрытое правилами (запись в Altegio + «спасибо», только шаблоны) — без вызова модели;
//   - выбор модели: «горячий» диалог (клиент ждёт) — rop_hot_model, «молчащий» — обычная;
//   - дневной лимит: при исчерпании модель не зовётся, правила пишут подсказку с заготовкой;
//   - нет ключа Anthropic — только правила; сбой модели — пауза по чату, без падения такта;
//   - расход пишется в rop_usage по модели; всё в ALS-контексте своего проекта.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getTenantContext } from '../lib/tenant-store.ts';

const NOW = new Date('2026-11-06T14:00:00+05:00');
const T = 'tenantR';
const at = (hm: string, d = '06') => new Date(`2026-11-${d}T${hm}:00+05:00`);

const mem = {
  tenant: null as any,
  convs: [] as any[], msgs: [] as any[], recs: [] as any[], states: new Map<string, any>(), usage: [] as any[],
  ctx: [] as Array<string | undefined>,
};
const guard = (tenantId: unknown) => {
  const ctx = getTenantContext();
  mem.ctx.push(ctx);
  if (ctx && tenantId !== undefined && ctx !== tenantId) throw new Error('scope');
};
const dec = (n: number) => ({ toString: () => String(n) });

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findUnique: async ({ where }: any) => (where.id === T ? mem.tenant : null) },
    aiUsage: {
      groupBy: async ({ where }: any) => {
        guard(where.tenantId);
        const by = new Map<string, number>();
        for (const u of mem.usage) if (u.tenantId === where.tenantId) by.set(u.day.toISOString(), (by.get(u.day.toISOString()) ?? 0) + Number(u.costUsd.toString()));
        return [...by].map(([d, c]) => ({ day: new Date(d), _sum: { costUsd: dec(c) } }));
      },
      upsert: async ({ where, create, update }: any) => {
        guard(create.tenantId);
        const k = where.tenantId_day_feature_model;
        const row = mem.usage.find((u) => u.tenantId === k.tenantId && u.model === k.model && +u.day === +k.day);
        if (!row) mem.usage.push({ ...create });
        else { row.calls += update.calls.increment; row.costUsd = dec(Number(row.costUsd.toString()) + Number(update.costUsd.increment.toString())); }
      },
    },
    $queryRaw: async () => mem.convs.filter((c) => c.tenantId === T).map((c) => {
      const s = mem.states.get(c.id);
      const fresh = mem.msgs.filter((m) => m.conversationId === c.id && (!s?.analyzedUntil || m.timestamp > s.analyzedUntil));
      return { id: c.id, last_message_at: c.lastMessageAt, last_model_at: s?.lastModelAt ?? null, new_count: fresh.length, oldest_new: fresh[0]?.timestamp ?? null };
    }).filter((r) => r.new_count > 0),
    ropChatState: {
      findUnique: async ({ where }: any) => mem.states.get(where.conversationId) ?? null,
      findMany: async ({ where }: any) => { guard(where.tenantId); return [...mem.states.values()].filter((s) => s.tenantId === where.tenantId && !s.closed && (where.nextAction?.path ? s.status === 'open' && s.nextAction?.pending === true : s.updatedAt < where.updatedAt.lt)); },
      upsert: async ({ where, create, update }: any) => {
        guard(create.tenantId);
        const prev = mem.states.get(where.conversationId);
        mem.states.set(where.conversationId, prev ? { ...prev, ...update } : { ...create });
      },
    },
    conversation: { findFirst: async ({ where }: any) => { guard(where.tenantId); return mem.convs.find((c) => c.id === where.id && c.tenantId === where.tenantId) ?? null; } },
    message: {
      findMany: async ({ where, take }: any) => {
        guard(where.tenantId);
        return mem.msgs.filter((m) => m.conversationId === where.conversationId).sort((a, b) => b.timestamp - a.timestamp).slice(0, take);
      },
    },
    altegioRecord: { findMany: async ({ where }: any) => { guard(where.tenantId); return mem.recs.filter((r) => r.conversationId === where.conversationId); } },
  },
}));

import { config } from '../lib/config.ts';
import { resetRopBackoff, runTenant, setModelCaller } from './ai-rop.ts';

const calls: Array<{ model: string; prompt: string; system: string }> = [];
let fail = false;
const modelJson = (kind: string) => JSON.stringify({
  summary: 'Хочет тотал блонд', stage: 'price_sent', temperature: 'warm', wants: 'тотал', blockers: ['цена'], unanswered_question: '',
  closed: false, close_reason: 'none', action: { kind, text: `Готовый текст ${kind} [время]`, reason: 'Почему' },
});
setModelCaller(async (req: any) => {
  calls.push({ model: req.model, prompt: req.messages[0].content, system: req.system[0].text });
  if (fail) throw Object.assign(new Error('overloaded'), { status: 500 });
  const kind = /Клиент ждёт ответа: нет/.test(req.messages[0].content) ? 'follow_up' : 'reply_now';
  return {
    stop_reason: 'end_turn', content: [{ type: 'text', text: modelJson(kind) }],
    usage: { input_tokens: 800, output_tokens: 300, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0 },
  } as any;
});

function conv(id: string, msgs: Array<[boolean, string, string | null, string?]>, opts: { recs?: any[] } = {}) {
  const ms = msgs.map(([fromMe, hm, text, type], i) => ({ id: `${id}-${i}`, conversationId: id, tenantId: T, fromMe, text, type: type ?? 'conversation', timestamp: at(hm) }));
  mem.convs.push({ id, tenantId: T, chatId: `${id}@s.whatsapp.net`, attributionType: 'ad', sourceAdId: 'ad1', sourceCampaignName: 'Окрашивание', lastMessageAt: ms[ms.length - 1].timestamp });
  mem.msgs.push(...ms);
  mem.recs.push(...(opts.recs ?? []).map((r) => ({ conversationId: id, ...r })));
}

beforeEach(() => {
  (config as any).ANTHROPIC_API_KEY = 'sk-ant-test';
  resetRopBackoff();
  calls.length = 0; fail = false;
  mem.tenant = { id: T, slug: 'luma', ropEnabled: true, ropDailyUsd: dec(2), ropMonthlyUsd: null, ropModel: null, ropHotModel: 'claude-sonnet-5-5', ropPlaybook: null };
  mem.convs = []; mem.msgs = []; mem.recs = []; mem.states = new Map(); mem.usage = []; mem.ctx = [];
  conv('waiting', [[false, '13:40', 'Здравствуйте, сколько стоит тотал блонд на длинные?']]);
  conv('silent', [[false, '11:00', 'Сколько стоит?'], [true, '11:02', 'Сложное окрашивание 39 990 ₸. К какой категории мастера?']]);
  conv('booked', [[false, '10:00', 'Запишите на субботу'], [true, '10:05', 'Записали вас ✨'], [false, '10:06', 'Спасибо!']],
    { recs: [{ attendance: 0, deleted: false, bookedAt: at('10:04'), visitAt: at('12:00', '07') }] });
  conv('templates', [[true, '09:00', null, 'templateMessage']]);
});

describe('runTenant', () => {
  it('правила закрывают очевидное без модели; горячий — горячая модель, молчащий — обычная; плейбук из файла в системном промпте', async () => {
    const r = await runTenant(T, NOW);
    expect(r.analyzed).toBe(4);
    expect(r.modelCalls).toBe(2);
    const byConv = Object.fromEntries(r.outcomes.map((o) => [o.conversationId, o]));
    expect(byConv.booked).toMatchObject({ closed: true, closeReason: 'booked', by: 'rules' });
    expect(byConv.templates).toMatchObject({ closed: true, closeReason: 'outbound_only', by: 'rules' });
    expect(byConv.waiting).toMatchObject({ kind: 'answer_question', by: 'model', model: 'claude-haiku-5-5' });
    expect(byConv.silent).toMatchObject({ kind: 'follow_up', by: 'model', model: 'claude-haiku-5-5' });
    expect(calls.map((c) => c.model).sort()).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5']);
    expect(calls[0].system).toContain('LUMA');                       // плейбук luma.md
    expect(calls[0].system).toBe(calls[1].system);                    // один системный промпт на проект → кеш
    for (const c of calls) expect(c.prompt).not.toMatch(/\+7|@s\.whatsapp/);
    const s = mem.states.get('waiting');
    expect(s.nextAction).toMatchObject({ kind: 'answer_question', text: 'Готовый текст reply_now [время]', by: 'model' });
    expect(s.nextAction.facts.lastFrom).toBe('client');
    expect(mem.usage.map((u) => u.model).sort()).toEqual(['claude-haiku-5-5']);
    // единый учёт расхода ИИ: разбор записан функцией rop (горячих тут нет — функция rop_hot)
    expect(mem.usage.map((u) => `${u.feature}:${u.model}`)).toEqual(['rop:claude-haiku-5-5']);
    expect(mem.ctx.every((c) => c === T)).toBe(true);
  });

  it('обычная модель по настройке проекта; горячая не задана — та же', async () => {
    mem.tenant.ropModel = 'claude-sonnet-5-5'; mem.tenant.ropHotModel = null;
    await runTenant(T, NOW);
    expect(calls.map((c) => c.model)).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5-5']);
  });

  it('дневной лимит исчерпан: модель не зовётся, подсказки от правил с заготовкой', async () => {
    mem.usage.push({ tenantId: T, day: new Date('2026-11-06T00:00:00Z'), model: 'claude-haiku-5-5', calls: 999, costUsd: dec(2) });
    const r = await runTenant(T, NOW);
    expect(calls).toHaveLength(0);
    expect(r.limitReached).toBe(true);
    expect(r.outcomes.find((o) => o.conversationId === 'silent')).toMatchObject({ by: 'rules', skippedModel: 'budget', kind: 'follow_up' });
    expect(mem.states.get('silent').nextAction.text).toContain('[');
  });

  it('месячный лимит тоже останавливает модель', async () => {
    mem.tenant.ropMonthlyUsd = dec(1);
    mem.usage.push({ tenantId: T, day: new Date('2026-11-02T00:00:00Z'), model: 'claude-haiku-5-5', calls: 10, costUsd: dec(1) });
    await runTenant(T, NOW);
    expect(calls).toHaveLength(0);
  });

  it('нет ключа Anthropic — только правила', async () => {
    (config as any).ANTHROPIC_API_KEY = undefined;
    const r = await runTenant(T, NOW);
    expect(calls).toHaveLength(0);
    expect(r.outcomes.find((o) => o.conversationId === 'waiting')).toMatchObject({ by: 'rules', skippedModel: 'no_key', kind: 'answer_question' });
  });

  it('сбой модели: такт не падает, по чату пауза (повтор через минуту модель не зовёт)', async () => {
    fail = true;
    const r = await runTenant(T, NOW);
    expect(r.outcomes.filter((o) => o.error)).toHaveLength(2);
    fail = false; calls.length = 0;
    mem.msgs.push({ id: 'n1', conversationId: 'silent', tenantId: T, fromMe: false, text: 'А в субботу можно?', type: 'conversation', timestamp: at('13:50') });
    mem.convs.find((c) => c.id === 'silent').lastMessageAt = at('13:50');
    await runTenant(T, new Date(NOW.getTime() + 60_000));
    expect(calls).toHaveLength(0);
  });

  it('повторный такт без новых сообщений модель не зовёт; новое сообщение — зовёт (не чаще раза в 10 минут)', async () => {
    await runTenant(T, NOW);
    calls.length = 0;
    await runTenant(T, new Date(NOW.getTime() + 60_000));
    expect(calls).toHaveLength(0);
    mem.msgs.push({ id: 'n2', conversationId: 'silent', tenantId: T, fromMe: false, text: 'А в субботу можно?', type: 'conversation', timestamp: at('14:01') });
    mem.convs.find((c) => c.id === 'silent').lastMessageAt = at('14:01');
    await runTenant(T, at('14:05'));       // пауза 4 мин, но модель была 5 мин назад
    expect(calls).toHaveLength(0);
    await runTenant(T, at('14:11'));
    expect(calls).toHaveLength(1);
  });
});

describe('бэклог: приоритет и лимит вызовов на такт', () => {
  function many() {
    mem.convs = []; mem.msgs = []; mem.recs = []; mem.states = new Map();
    for (let i = 0; i < 10; i++) conv(`silent${i}`, [[false, '10:00', 'Сколько стоит?'], [true, `10:0${i}`, 'Сложное окрашивание 39 990 ₸. К какой категории мастера?']]);
    for (let i = 0; i < 20; i++) conv(`wait${String(i).padStart(2, '0')}`, [[false, '13:30', `Подскажите, сколько стоит тотал блонд на длинные? (${i})`]]);
  }
  it('первый такт: 15 вызовов, сначала все «клиент ждёт»; остальное помечено и добирается следующим тактом (до 60)', async () => {
    many();
    const r1 = await runTenant(T, NOW);
    expect(r1.modelCalls).toBe(15);
    expect(calls.every((c) => /Клиент ждёт ответа: \d/.test(c.prompt))).toBe(true);   // все 15 — ждущие
    const pending = [...mem.states.values()].filter((s) => s.nextAction?.pending);
    expect(pending).toHaveLength(15);                                                  // 5 ждущих + 10 молчащих
    calls.length = 0;
    const r2 = await runTenant(T, new Date(NOW.getTime() + 60_000));
    expect(r2.modelCalls).toBe(15);
    expect(calls.slice(0, 5).every((c) => /Клиент ждёт ответа: \d/.test(c.prompt))).toBe(true);   // ждущие снова первыми
    expect([...mem.states.values()].filter((s) => s.nextAction?.pending)).toHaveLength(0);
    expect([...mem.states.values()].every((s) => s.nextAction?.by === 'model')).toBe(true);
  });
  it('бэклог упирается в дневной бюджет', async () => {
    many();
    await runTenant(T, NOW);
    mem.usage.push({ tenantId: T, day: new Date('2026-11-06T00:00:00Z'), model: 'claude-haiku-5-5', calls: 999, costUsd: dec(2) });
    calls.length = 0;
    await runTenant(T, new Date(NOW.getTime() + 60_000));
    expect(calls).toHaveLength(0);
  });
});
