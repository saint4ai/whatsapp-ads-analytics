// Фикстуры для тестов оценки качества переписок нейросетью. Реальных вызовов Anthropic нет: SDK заменён
// на mockApi, БД - на память поверх синтетических данных раздела «Продажи» (test-fixtures/sales.ts).
//
// qualityPrisma - мок prisma: переписки и сообщения берёт из db продаж, свои таблицы (оценки, сводки, пакеты)
// держит в qdb. Мок строг, как RLS: запрос с tenantId в where внутри чужого ALS-контекста бросает ошибку.

import { vi } from 'vitest';
import { getTenantContext } from '../lib/tenant-store.ts';
import { db, memPrisma, type MemConv } from './sales.ts';

export interface QScore {
  tenantId: string; conversationId: string; promptVersion: string; model: string;
  scores: unknown; total: number; lossReason: string | null; errors: unknown; advice: string | null; adviceKk: string | null; evidence: unknown;
  scoredAt: Date; tokensIn: number; tokensOut: number;
}
export interface QReport { tenantId: string; day: Date; model: string; report: unknown; tokensIn: number; tokensOut: number; createdAt: Date }
export interface QBatch {
  batchId: string; tenantId: string; kind: string; promptVersion: string; model: string; requested: number; status: string;
  scored: number; failed: number; tokensIn: number; tokensOut: number; costUsd: number; error: string | null;
  submittedAt: Date; finishedAt: Date | null;
}

export const qdb = {
  /** Записи единого учёта расхода ИИ (ai_usage). */
  aiUsage: [] as Array<{ tenantId: string; feature: string; model: string; calls: number; costUsd: number }>,
  enabled: new Set<string>(),
  scores: [] as QScore[],
  reports: [] as QReport[],
  batches: [] as QBatch[],
  /** Контекст и tenantId каждой записи: проверка, что запись шла в тенант-скоупе. */
  writes: [] as Array<{ op: string; ctx: string | undefined; tenantId: string }>,
  /** ALS-контекст каждого чтения с tenantId в where. */
  reads: [] as Array<{ ctx: string | undefined; tenantId: string }>,
};

export function resetQuality(): void {
  qdb.aiUsage = []; qdb.enabled = new Set(); qdb.scores = []; qdb.reports = []; qdb.batches = []; qdb.writes = []; qdb.reads = [];
}

function check(tenantId: unknown): void {
  const ctx = getTenantContext();
  qdb.reads.push({ ctx, tenantId: String(tenantId) });
  if (ctx && ctx !== tenantId) throw new Error(`tenant scope mismatch: контекст=${ctx} where.tenantId=${String(tenantId)}`);
}

type Range = { gte?: Date; gt?: Date; lte?: Date; lt?: Date };
function inRange(v: Date | null, r: Range | undefined): boolean {
  if (!r) return true;
  if (!v) return false;
  return !((r.gte && v < r.gte) || (r.gt && v <= r.gt) || (r.lte && v > r.lte) || (r.lt && v >= r.lt));
}

function convMatches(c: MemConv, w: any): boolean {
  if (w.tenantId !== undefined && c.tenantId !== w.tenantId) return false;
  if (w.id !== undefined && !(typeof w.id === 'string' ? c.id === w.id : w.id.in.includes(c.id))) return false;
  if (!inRange(c.firstMessageAt, w.firstMessageAt) || !inRange(c.lastMessageAt, w.lastMessageAt)) return false;
  if (w.messages?.some && !db.msgs.some((m) => m.conversationId === c.id && m.fromMe === w.messages.some.fromMe)) return false;
  for (const a of w.AND ?? []) if (!convMatches(c, a)) return false;
  const none = w.qualityScores?.none;
  if (none && qdb.scores.some((s) => s.conversationId === c.id && s.promptVersion === none.promptVersion)) return false;
  return true;
}

const dec = (n: number | null) => (n === null ? null : { toString: () => String(n) });

function scoreMatches(s: QScore, w: any): boolean {
  if (w.tenantId !== undefined && s.tenantId !== w.tenantId) return false;
  if (w.promptVersion !== undefined && s.promptVersion !== w.promptVersion) return false;
  if (w.conversationId !== undefined && s.conversationId !== w.conversationId) return false;
  if (!inRange(s.scoredAt, w.scoredAt)) return false;
  if (w.conversation) {
    const c = db.convs.find((x) => x.id === s.conversationId);
    if (!c || !convMatches(c, w.conversation)) return false;
  }
  return true;
}

