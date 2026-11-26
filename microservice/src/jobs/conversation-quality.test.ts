// Ночной джоб оценки качества: кого берёт, как стартует без ключа, как забирает пакет и пишет расход.
// SDK Anthropic замокан; пульс (heartbeat) и статус интеграции - шпионы.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const logs = vi.hoisted(() => ({ info: [] as unknown[][], warn: [] as unknown[][], error: [] as unknown[][] }));
vi.mock('../lib/logger.ts', () => {
  const l = {
    info: (...a: unknown[]) => { logs.info.push(a); },
    warn: (...a: unknown[]) => { logs.warn.push(a); },
    error: (...a: unknown[]) => { logs.error.push(a); },
    debug: () => {},
    child: () => l,
  };
  return { logger: l };
});
vi.mock('../lib/prisma.ts', async () => {
  const { qualityPrisma } = await import('../test-fixtures/quality.ts');
  return { prisma: qualityPrisma };
});
vi.mock('@anthropic-ai/sdk', async () => {
  const { mockApi } = await import('../test-fixtures/quality.ts');
  return { default: class { messages = mockApi; } };
});
vi.mock('../lib/heartbeat.ts', () => ({ beat: vi.fn(), beatFail: vi.fn() }));
vi.mock('../integrations/status.ts', async (orig) => ({
  ...(await orig<typeof import('../integrations/status.ts')>()),
  reportIntegration: vi.fn(async () => {}),
}));

import { NOW, TENANT_A, TENANT_B, TENANT_S, seed } from '../test-fixtures/sales.ts';
import { asyncIter, batchResult, goodScoreJson, mockApi, qdb, resetApi, resetQuality } from '../test-fixtures/quality.ts';
import { config } from '../lib/config.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import { PROMPT_VERSION, costUsd } from '../services/conversation-quality.ts';
import { pollPending, runDailySubmit, startConversationQuality, stopConversationQuality } from './conversation-quality.ts';

