// Планировщик клиентских отчётов. Minute-tick по стенным часам Almaty (UTC+5, без DST):
//   08:00 ежедневно        → дневной отчёт за прошлые сутки;
//   08:00 в понедельник    → недельный за прошлую неделю;
//   08:00 1-го числа       → месячный за прошлый месяц.
// Для каждого тенанта с активными подписчиками: buildReport → deliverReport.
// Guard от двойного запуска — in-memory Set по ключу `${kind}:${датаAlmaty}` (шаблон cohort-scheduler).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { buildReport } from '../services/report-render.ts';
import { deliverReport, isReportBotConfigured } from '../services/report-bot.ts';
import type { ReportKind } from '../services/report-data.ts';

const log = logger.child({ component: 'report-scheduler' });

const TICK_MS = 60 * 1000;
const RUN_HOUR = Number(process.env.REPORT_HOUR ?? 8);
const ALMATY_OFFSET_MS = 5 * 3600 * 1000;

let timer: NodeJS.Timeout | null = null;
const done = new Set<string>(); // `${kind}:${YYYY-M-D}` — уже отправлено в этот день

function almatyParts() {
  const a = new Date(Date.now() + ALMATY_OFFSET_MS);
  return {
    y: a.getUTCFullYear(), mo: a.getUTCMonth() + 1, d: a.getUTCDate(),
    dow: a.getUTCDay(), // 0=вс, 1=пн
    h: a.getUTCHours(), mi: a.getUTCMinutes(),
  };
}

async function runKind(kind: ReportKind): Promise<void> {
  const tenants = await prisma.tenant.findMany({
    where: { active: true, deletedAt: null, reportSubscribers: { some: { active: true } } },
    select: { id: true, name: true },
  });
  if (tenants.length === 0) return;
  log.info({ kind, tenants: tenants.length }, 'sending scheduled reports');
  for (const t of tenants) {
    try {
      const html = await buildReport(t.id, t.name, kind);
      const r = await deliverReport(t.id, html);
      log.info({ tenantId: t.id, kind, ...r }, 'report delivered');
    } catch (e) {
      log.warn({ tenantId: t.id, kind, err: (e as Error).message }, 'report build/deliver failed');
    }
  }
}

async function once(key: string, fn: () => Promise<void>): Promise<void> {
  if (done.has(key)) return;
  done.add(key);
  try {
    await fn();
  } catch (e) {
    done.delete(key); // не удалось — снимаем guard, повторим на следующем тике
    log.warn({ key, err: (e as Error).message }, 'scheduled run failed, will retry');
  }
}

async function tick(): Promise<void> {
  if (!isReportBotConfigured()) return;
  const p = almatyParts();
  if (p.h !== RUN_HOUR || p.mi !== 0) return;
  const dateKey = `${p.y}-${p.mo}-${p.d}`;
  await once(`daily:${dateKey}`, () => runKind('daily'));
  if (p.dow === 1) await once(`weekly:${dateKey}`, () => runKind('weekly'));
  if (p.d === 1) await once(`monthly:${dateKey}`, () => runKind('monthly'));
}

export function startReportScheduler(): void {
  if (timer) return;
  log.info({ runHour: RUN_HOUR, tz: 'Asia/Almaty' }, 'report scheduler started');
  timer = setInterval(() => { tick().catch((e) => log.warn({ err: (e as Error).message }, 'report tick failed')); }, TICK_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopReportScheduler(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
