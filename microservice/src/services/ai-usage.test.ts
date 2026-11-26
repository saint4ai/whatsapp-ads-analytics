// Единый учёт расхода ИИ: цены из одной таблицы (кеш 0.1× / 1.25×, Batch −50%), запись (upsert с инкрементом),
// сводка (периоды, прогноз, проекты × функции, модели, 30 дней, STT), миграция 046 (backfill из всех источников,
// идемпотентно), API «Расход ИИ» (только админ).

import { describe, it, expect, vi, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';

const rows: any[] = [];
const upserts: any[] = [];
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    aiUsage: {
      upsert: async (q: any) => { upserts.push(q); },
      findMany: async ({ where }: any) => rows.filter((r) => !where.tenantId || r.tenantId === where.tenantId).map((r) => ({ ...r, costUsd: { toString: () => String(r.costUsd) } })),
    },
    tenant: { findMany: async () => [{ id: 'luma-id', slug: 'luma', name: 'LUMA' }] },
  },
}));
vi.mock('../handlers/admin.ts', () => ({
  requireAuth: (req: any, reply: any) => { if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; } return true; },
}));

import { AI_PRICES, aiCost, recordAiUsage, summarizeUsage, type UsageRow } from './ai-usage.ts';
import { ROP_PRICES, ropCostUsd } from './ai-rop-core.ts';
import { costUsd } from './conversation-quality.ts';

const NOW = new Date('2026-11-06T14:00:00+05:00');
const row = (day: string, feature: string, model: string, costUsd: number, calls = 10, tenantId = 'luma-id'): UsageRow =>
  ({ tenantId, day: new Date(`${day}T00:00:00Z`), feature, model, calls, tokensIn: calls * 800, tokensOut: calls * 300, cacheRead: calls * 4000, cacheWrite: 0, costUsd });

describe('цены — одна таблица', () => {
  it('кеш: чтение 0.1×, запись 1.25×; Batch −50%; Opus 5.5 — чтение $0.20; неизвестная модель $0', () => {
    expect(aiCost('claude-haiku-5-5', { input: 1e6, output: 0 })).toBeCloseTo(0.10);
    expect(aiCost('claude-haiku-5-5', { input: 0, output: 0, cacheRead: 1e6 })).toBeCloseTo(0.01);
    expect(aiCost('claude-sonnet-5-5', { input: 0, output: 0, cacheWrite: 1e6 })).toBeCloseTo(2.5);
    expect(aiCost('claude-sonnet-5-5', { input: 1e6, output: 1e6 }, { batch: true })).toBeCloseTo(6);
    expect(aiCost('claude-opus-5-5', { input: 0, output: 0, cacheRead: 1e6 })).toBeCloseTo(0.20);
    expect(aiCost('faster-whisper', { input: 9, output: 9 })).toBe(0);
  });
  it('ИИ-РОП и контроль качества считают по той же таблице', () => {
    expect(ROP_PRICES).toBe(AI_PRICES);
    expect(ropCostUsd('claude-haiku-5-5', { input: 800, cacheRead: 4000, cacheWrite: 0, output: 300 })).toBeCloseTo(aiCost('claude-haiku-5-5', { input: 800, cacheRead: 4000, output: 300 }), 12);
    expect(costUsd('claude-haiku-5-5', 1e6, 1e6, true)).toBeCloseTo(0.30);
  });
});

describe('запись', () => {
  it('upsert по (проект, день Алматы, функция, модель) с инкрементом; без проекта — _platform', async () => {
    upserts.length = 0;
    const c = await recordAiUsage({ tenantId: 't1', feature: 'rop', model: 'claude-haiku-5-5', usage: { input: 800, output: 300, cacheRead: 4000 }, at: new Date('2026-11-06T22:30:00+05:00') });
    expect(c).toBeCloseTo((800 * 0.1 + 4000 * 0.01 + 300 * 0.5) / 1e6, 12);
    expect(upserts[0].where.tenantId_day_feature_model).toMatchObject({ tenantId: 't1', feature: 'rop', model: 'claude-haiku-5-5' });
    expect(upserts[0].where.tenantId_day_feature_model.day.toISOString().slice(0, 10)).toBe('2026-11-06');
    expect(upserts[0].update.calls).toEqual({ increment: 1 });
    expect(upserts[0].update.cacheRead).toEqual({ increment: 4000 });
    await recordAiUsage({ tenantId: null, feature: 'stt', model: 'faster-whisper', usage: { input: 0, output: 0 } });
    expect(upserts[1].create.tenantId).toBe('_platform');
  });
});

