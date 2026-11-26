// Админка оценки качества: догрузка (сухой прогон и пакет) и статус. Доступ только за admin-сессией.
// SDK Anthropic замокан: сухой прогон не должен вызывать batches.create.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', async () => {
  const { qualityPrisma } = await import('../test-fixtures/quality.ts');
  return { prisma: qualityPrisma };
});
vi.mock('@anthropic-ai/sdk', async () => {
  const { mockApi } = await import('../test-fixtures/quality.ts');
  return { default: class { messages = mockApi; } };
});
vi.mock('./admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));

import { NOW, TENANT_A, TENANT_B, seed } from '../test-fixtures/sales.ts';
import { mockApi, qdb, resetApi, resetQuality } from '../test-fixtures/quality.ts';
import { config } from '../lib/config.ts';

let app: FastifyInstance;
const ADMIN = { 'x-admin': '1' };
const url = (id: string, path: string) => `/admin/tenants/${id}/quality/${path}`;
const post = (id: string, body: unknown, headers: Record<string, string> = ADMIN) =>
  app.inject({ method: 'POST', url: url(id, 'backfill'), headers, payload: body as object });
function setKey(key: string | undefined) { (config as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY = key; }

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const { registerQualityAdmin } = await import('./quality-admin.ts');
  app = Fastify();
  await registerQualityAdmin(app);
  await app.ready();
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  seed(); resetQuality(); resetApi();
  setKey('sk-ant-test-FAKE');
  qdb.enabled.add(TENANT_A);
  mockApi.batches.create.mockImplementation(async () => ({ id: `msgbatch_${mockApi.batches.create.mock.calls.length}` }));
  mockApi.countTokens.mockResolvedValue({ input_tokens: 2400 });
});

describe('доступ и проверки', () => {
  it('без admin-сессии 401 на обоих маршрутах, SDK не вызывается', async () => {
    expect((await post(TENANT_A, { days: 30 }, {})).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: url(TENANT_A, 'status') })).statusCode).toBe(401);
    expect(mockApi.countTokens).not.toHaveBeenCalled();
    expect(mockApi.batches.create).not.toHaveBeenCalled();
  });
  it('days: 1..90, целое; без тела 400', async () => {
    for (const body of [{}, { days: 0 }, { days: 91 }, { days: 1.5 }, { days: '30' }, { days: 30, dryRun: 'yes' }]) {
      expect((await post(TENANT_A, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await post(TENANT_A, { days: 90, dryRun: true })).statusCode).toBe(200);
  });
  it('нет ключа Anthropic: 503, ничего не отправлено', async () => {
    setKey(undefined);
    expect((await post(TENANT_A, { days: 30, dryRun: true })).statusCode).toBe(503);
    expect(mockApi.countTokens).not.toHaveBeenCalled();
  });
  it('проекта нет: 404', async () => {
    expect((await post('tenantZ', { days: 30 })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: url('tenantZ', 'status'), headers: ADMIN })).statusCode).toBe(404);
  });
  it('оценка выключена у проекта: 409 и тексты в Anthropic не уходят (даже countTokens)', async () => {
    const res = await post(TENANT_B, { days: 30, dryRun: true });
    expect(res.statusCode).toBe(409);
    expect(mockApi.countTokens).not.toHaveBeenCalled();
    expect(mockApi.batches.create).not.toHaveBeenCalled();
  });
});

