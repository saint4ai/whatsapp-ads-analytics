// Единый учёт расхода ИИ (решение владельца 06.11): каждый вызов модели попадает в ai_usage
// (проект × день по Алматы × функция × модель). Цены — только здесь (AI_PRICES), остальные модули берут отсюда.
//
// Функции (feature):
//   rop            — разбор переписки ИИ-РОПом обычной моделью
//   rop_hot        — разбор «горячего» диалога (rop_hot_model)
//   night          — ночной ассистент (ответы клиентам ночью)
//   quality_score  — ночная оценка переписок (Message Batches, −50%)
//   quality_report — дневная сводка контроля качества (Sonnet)
//   stt            — расшифровка голосовых своим сервером: $0, считаем количество
// Платформенные вызовы без проекта — tenant_id '_platform'.

import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'ai-usage' });

/** Цены за 1M токенов, USD (промпт до 100K у Haiku). Чтение кеша = 0.1× входа, запись кеша (5 мин) = 1.25× входа. */
export const AI_PRICES: Record<string, { in: number; out: number; cacheRead?: number }> = {
  'claude-haiku-5-5': { in: 0.10, out: 0.50 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.20 },   // у Opus 5.5 чтение кеша дешевле обычного 0.1× ($0.20)
};
export const CACHE_READ_X = 0.1;
export const CACHE_WRITE_X = 1.25;
export const BATCH_DISCOUNT = 0.5;
export const STT_MODEL = 'faster-whisper';
export const PLATFORM = '_platform';

export const AI_FEATURES = ['rop', 'rop_hot', 'night', 'quality_score', 'quality_report', 'stt'] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

export interface TokenUsage { input: number; output: number; cacheRead?: number; cacheWrite?: number }

/** Стоимость вызова по единой таблице цен. Неизвестная модель (или свой сервер) — $0. */
export function aiCost(model: string, u: TokenUsage, opts: { batch?: boolean } = {}): number {
  const p = AI_PRICES[model];
  if (!p) return 0;
  const usd = (u.input * p.in + (u.cacheRead ?? 0) * (p.cacheRead ?? p.in * CACHE_READ_X) + (u.cacheWrite ?? 0) * p.in * CACHE_WRITE_X + u.output * p.out) / 1e6;
  return opts.batch ? usd * BATCH_DISCOUNT : usd;
}