describe('сводка', () => {
  const data = [
    row('2026-11-06', 'rop', 'claude-haiku-5-5', 0.10),
    row('2026-11-06', 'night', 'claude-sonnet-5-5', 0.08, 20),
    row('2026-11-03', 'rop', 'claude-haiku-5-5', 0.12),
    row('2026-11-01', 'quality_score', 'claude-haiku-5-5', 0.05, 120),
    row('2026-10-25', 'quality_report', 'claude-sonnet-5-5', 0.04, 1),
    row('2026-11-05', 'stt', 'faster-whisper', 0, 14),
  ];
  it('периоды, прогноз по темпу 7 дней, проекты × функции, модели, 30 дней, STT', () => {
    const r = summarizeUsage(data, NOW);
    expect(r.periods.today.costUsd).toBeCloseTo(0.18);
    expect(r.periods.week.costUsd).toBeCloseTo(0.35);
    expect(r.periods.month.costUsd).toBeCloseTo(0.35);
    expect(r.periods.prevMonth.costUsd).toBeCloseTo(0.04);
    expect(r.forecastMonthUsd).toBeCloseTo(0.35 + (0.35 / 7) * 24, 5);
    expect(r.byTenantFeature.map((x) => x.feature)).toEqual(['rop', 'night', 'quality_score', 'stt']);
    expect(r.byTenantFeature[0]).toMatchObject({ calls: 20, costUsd: 0.22 });
    expect(r.byModel.map((m) => m.model)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'faster-whisper']);
    expect(r.daily).toHaveLength(30);
    expect(r.daily[29]).toMatchObject({ day: '2026-11-06', calls: 30 });
    expect(r.daily.find((d) => d.day === '2026-11-05')!.stt).toBe(14);
    expect(r.stt).toEqual({ month: 14, week: 14 });
  });
});

describe('миграция 046', () => {
  const sql = readFileSync(new URL('../../prisma/migrations/046_ai_usage.sql', import.meta.url), 'utf8');
  it('backfill из всех источников, повторный прогон ничего не удваивает', () => {
    for (const src of ['FROM rop_usage', 'FROM rop_night_dialog', 'FROM quality_batches', 'FROM tenant_quality_reports', 'FROM messages WHERE transcript_at']) expect(sql).toContain(src);
    for (const f of ["'rop'", "'night'", "'quality_score'", "'quality_report'", "'stt'"]) expect(sql).toContain(f);
    expect(sql.match(/INSERT INTO ai_usage/g)).toHaveLength(5);
    expect(sql.match(/\nON CONFLICT DO NOTHING;/g)).toHaveLength(5);
  });
});

describe('API «Расход ИИ»', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    rows.push(row('2026-11-06', 'rop', 'claude-haiku-5-5', 0.10), row('2026-11-06', 'rop', 'claude-haiku-5-5', 0.5, 5, 'other'));
    const { registerAiUsageAdmin } = await import('../handlers/ai-usage-admin.ts');
    app = Fastify();
    await registerAiUsageAdmin(app);
    await app.ready();
  });
  it('без админ-сессии 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/ai-usage' })).statusCode).toBe(401);
  });
  it('платформа: все проекты, имена проектов, цены; проект: только его строки', async () => {
    const all = (await app.inject({ method: 'GET', url: '/admin/ai-usage', headers: { 'x-admin': '1' } })).json();
    expect(all.periods.today.costUsd).toBeCloseTo(0.6);
    expect(all.tenants['luma-id']).toMatchObject({ slug: 'luma' });
    expect(all.prices.map((p: any) => p.model)).toContain('claude-haiku-5-5');
    const one = (await app.inject({ method: 'GET', url: '/admin/tenants/luma-id/ai-usage', headers: { 'x-admin': '1' } })).json();
    expect(one.periods.today.costUsd).toBeCloseTo(0.1);
  });
});