export const qualityPrisma = {
  ...memPrisma,
  aiUsage: {
    upsert: async ({ create }: any) => { qdb.aiUsage.push({ tenantId: create.tenantId, feature: create.feature, model: create.model, calls: create.calls, costUsd: Number(create.costUsd.toString()) }); },
  },
  tenant: {
    findUnique: async ({ where }: any) => {
      const ctx = getTenantContext();
      if (ctx && ctx !== where.id) throw new Error(`tenant scope mismatch: контекст=${ctx} читает тенанта ${where.id}`);
      const t = db.tenants.find((x) => x.id === where.id);
      return t ? { ...t, qualityAnalysisEnabled: qdb.enabled.has(t.id) } : null;
    },
    findMany: async ({ where }: any) =>
      db.tenants
        .map((t) => ({ ...t, qualityAnalysisEnabled: qdb.enabled.has(t.id) }))
        .filter((t) => (where.active === undefined || t.active === where.active)
          && (where.qualityAnalysisEnabled === undefined || t.qualityAnalysisEnabled === where.qualityAnalysisEnabled)),
  },
  conversation: {
    findMany: async ({ where, take, orderBy }: any) => {
      check(where.tenantId);
      const key = orderBy && !Array.isArray(orderBy) && orderBy.lastMessageAt ? 'lastMessageAt' : 'firstMessageAt';
      const rows = db.convs.filter((c) => convMatches(c, where))
        .sort((a, b) => (b[key]?.getTime() ?? 0) - (a[key]?.getTime() ?? 0) || b.id.localeCompare(a.id));
      return rows.slice(0, take).map((c) => ({ ...c, saleAmount: dec(c.saleAmount) }));
    },
    count: async ({ where }: any) => {
      check(where.tenantId);
      return db.convs.filter((c) => convMatches(c, where)).length;
    },
  },
  message: {
    ...memPrisma.message,
    // Сообщения переписки для сборки промпта и карточки: where {conversationId, tenantId}, сортировка по времени.
    findMany: async ({ where, take, cursor, skip }: any) => {
      check(where.tenantId);
      let rows = db.msgs.filter((m) => m.conversationId === where.conversationId && (where.tenantId === undefined || m.tenantId === where.tenantId))
        .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime() || a.id.localeCompare(b.id));
      if (cursor) rows = rows.slice(rows.findIndex((m) => m.id === cursor.id) + (skip ?? 0));
      return rows.slice(0, take);
    },
  },
  qualityScore: {
    findMany: async ({ where, take }: any) => {
      check(where.tenantId);
      return qdb.scores.filter((s) => scoreMatches(s, where)).slice(0, take ?? Infinity);
    },
    findFirst: async ({ where }: any) => {
      check(where.tenantId);
      return qdb.scores.find((s) => scoreMatches(s, where)) ?? null;
    },
    count: async ({ where }: any) => {
      check(where.tenantId);
      return qdb.scores.filter((s) => scoreMatches(s, where)).length;
    },
    upsert: async ({ where, create, update }: any) => {
      const k = where.conversationId_promptVersion;
      qdb.writes.push({ op: 'qualityScore.upsert', ctx: getTenantContext(), tenantId: create.tenantId });
      check(create.tenantId);
      const i = qdb.scores.findIndex((s) => s.conversationId === k.conversationId && s.promptVersion === k.promptVersion);
      if (i >= 0) { qdb.scores[i] = { ...qdb.scores[i], ...update }; return qdb.scores[i]; }
      qdb.scores.push(create);
      return create;
    },
  },
  tenantQualityReport: {
    findFirst: async ({ where }: any) => {
      check(where.tenantId);
      return qdb.reports.filter((r) => r.tenantId === where.tenantId).sort((a, b) => b.day.getTime() - a.day.getTime())[0] ?? null;
    },
    upsert: async ({ where, create, update }: any) => {
      const k = where.tenantId_day;
      qdb.writes.push({ op: 'tenantQualityReport.upsert', ctx: getTenantContext(), tenantId: k.tenantId });
      check(k.tenantId);
      const i = qdb.reports.findIndex((r) => r.tenantId === k.tenantId && r.day.getTime() === k.day.getTime());
      if (i >= 0) { qdb.reports[i] = { ...qdb.reports[i], ...update }; return qdb.reports[i]; }
      qdb.reports.push({ createdAt: new Date(), ...create });
      return create;
    },
    aggregate: async ({ where }: any) => {
      const rows = qdb.reports.filter((r) => r.tenantId === where.tenantId);
      return { _sum: { tokensIn: rows.reduce((a, r) => a + r.tokensIn, 0), tokensOut: rows.reduce((a, r) => a + r.tokensOut, 0) } };
    },
  },
  qualityBatch: {
    count: async ({ where }: any) => {
      check(where.tenantId);
      return qdb.batches.filter((b) => b.tenantId === where.tenantId && (where.status === undefined || b.status === where.status)).length;
    },
    create: async ({ data }: any) => {
      qdb.writes.push({ op: 'qualityBatch.create', ctx: getTenantContext(), tenantId: data.tenantId });
      check(data.tenantId);
      const row: QBatch = {
        status: 'processing', scored: 0, failed: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, error: null,
        submittedAt: new Date(), finishedAt: null, ...data,
      };
      qdb.batches.push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      const b = qdb.batches.find((x) => x.batchId === where.batchId)!;
      qdb.writes.push({ op: 'qualityBatch.update', ctx: getTenantContext(), tenantId: b.tenantId });
      check(b.tenantId);
      Object.assign(b, data);
      return b;
    },
    findMany: async ({ where, take }: any) => {
      if (where.tenantId !== undefined) check(where.tenantId);
      return qdb.batches
        .filter((b) => (where.tenantId === undefined || b.tenantId === where.tenantId) && (where.status === undefined || b.status === where.status))
        .sort((a, b) => b.submittedAt.getTime() - a.submittedAt.getTime())
        .slice(0, take ?? Infinity)
        .map((b) => ({ ...b, costUsd: { toString: () => String(b.costUsd) } }));
    },
    aggregate: async ({ where }: any) => ({
      _sum: { costUsd: { toString: () => String(qdb.batches.filter((b) => b.tenantId === where.tenantId).reduce((a, b) => a + b.costUsd, 0)) } },
    }),
  },
};

