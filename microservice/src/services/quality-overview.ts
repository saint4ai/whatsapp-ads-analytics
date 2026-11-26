// Чтение оценок качества переписок для клиентского раздела «Продажи»: сводка за период и оценка одной
// переписки. ТОЛЬКО ЧТЕНИЕ, к Anthropic не обращается.
//
// Период (from/to) - те же календарные дни Almaty и та же привязка, что у остальных ответов «Продаж»:
// переписка относится к периоду по дате первого сообщения. Берутся оценки текущей PROMPT_VERSION.
// Проект выключен (quality_analysis_enabled=false) → { enabled: false } и никаких данных.
//
// Изоляция: tenantId ставится в ALS-контекст (RLS), и в каждом where есть явный tenantId.

import { prisma } from '../lib/prisma.ts';
import { tenantStore } from '../lib/tenant-store.ts';
import { MAX_CONVERSATIONS, MIN_SAMPLE, parsePeriod } from './conversation-analytics.ts';
import {
  PROMPT_VERSION, aggregateScores, eligibleWhere, errorKindsOf, looksCut, readScores, sortWorst,
  type Aggregate, type ReportAction, type Scores,
} from './conversation-quality.ts';

const WORST_LIMIT = 5;

/** Совет и комментарии, обрезанные на полуслове в старых оценках, не показываем (looksCut). */
const cleanAdvice = (a: string | null, n: number): string => (a && !looksCut(a, n) ? a : '');
function cleanErrors(v: unknown): unknown {
  if (!Array.isArray(v)) return v;
  return v.map((e) => {
    if (!e || typeof e !== 'object') return e;
    const o = e as { comment?: unknown; comment_kk?: unknown };
    let out: object = e;
    if (typeof o.comment === 'string' && looksCut(o.comment, 90)) out = { ...out, comment: '' };
    if (typeof o.comment_kk === 'string' && looksCut(o.comment_kk, 100)) out = { ...out, comment_kk: '' };
    return out;
  });
}

function withTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  if (!tenantId) throw new Error('tenantId обязателен');
  return tenantStore.run({ tenant: tenantId }, fn);
}

/** Метки для интерфейса: ошибки менеджера и критерии с нулевым баллом. */
export function flagsOf(scores: Scores, errors: unknown): string[] {
  const zero: string[] = [];
  if (scores.answer === 0) zero.push('no_answer');
  if (scores.discovery === 0) zero.push('no_discovery');
  if (scores.next_step === 0) zero.push('no_next_step');
  if (scores.objections === 0) zero.push('objection_failed');
  if (scores.follow_up === 0) zero.push('no_follow_up');
  return [...new Set([...errorKindsOf(errors), ...zero])];
}

/** Сводка текущего формата (Sonnet, format 2): тезисы, подписи проблем подставляет интерфейс. */
export interface ReportV2 {
  day: string; model: string; createdAt: string; format: 2;
  headline: string | null; problems: string[]; actions: ReportAction[];
  /** Те же тезисы по-казахски; null у записей до v4. */
  kk: { headline: string | null; actions: ReportAction[] } | null;
  worstIds: string[]; itemsShown: number;
}
/** Сводка старой записи (до format 2, поля без format): слабое место абзацем и действия строками. */
export interface ReportV1 {
  day: string; model: string; createdAt: string; format: 1;
  weakPoint: string; actions: string[]; worstIds: string[]; itemsShown: number;
}

export interface QualityOverview {
  period: { from: string; to: string; timezone: string };
  enabled: boolean;
  /** scored - оценено; eligible - можно оценивать (молчат больше суток, есть обе стороны); total - всего в периоде. */
  coverage?: { scored: number; eligible: number; total: number };
  /** Оценённых меньше MIN_SAMPLE: выводов по цифрам не делаем. */
  lowData?: boolean;
  stats?: Aggregate;
  worst?: Array<{ id: string; total: number; advice: string; adviceKk: string; lossReason: string | null; flags: string[] }>;
  report?: ReportV1 | ReportV2 | null;
}