function setKey(key: string | undefined) { (config as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY = key; }
const DAY_MS = 24 * 3600_000;

const requestIds = (call = 0): string[] =>
  mockApi.batches.create.mock.calls[call][0].requests.map((q: { custom_id: string }) => q.custom_id);

beforeEach(() => {
  seed();
  resetQuality();
  resetApi();
  logs.info.length = 0; logs.warn.length = 0; logs.error.length = 0;
  vi.mocked(beat).mockClear(); vi.mocked(beatFail).mockClear(); vi.mocked(reportIntegration).mockClear();
  setKey('sk-ant-test-FAKE');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
  vi.setSystemTime(NOW);
  mockApi.batches.create.mockImplementation(async () => ({ id: `msgbatch_${mockApi.batches.create.mock.calls.length}` }));
});
afterEach(() => {
  stopConversationQuality();
  vi.useRealTimers();
});

describe('нет ключа Anthropic: джоб не стартует', () => {
  it('один warn, таймеров нет, обращений к SDK и базе нет', async () => {
    setKey(undefined);
    qdb.enabled.add(TENANT_A);
    startConversationQuality();
    expect(vi.getTimerCount()).toBe(0);
    expect(logs.warn.filter((w) => String(w[w.length - 1]).includes('ANTHROPIC_API_KEY'))).toHaveLength(1);
    // Ручной вызов тоже ничего не делает.
    expect(await runDailySubmit(NOW)).toEqual({ tenants: 0, queued: 0, failed: 0 });
    expect(await pollPending(NOW)).toEqual({ checked: 0, done: 0, failed: 0 });
    expect(mockApi.batches.create).not.toHaveBeenCalled();
    expect(qdb.batches).toHaveLength(0);
  });
  it('пустая строка из docker-compose (${ANTHROPIC_API_KEY:-}) тоже считается «ключа нет»', async () => {
    const { z } = await import('zod');
    const field = z.string().optional().transform((v) => v?.trim() || undefined);
    expect(field.parse('')).toBeUndefined();
    expect(field.parse('   ')).toBeUndefined();
    expect(field.parse(undefined)).toBeUndefined();
    expect(field.parse('sk-ant-x')).toBe('sk-ant-x');
  });
  it('с ключом стартует: ночной таймер и опрос пакетов', () => {
    startConversationQuality();
    expect(vi.getTimerCount()).toBe(3); // ночной запуск, повтор опроса, первый опрос после старта
  });
});

describe('ночной запуск: кого берёт', () => {
  it('выключенный проект не берётся: пакет только по включённому, чужих переписок в нём нет', async () => {
    qdb.enabled.add(TENANT_A); // B и S выключены
    const r = await runDailySubmit(NOW);
    expect(r).toEqual({ tenants: 1, queued: 17, failed: 0 });
    expect(mockApi.batches.create).toHaveBeenCalledTimes(1);
    const ids = requestIds();
    expect(ids.some((id) => id.startsWith('b') || id.startsWith('s'))).toBe(false);
    expect(qdb.batches.map((b) => b.tenantId)).toEqual([TENANT_A]);
  });
  it('никто не включён: SDK не вызывается', async () => {
    const r = await runDailySubmit(NOW);
    expect(r.tenants).toBe(0);
    expect(mockApi.batches.create).not.toHaveBeenCalled();
    expect(beat).toHaveBeenCalledWith('conversation-quality', DAY_MS);
  });
  it('удалённый или неактивный проект не берётся даже с флагом', async () => {
    qdb.enabled.add(TENANT_A);
    const { db } = await import('../test-fixtures/sales.ts');
    db.tenants.find((t) => t.id === TENANT_A)!.active = false;
    expect((await runDailySubmit(NOW)).tenants).toBe(0);
    expect(mockApi.batches.create).not.toHaveBeenCalled();
  });
  it('два проекта: по пакету на каждый, переписки не смешиваются', async () => {
    qdb.enabled.add(TENANT_A); qdb.enabled.add(TENANT_B);
    await runDailySubmit(NOW);
    expect(mockApi.batches.create).toHaveBeenCalledTimes(2);
    const byTenant = new Map(qdb.batches.map((b, i) => [b.tenantId, requestIds(i)]));
    expect(byTenant.get(TENANT_B)).toEqual(['b01']);
    expect(byTenant.get(TENANT_A)!.includes('b01')).toBe(false);
    expect(qdb.writes.every((w) => w.ctx === w.tenantId)).toBe(true); // каждая запись в скоупе своего проекта
  });
  it('сбой отправки у одного проекта не останавливает остальных; пульс и статус показывают ошибку', async () => {
    qdb.enabled.add(TENANT_A); qdb.enabled.add(TENANT_S);
    mockApi.batches.create.mockRejectedValueOnce(new Error('Anthropic 529 overloaded'));
    const r = await runDailySubmit(NOW);
    expect(r).toMatchObject({ tenants: 2, failed: 1 });
    expect(qdb.batches).toHaveLength(1); // второй проект отправлен
    expect(beatFail).toHaveBeenCalledWith('conversation-quality', DAY_MS);
    expect(reportIntegration).toHaveBeenCalledWith('_platform', 'llm_quality', expect.objectContaining({ ok: false }), { alert: false });
  });
  it('успешный запуск: beat и статус llm_quality ok', async () => {
    qdb.enabled.add(TENANT_A);
    await runDailySubmit(NOW);
    expect(beat).toHaveBeenCalledWith('conversation-quality', DAY_MS);
    expect(reportIntegration).toHaveBeenCalledWith('_platform', 'llm_quality', { ok: true, error: undefined }, { alert: false });
  });
});

describe('опрос пакета: запись, расход, сводка', () => {
  function sonnetReply() {
    mockApi.create.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({
        headline: 'Менеджеры не предлагают время записи',
        problems: ['next_step', 'follow_up', 'no_reply'],
        actions: [
          { do: 'Предложите время в первом ответе', example: '«Завтра в 15:00 подойдёт?»' },
          { do: 'Напишите молчащему клиенту в тот же день', example: '' },
          { do: 'Ответьте на вопрос о цене сразу', example: '' },
        ],
        kk: {
          headline: 'Менеджерлер клиентті жазылымға дейін алып бармайды',
          actions: [
            { do: 'Нақты уақытты бірінші жауапта ұсыныңыз', example: '«Ертең сағат 15:00 бола ма?»' },
            { do: 'Үнсіз қалған клиентке сол күні жазыңыз', example: '' },
            { do: 'Бағаны бірінші жауапта атаңыз', example: '' },
          ],
        },
        worst_ids: ['a04'],
      }) }],
      stop_reason: 'end_turn', usage: { input_tokens: 1700, output_tokens: 380 },
    });
  }

  it('пакет идёт: ничего не пишем. Завершён: оценки, расход в лог «quality run done», сводка Sonnet', async () => {
    qdb.enabled.add(TENANT_A);
    await runDailySubmit(NOW);
    const ids = requestIds();

    mockApi.batches.retrieve.mockResolvedValue({ processing_status: 'in_progress' });
    expect(await pollPending(NOW)).toMatchObject({ checked: 1, done: 0 });
    expect(qdb.scores).toHaveLength(0);

    mockApi.batches.retrieve.mockResolvedValue({ processing_status: 'ended' });
    mockApi.batches.results.mockResolvedValue(asyncIter(ids.map((id) => batchResult(id, goodScoreJson))));
    sonnetReply();
    expect(await pollPending(NOW)).toMatchObject({ checked: 1, done: 1, failed: 0 });

    expect(qdb.scores).toHaveLength(17);
    expect(qdb.scores.every((s) => s.tenantId === TENANT_A && s.promptVersion === PROMPT_VERSION && s.tokensIn === 2000 && s.tokensOut === 600)).toBe(true);
    expect(qdb.batches[0]).toMatchObject({ status: 'done', scored: 17, failed: 0, tokensIn: 34000, tokensOut: 10200 });
    expect(qdb.batches[0].costUsd).toBeCloseTo(costUsd('claude-haiku-5-5', 34000, 10200, true), 4);
    expect(qdb.reports).toHaveLength(1);
    expect(qdb.reports[0]).toMatchObject({ tenantId: TENANT_A, tokensIn: 1700, tokensOut: 380 });

    const done = logs.info.find((l) => l[l.length - 1] === 'quality run done')!;
    expect(done[0]).toMatchObject({
      slug: 'alpha', kind: 'daily', conversations: 17, scored: 17, failed: 0, tokens_in: 34000, tokens_out: 10200,
      summary_tokens_in: 1700, summary_tokens_out: 380,
    });
    expect((done[0] as { usd: number }).usd).toBeCloseTo(costUsd('claude-haiku-5-5', 34000, 10200, true), 4);
    expect((done[0] as { summary_usd: number }).summary_usd).toBeCloseTo(costUsd('claude-sonnet-5-5', 1700, 380, false), 4);
    // В лог не попал ни один телефон и ни одного текста переписки.
    expect(JSON.stringify(logs)).not.toMatch(/\+7\d{10}|\d{10,}/);
  });

  it('рестарт посреди ожидания: пакет берётся из базы, не из памяти', async () => {
    qdb.enabled.add(TENANT_A);
    qdb.batches.push({
      batchId: 'msgbatch_old', tenantId: TENANT_A, kind: 'daily', promptVersion: PROMPT_VERSION, model: 'claude-haiku-5-5', requested: 2,
      status: 'processing', scored: 0, failed: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, error: null,
      submittedAt: new Date(NOW.getTime() - 3 * 3600_000), finishedAt: null,
    });
    mockApi.batches.retrieve.mockResolvedValue({ processing_status: 'ended' });
    mockApi.batches.results.mockResolvedValue(asyncIter([batchResult('a01', goodScoreJson), batchResult('a02', goodScoreJson)]));
    sonnetReply();
    expect(await pollPending(NOW)).toMatchObject({ done: 1 });
    expect(mockApi.batches.retrieve).toHaveBeenCalledWith('msgbatch_old');
    expect(qdb.scores.map((s) => s.conversationId).sort()).toEqual(['a01', 'a02']);
  });

  it('запись оценок идёт даже если сводка Sonnet упала: оценки целы, сбой в логе', async () => {
    qdb.enabled.add(TENANT_A);
    await runDailySubmit(NOW);
    mockApi.batches.retrieve.mockResolvedValue({ processing_status: 'ended' });
    mockApi.batches.results.mockResolvedValue(asyncIter(requestIds().map((id) => batchResult(id, goodScoreJson))));
    mockApi.create.mockRejectedValue(new Error('529 overloaded'));
    expect(await pollPending(NOW)).toMatchObject({ done: 1, failed: 0 });
    expect(qdb.scores).toHaveLength(17);
    expect(qdb.reports).toHaveLength(0);
    expect(logs.warn.some((w) => w[w.length - 1] === 'quality summary failed')).toBe(true);
  });

  it('сбой при сборе: пакет остаётся processing (повторим через 5 минут), пульс красный', async () => {
    qdb.enabled.add(TENANT_A);
    await runDailySubmit(NOW);
    mockApi.batches.retrieve.mockRejectedValue(new Error('network down'));
    expect(await pollPending(NOW)).toMatchObject({ checked: 1, failed: 1 });
    expect(qdb.batches[0].status).toBe('processing');
    expect(beatFail).toHaveBeenCalled();
  });

  it('пакет старше 25 часов и не завершился: failed, следующий ночной прогон отправит заново', async () => {
    qdb.enabled.add(TENANT_A);
    await runDailySubmit(NOW);
    mockApi.batches.retrieve.mockResolvedValue({ processing_status: 'in_progress' });
    await pollPending(new Date(NOW.getTime() + 26 * 3600_000));
    expect(qdb.batches[0].status).toBe('failed');
    mockApi.batches.create.mockClear();
    const r = await runDailySubmit(new Date(NOW.getTime() + 27 * 3600_000));
    expect(r.queued).toBeGreaterThan(0);
  });
});