// ───────────────────────── мок SDK Anthropic ─────────────────────────

/** Общий мок клиента: тест настраивает mockApi.*, vi.mock('@anthropic-ai/sdk') отдаёт его из конструктора. */
export const mockApi = {
  batches: { create: vi.fn(), retrieve: vi.fn(), results: vi.fn() },
  create: vi.fn(),
  countTokens: vi.fn(),
};

export function resetApi(): void {
  mockApi.batches.create.mockReset(); mockApi.batches.retrieve.mockReset(); mockApi.batches.results.mockReset();
  mockApi.create.mockReset(); mockApi.countTokens.mockReset();
}

/** Корректный ответ Haiku: ответ 2, выяснение 1, шага нет, возражений не было, клиент пропал, одна ошибка. */
export const goodScoreJson = {
  answer: { score: 2, quote: 'Окрашивание стоит 25 000 тенге' },
  discovery: { score: 1, quote: 'Какой длины волосы?' },
  next_step: { score: 0, quote: '' },
  objections: { applicable: false, score: 0, quote: '' },
  follow_up: { applicable: true, score: 1, quote: 'Вы ещё думаете?' },
  errors: [{
    kind: 'broken_promise', quote: 'Перезвоню вечером',
    comment: 'Обещал перезвонить и не перезвонил.',
    comment_kk: 'Кешке қайта қоңырауласың деп уәде берді.',
  }],
  loss_reason: 'price',
  advice: 'Предложите конкретное время записи в первом же ответе.',
  advice_kk: 'Нақты уақытты бірінші жауапта-ақ ұсыныңыз.',
};

export function batchResult(customId: string, body: unknown, over: Record<string, unknown> = {}) {
  return {
    custom_id: customId,
    result: {
      type: 'succeeded',
      message: {
        content: [{ type: 'text', text: typeof body === 'string' ? body : JSON.stringify(body) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 2000, output_tokens: 600 },
        ...over,
      },
    },
  };
}

export async function* asyncIter<T>(items: T[]): AsyncGenerator<T> {
  for (const i of items) yield i;
}