export function qualityOverview(tenantId: string, opts: { from: string; to: string; now?: Date }): Promise<QualityOverview> {
  return withTenant(tenantId, async () => {
    const { fromD, toD } = parsePeriod(opts.from, opts.to);
    const period = { from: opts.from, to: opts.to, timezone: 'Asia/Almaty (UTC+5)' };
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { qualityAnalysisEnabled: true } });
    if (!tenant?.qualityAnalysisEnabled) return { period, enabled: false };

    const inPeriod = { gte: fromD, lte: toD };
    const [rows, eligible, total, last] = await Promise.all([
      prisma.qualityScore.findMany({
        where: { tenantId, promptVersion: PROMPT_VERSION, conversation: { tenantId, firstMessageAt: inPeriod } },
        take: MAX_CONVERSATIONS,
        select: { conversationId: true, total: true, scores: true, lossReason: true, errors: true, advice: true, adviceKk: true },
      }),
      prisma.conversation.count({ where: { ...eligibleWhere(tenantId, opts.now ?? new Date()), firstMessageAt: inPeriod } }),
      prisma.conversation.count({ where: { tenantId, firstMessageAt: inPeriod } }),
      prisma.tenantQualityReport.findFirst({ where: { tenantId }, orderBy: { day: 'desc' } }),
    ]);

    const report = last
      ? (() => {
          const base = {
            day: last.day.toISOString().slice(0, 10), model: last.model, createdAt: last.createdAt.toISOString(),
            worstIds: Array.isArray((last.report as Record<string, unknown>)?.worstIds)
              ? ((last.report as Record<string, unknown>).worstIds as unknown[]).map(String) : [],
            itemsShown: Number((last.report as Record<string, unknown>)?.itemsShown ?? 0),
          };
          const r = (last.report ?? {}) as Record<string, unknown>;
          if (r.format === 2) {
            const kkRaw = r.kk && typeof r.kk === 'object' ? (r.kk as Record<string, unknown>) : null;
            const report: ReportV2 = {
              ...base, format: 2,
              headline: typeof r.headline === 'string' ? r.headline : null,
              problems: Array.isArray(r.problems) ? r.problems.map(String) : [],
              actions: Array.isArray(r.actions)
                ? r.actions.filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
                  .map((a) => ({ do: String(a.do ?? ''), example: String(a.example ?? '') }))
                : [],
              kk: kkRaw
                ? {
                    headline: typeof kkRaw.headline === 'string' ? kkRaw.headline : null,
                    actions: Array.isArray(kkRaw.actions)
                      ? kkRaw.actions.filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
                        .map((a) => ({ do: String(a.do ?? ''), example: String(a.example ?? '') }))
                      : [],
                  }
                : null,
            };
            return report;
          }
          // Запись до ведения format: weakPoint абзацем и действия строками.
          const report: ReportV1 = {
            ...base, format: 1,
            weakPoint: String(r.weakPoint ?? ''), actions: Array.isArray(r.actions) ? r.actions.map(String) : [],
          };
          return report;
        })()
      : null;

    return {
      period, enabled: true,
      coverage: { scored: rows.length, eligible, total },
      lowData: rows.length < MIN_SAMPLE,
      stats: aggregateScores(rows),
      worst: sortWorst(rows).slice(0, WORST_LIMIT).map((r) => ({
        id: r.conversationId, total: r.total, advice: cleanAdvice(r.advice, 110), adviceKk: cleanAdvice(r.adviceKk, 120),
        lossReason: r.lossReason, flags: flagsOf(readScores(r.scores), r.errors),
      })),
      report,
    };
  });
}

export interface ConversationQuality {
  total: number;
  scores: Scores;
  lossReason: string | null;
  errors: unknown;
  advice: string;
  adviceKk: string;
  evidence: unknown;
  scoredAt: string;
  promptVersion: string;
}

/** Оценка одной переписки текущей версии промпта или null. Чужой id неотличим от несуществующего. */
export function conversationQuality(tenantId: string, conversationId: string): Promise<ConversationQuality | null> {
  return withTenant(tenantId, async () => {
    const r = await prisma.qualityScore.findFirst({ where: { tenantId, conversationId, promptVersion: PROMPT_VERSION } });
    if (!r) return null;
    return {
      total: r.total, scores: readScores(r.scores), lossReason: r.lossReason, errors: cleanErrors(r.errors),
      advice: cleanAdvice(r.advice, 110), adviceKk: cleanAdvice(r.adviceKk, 120), evidence: r.evidence,
      scoredAt: r.scoredAt.toISOString(), promptVersion: r.promptVersion,
    };
  });
}
