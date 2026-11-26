// Дневной Attribution Health: ловим утечку атрибуции РАНЬШЕ, чем менеджер увидит «мало квалов».
// DB-only (без Amo/FB-запросов), высокий сигнал / низкий шум — алёртим только на аномалии,
// НЕ на органический WhatsApp (диалоги без ctwa_clid — это норма, не проблема).
//
// Два сигнала на тенант:
//   1. Backlog UnmatchedAmoEvent (resolvedAt=null) — события Amo, не севшие на диалог
//      (линковка сломана: телефоны не матчатся / гонки не догоняются).
//   2. «Был клик, но ad не резолвнулся» — Conversation с ctwaClid, но sourceAdId=null
//      (реальная потеря: CTWA-метка пришла, а backfill не восстановил ad_id).

import { logger } from '../lib/logger.ts';
import { prisma } from '../lib/prisma.ts';
import { isTelegramConfigured } from '../services/telegram.ts';
import { alertTenantOrOps } from '../services/tenant-telegram.ts';

const log = logger.child({ component: 'attribution-health' });

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;   // раз в сутки
const FIRST_CHECK_DELAY_MS = 5 * 60 * 1000;      // первый прогон через 5 мин
const THRESH_UNMATCHED = Number(process.env.ATTR_HEALTH_UNMATCHED || 25);   // backlog событий на тенант
const THRESH_STUCK = Number(process.env.ATTR_HEALTH_STUCK || 10);           // ctwa есть, ad нет

let timer: NodeJS.Timeout | null = null;

async function runOnce(): Promise<void> {
  // Фильтр обязателен: без него в выборку попадают soft-deleted тенанты (tenant_orbita, deleted_at
  // 2026-06-29) с 4034 unmatched при пороге 25 → ежесуточный алёрт в Telegram про мёртвого клиента.
  // Шумный алёрт хуже отсутствующего: на него перестают смотреть, и реальный сбой тонет.
  const tenants = await prisma.tenant.findMany({ where: { active: true, deletedAt: null }, select: { id: true, name: true } }).catch(() => []);
  for (const t of tenants) {
    try {
      const [unmatched, stuck] = await Promise.all([
        prisma.unmatchedAmoEvent.count({ where: { tenantId: t.id, resolvedAt: null } }),
        prisma.conversation.count({ where: { tenantId: t.id, ctwaClid: { not: null }, sourceAdId: null } }),
      ]);
      log.info({ tenantId: t.id, unmatched, stuck }, 'attribution health');
      const problems: string[] = [];
      if (unmatched > THRESH_UNMATCHED) problems.push(`• ${unmatched} несматченных Amo-событий (линковка диалог↔сделка): телефоны не совпадают или сделки создаются раньше диалога`);
      if (stuck > THRESH_STUCK) problems.push(`• ${stuck} диалогов с CTWA-меткой, но без привязки к объявлению: backfill не восстановил ad_id (проверь FB-токен тенанта)`);
      if (problems.length && isTelegramConfigured()) {
        await alertTenantOrOps(t.id,
          `⚠ <b>Атрибуция: пробелы у «${t.name || t.id}»</b>\n\n${problems.join('\n')}\n\nАдминка → проверь статусы токенов и очередь несматченных.`,
          { parse_mode: 'HTML' });
      }
    } catch (e: any) {
      log.warn({ tenantId: t.id, err: e.message }, 'attribution health check failed');
    }
  }
}

export function startAttributionHealthCron(): void {
  if (timer) return;
  log.info({ intervalH: CHECK_INTERVAL_MS / 3600000, threshUnmatched: THRESH_UNMATCHED, threshStuck: THRESH_STUCK }, 'attribution health cron started');
  setTimeout(() => { runOnce().catch((e) => log.warn({ err: e.message }, 'first run failed')); }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => { runOnce().catch((e) => log.warn({ err: e.message }, 'tick failed')); }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopAttributionHealthCron(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('attribution health cron stopped');
}