describe('догрузка', () => {
  it('dryRun: countTokens по выборке, пакет не отправляется и ничего не пишется', async () => {
    const res = await post(TENANT_A, { days: 30, dryRun: true });
    expect(res.statusCode).toBe(200);
    const j = res.json();
    expect(j).toMatchObject({ dryRun: true, days: 30, conversations: 17, sampled: 17, inputTokens: 2400 * 17, outputTokensAssumed: 17 * 700, capped: false });
    expect(j.usd).toBeGreaterThan(0);
    expect(j.usd).toBeLessThan(0.1);
    expect(mockApi.countTokens).toHaveBeenCalledTimes(17);
    expect(mockApi.batches.create).not.toHaveBeenCalled();
    expect(mockApi.create).not.toHaveBeenCalled();
    expect(qdb.batches).toHaveLength(0);
  });
  it('без dryRun: тот же пакет, id пакета в ответе; повторный запуск пока пакет идёт: 409', async () => {
    const res = await post(TENANT_A, { days: 30 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ dryRun: false, found: 17, queued: 17, capped: false, batchId: 'msgbatch_1' });
    expect(mockApi.batches.create).toHaveBeenCalledTimes(1);
    expect(mockApi.countTokens).not.toHaveBeenCalled();
    expect(qdb.batches[0]).toMatchObject({ kind: 'backfill', tenantId: TENANT_A, status: 'processing' });

    const again = await post(TENANT_A, { days: 30 });
    expect(again.statusCode).toBe(409);
    expect(mockApi.batches.create).toHaveBeenCalledTimes(1);
  });
  it('окно days: переписки старше окна не берутся', async () => {
    // Окно 3 дня от 23.10 12:00: с 20.10 12:00. Входят a09, a10 (вечер 20-го) и g01-g08 (21-е); a01-a08 раньше.
    const res = await post(TENANT_A, { days: 3, dryRun: true });
    expect(res.json().conversations).toBe(10);
  });
  it('сбой Anthropic: 502 без деталей ключа', async () => {
    mockApi.batches.create.mockRejectedValueOnce(new Error('401 invalid x-api-key sk-ant-test-FAKE'));
    const res = await post(TENANT_A, { days: 30 });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain('sk-ant-test-FAKE');
  });
});

describe('статус', () => {
  it('нет запусков: включено, ключ есть, расход ноль', async () => {
    const j = (await app.inject({ method: 'GET', url: url(TENANT_A, 'status'), headers: ADMIN })).json();
    expect(j).toMatchObject({ enabled: true, keyConfigured: true, scoredConversations: 0, pendingBatch: false, batches: [], lastReport: null });
    expect(j.spentUsd).toEqual({ batches: 0, reports: 0, total: 0 });
  });
  it('последние пакеты, расход, последняя сводка; чужого проекта в ответе нет', async () => {
    const base = { promptVersion: 'v1', model: 'claude-haiku-5-5', status: 'done', failed: 1, error: null, finishedAt: new Date(NOW.getTime() + 3600_000) };
    qdb.batches.push(
      { ...base, batchId: 'm1', tenantId: TENANT_A, kind: 'daily', requested: 100, scored: 99, tokensIn: 200_000, tokensOut: 60_000, costUsd: 0.025, submittedAt: new Date(NOW.getTime() - 86_400_000) },
      { ...base, batchId: 'm2', tenantId: TENANT_A, kind: 'backfill', requested: 50, scored: 49, tokensIn: 100_000, tokensOut: 30_000, costUsd: 0.0125, submittedAt: NOW },
      { ...base, batchId: 'mB', tenantId: TENANT_B, kind: 'daily', requested: 9, scored: 9, tokensIn: 1, tokensOut: 1, costUsd: 99, submittedAt: NOW },
    );
    qdb.reports.push({ tenantId: TENANT_A, day: new Date('2026-10-22T00:00:00.000Z'), model: 'claude-sonnet-5-5', report: {}, tokensIn: 10_000, tokensOut: 2_000, createdAt: NOW });
    qdb.reports.push({ tenantId: TENANT_B, day: new Date('2026-10-22T00:00:00.000Z'), model: 'claude-sonnet-5-5', report: {}, tokensIn: 9e6, tokensOut: 9e6, createdAt: NOW });
    const res = await app.inject({ method: 'GET', url: url(TENANT_A, 'status'), headers: ADMIN });
    const j = res.json();
    expect(j.batches.map((b: { batchId: string }) => b.batchId)).toEqual(['m2', 'm1']);
    expect(j.batches[0]).toMatchObject({ kind: 'backfill', status: 'done', requested: 50, scored: 49, failed: 1, usd: 0.0125 });
    expect(j.spentUsd.batches).toBeCloseTo(0.0375, 4);
    expect(j.spentUsd.reports).toBeCloseTo((10_000 * 2 + 2_000 * 10) / 1e6, 4); // 0.04
    expect(j.lastReport).toMatchObject({ day: '2026-10-22', tokensIn: 10_000, tokensOut: 2_000, usd: 0.04 });
    expect(res.body).not.toContain('mB');
  });
});