/** Usage из ответа Anthropic → наш формат. */
export function usageOf(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): TokenUsage {
  return { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
}

const ALMATY_MS = 5 * 3600_000;
export const almatyDayOf = (d: Date) => new Date(d.getTime() + ALMATY_MS).toISOString().slice(0, 10);
const dayDate = (key: string) => new Date(`${key}T00:00:00.000Z`);

export interface AiUsageRecord {
  tenantId: string | null;
  feature: AiFeature;
  model: string;
  usage: TokenUsage;
  /** Если не задано — по единой таблице цен (с учётом batch). */
  costUsd?: number;
  batch?: boolean;
  calls?: number;
  at?: Date;
}

/** Записать вызов(ы) в ai_usage. Ошибка учёта не роняет работу (warn в лог). Возвращает стоимость. */
export async function recordAiUsage(r: AiUsageRecord): Promise<number> {
  const cost = r.costUsd ?? aiCost(r.model, r.usage, { batch: r.batch });
  const key = { tenantId: r.tenantId ?? PLATFORM, day: dayDate(almatyDayOf(r.at ?? new Date())), feature: r.feature, model: r.model };
  const inc = {
    calls: r.calls ?? 1, tokensIn: r.usage.input, tokensOut: r.usage.output,
    cacheRead: r.usage.cacheRead ?? 0, cacheWrite: r.usage.cacheWrite ?? 0, costUsd: new Prisma.Decimal(cost.toFixed(6)),
  };
  try {
    await prisma.aiUsage.upsert({
      where: { tenantId_day_feature_model: key },
      create: { ...key, ...inc },
      update: {
        calls: { increment: inc.calls }, tokensIn: { increment: inc.tokensIn }, tokensOut: { increment: inc.tokensOut },
        cacheRead: { increment: inc.cacheRead }, cacheWrite: { increment: inc.cacheWrite }, costUsd: { increment: inc.costUsd },
      },
    });
  } catch (e) {
    log.warn({ feature: r.feature, err: (e as Error).message }, 'ai-usage: не удалось записать расход');
  }
  return cost;
}

// ───────────────────────── отчёт ─────────────────────────

export interface UsageRow { tenantId: string; day: Date; feature: string; model: string; calls: number; tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number; costUsd: number }
interface Agg { calls: number; tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number; costUsd: number }
const zero = (): Agg => ({ calls: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
const add = (a: Agg, r: UsageRow) => { a.calls += r.calls; a.tokensIn += r.tokensIn; a.tokensOut += r.tokensOut; a.cacheRead += r.cacheRead; a.cacheWrite += r.cacheWrite; a.costUsd += r.costUsd; };
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const fin = (a: Agg): Agg => ({ ...a, costUsd: r6(a.costUsd) });

export interface UsageReport {
  periods: { today: Agg; week: Agg; month: Agg; prevMonth: Agg };
  forecastMonthUsd: number;
  /** Проекты × функции за этот месяц. */
  byTenantFeature: Array<{ tenantId: string; feature: string } & Agg>;
  byModel: Array<{ model: string } & Agg>;
  /** 30 дней, $ по дням (и вызовы STT отдельно). */
  daily: Array<{ day: string; costUsd: number; calls: number; stt: number }>;
  stt: { month: number; week: number };
}

/** Сводка расхода из строк ai_usage: периоды, прогноз по темпу 7 дней, проекты × функции, модели, 30 дней. */
export function summarizeUsage(rows: UsageRow[], now: Date): UsageReport {
  const today = almatyDayOf(now);
  const monthStart = `${today.slice(0, 7)}-01`;
  const [y, m] = today.split('-').map(Number);
  const prevMonthStart = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
  const weekStart = almatyDayOf(new Date(now.getTime() - 6 * 864e5));
  const d30 = almatyDayOf(new Date(now.getTime() - 29 * 864e5));
  const periods = { today: zero(), week: zero(), month: zero(), prevMonth: zero() };
  const tf = new Map<string, { tenantId: string; feature: string } & Agg>();
  const bm = new Map<string, { model: string } & Agg>();
  const daily = new Map<string, { day: string; costUsd: number; calls: number; stt: number }>();
  for (let i = 29; i >= 0; i--) { const d = almatyDayOf(new Date(now.getTime() - i * 864e5)); daily.set(d, { day: d, costUsd: 0, calls: 0, stt: 0 }); }
  const stt = { month: 0, week: 0 };
  for (const r of rows) {
    const d = r.day.toISOString().slice(0, 10);
    if (d > today) continue;
    if (d === today) add(periods.today, r);
    if (d >= weekStart) add(periods.week, r);
    if (d >= monthStart) {
      add(periods.month, r);
      const k = `${r.tenantId}|${r.feature}`;
      if (!tf.has(k)) tf.set(k, { tenantId: r.tenantId, feature: r.feature, ...zero() });
      add(tf.get(k)!, r);
      if (!bm.has(r.model)) bm.set(r.model, { model: r.model, ...zero() });
      add(bm.get(r.model)!, r);
      if (r.feature === 'stt') stt.month += r.calls;
    }
    if (d >= prevMonthStart && d < monthStart) add(periods.prevMonth, r);
    if (r.feature === 'stt' && d >= weekStart) stt.week += r.calls;
    if (d >= d30) {
      const x = daily.get(d);
      if (x) { x.costUsd = r6(x.costUsd + r.costUsd); if (r.feature === 'stt') x.stt += r.calls; else x.calls += r.calls; }
    }
  }
  const dayOfMonth = Number(today.slice(8, 10));
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const pace = periods.week.costUsd / 7;
  return {
    periods: { today: fin(periods.today), week: fin(periods.week), month: fin(periods.month), prevMonth: fin(periods.prevMonth) },
    forecastMonthUsd: r6(periods.month.costUsd + pace * (daysInMonth - dayOfMonth)),
    byTenantFeature: [...tf.values()].map(fin as any).sort((a: any, b: any) => b.costUsd - a.costUsd) as UsageReport['byTenantFeature'],
    byModel: [...bm.values()].map(fin as any).sort((a: any, b: any) => b.costUsd - a.costUsd) as UsageReport['byModel'],
    daily: [...daily.values()],
    stt,
  };
}

/** Строки ai_usage с начала прошлого месяца (для отчёта); tenantId — только этот проект. */
export async function loadUsageRows(now: Date, tenantId?: string): Promise<UsageRow[]> {
  const today = almatyDayOf(now);
  const [y, m] = today.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 2, 1));
  const d30 = new Date(`${almatyDayOf(new Date(now.getTime() - 29 * 864e5))}T00:00:00Z`);
  const rows = await prisma.aiUsage.findMany({ where: { day: { gte: from < d30 ? from : d30 }, ...(tenantId ? { tenantId } : {}) } });
  return rows.map((r) => ({ ...r, costUsd: Number(r.costUsd.toString()) }));
}

/** Потрачено проектом по функциям (для лимитов ИИ-РОПа): сегодня и с начала месяца, по Алматы. */
export async function spentByFeatures(tenantId: string, features: AiFeature[], now: Date): Promise<{ today: number; month: number }> {
  const today = almatyDayOf(now);
  const rows = await prisma.aiUsage.groupBy({
    by: ['day'],
    where: { tenantId, feature: { in: features }, day: { gte: dayDate(`${today.slice(0, 7)}-01`), lte: dayDate(today) } },
    _sum: { costUsd: true },
  });
  let t = 0; let mo = 0;
  for (const r of rows) {
    const v = Number(r._sum.costUsd?.toString() ?? 0);
    mo += v;
    if (r.day.toISOString().slice(0, 10) === today) t += v;
  }
  return { today: r6(t), month: r6(mo) };
}
