// Оценка качества переписок нейросетью: ночной прогон (решения владельца 23.10).
//
// Раз в сутки в 03:00 по Алматы (22:00 UTC) по каждому проекту с quality_analysis_enabled:
//   берём переписки, которые молчат больше 24 ч, есть входящее и исходящее, нет оценки текущей
//   PROMPT_VERSION (потолок 500 на проект) → один пакет Message Batches Anthropic на проект.
// Опрос пакетов - отдельный таймер раз в 5 минут: он берёт пакеты из quality_batches (не из памяти), поэтому
// рестарт посреди ожидания (деплой) ничего не теряет. Пакет завершён → запись оценок → сводка Sonnet за день.
//
// Нет ANTHROPIC_API_KEY → джоб не стартует (один warn). Телефоны в Anthropic не уходят: см. заголовок
// services/conversation-quality.ts.

import { config } from '../lib/config.ts';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import {
  DAILY_LOOKBACK_DAYS, collectBatch, currentAlmatyDay, safeError, submitTenantBatch, summarizeTenantDay,
} from '../services/conversation-quality.ts';

const log = logger.child({ component: 'conversation-quality' });

const HOUR_UTC = 22; // 03:00 Almaty: переписок не пишут, лимиты API свободны
const POLL_MS = 5 * 60_000;
const FIRST_POLL_MS = 60_000; // после рестарта подхватываем пакеты, отправленные до него
const DAY_MS = 24 * 3600_000;
const JOB = 'conversation-quality';

let submitTimer: NodeJS.Timeout | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let polling = false;

const tenantLabel = async (tenantId: string): Promise<string> => {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } });
  return t?.slug ?? tenantId;
};

/** Ночной шаг: по каждому включённому проекту отправить пакет. Экспорт - для тестов. */
export async function runDailySubmit(now: Date = new Date()): Promise<{ tenants: number; queued: number; failed: number }> {
  if (!config.ANTHROPIC_API_KEY) return { tenants: 0, queued: 0, failed: 0 };
  const tenants = await prisma.tenant.findMany({
    where: { active: true, deletedAt: null, qualityAnalysisEnabled: true },
    select: { id: true, slug: true },
  });
  let queued = 0;
  let failed = 0;
  for (const t of tenants) {
    try {
      const r = await submitTenantBatch(t.id, { kind: 'daily', lookbackDays: DAILY_LOOKBACK_DAYS, now });
      queued += r.queued;
      log.info({ slug: t.slug, found: r.found, queued: r.queued, capped: r.capped, skipped: r.skipped, batchId: r.batchId }, 'quality submit done');
    } catch (e) {
      failed++;
      log.warn({ slug: t.slug, err: safeError(e) }, 'quality submit failed');
    }
  }
  const ok = failed === 0;
  if (ok) beat(JOB, DAY_MS); else beatFail(JOB, DAY_MS);
  await reportIntegration('_platform', 'llm_quality', { ok, error: ok ? undefined : 'не удалось отправить пакет, см. лог' }, { alert: false });
  return { tenants: tenants.length, queued, failed };
}

/** Опрос пакетов в работе: завершённые забираем, пишем оценки, затем сводка Sonnet за день. Экспорт - для тестов. */
export async function pollPending(now: Date = new Date()): Promise<{ checked: number; done: number; failed: number }> {
  if (!config.ANTHROPIC_API_KEY || polling) return { checked: 0, done: 0, failed: 0 };
  polling = true;
  let checked = 0;
  let done = 0;
  let failed = 0;
  try {
    const rows = await prisma.qualityBatch.findMany({ where: { status: 'processing' }, orderBy: { submittedAt: 'asc' } });
    for (const row of rows) {
      checked++;
      let slug = row.tenantId;
      try {
        slug = await tenantLabel(row.tenantId);
        const r = await collectBatch(row, now);
        if (r.state === 'pending') continue;
        if (r.state === 'failed') { failed++; beatFail(JOB, DAY_MS); continue; }
        done++;

        // Сводка Sonnet за сутки по итогам пакета. Её сбой не отменяет записанные оценки.
        let summary: { tokensIn: number; tokensOut: number; usd: number } | null = null;
        try {
          summary = await summarizeTenantDay(row.tenantId, currentAlmatyDay(now), row.promptVersion);
        } catch (e) {
          log.warn({ slug, err: safeError(e) }, 'quality summary failed');
        }
        log.info({
          slug, kind: row.kind, conversations: row.requested, scored: r.scored, failed: r.failed,
          tokens_in: r.tokensIn, tokens_out: r.tokensOut, usd: r.usd,
          summary_tokens_in: summary?.tokensIn ?? 0, summary_tokens_out: summary?.tokensOut ?? 0, summary_usd: summary?.usd ?? 0,
        }, 'quality run done');
        beat(JOB, DAY_MS);
        await reportIntegration('_platform', 'llm_quality', { ok: true }, { alert: false });
      } catch (e) {
        failed++;
        log.warn({ slug, batchId: row.batchId, err: safeError(e) }, 'quality collect failed');
        beatFail(JOB, DAY_MS);
        await reportIntegration('_platform', 'llm_quality', { ok: false, error: safeError(e) }, { alert: false });
      }
    }
  } finally {
    polling = false;
  }
  return { checked, done, failed };
}

function msUntilNextUtcHour(hourUtc: number): number {
  const now = new Date();
  const next = new Date(now);
  next.setUTCHours(hourUtc, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

export function startConversationQuality(): void {
  if (!config.ANTHROPIC_API_KEY) {
    log.warn('ANTHROPIC_API_KEY не задан: оценка качества переписок выключена');
    return;
  }
  if (submitTimer || pollTimer) return;
  const schedule = () => {
    submitTimer = setTimeout(() => {
      runDailySubmit().catch((e) => log.warn({ err: safeError(e) }, 'quality daily failed')).finally(schedule);
    }, msUntilNextUtcHour(HOUR_UTC));
    submitTimer.unref?.();
  };
  schedule();
  const poll = () => { pollPending().catch((e) => log.warn({ err: safeError(e) }, 'quality poll failed')); };
  pollTimer = setInterval(poll, POLL_MS);
  pollTimer.unref?.();
  setTimeout(poll, FIRST_POLL_MS).unref?.();
  log.info('conversation-quality запущен (03:00 Almaty, опрос пакетов раз в 5 мин)');
}

export function stopConversationQuality(): void {
  if (submitTimer) clearTimeout(submitTimer);
  if (pollTimer) clearInterval(pollTimer);
  submitTimer = null;
  pollTimer = null;
}
