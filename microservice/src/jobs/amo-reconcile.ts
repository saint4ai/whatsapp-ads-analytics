// Service-side cron: каждый час тянет из Amo /v4/leads с обновлёнными статусами в окне
// и пушит through наш собственный /api/external/amo/lead-events. Это ловит:
//   • квал-переходы которые произошли между daily-прогонами Apps Script
//   • случаи когда Apps Script упал по таймауту до push-step
//   • backfill после silent-disconnect Evolution
//
// Anti-recursion: не дёргает сам себя, anti-flap через event_log lastReconcileAt.
//
// Конфигурация пайплайнов:
//   1) Из БД (AmoPipelineConfig — то что админ настроил через UI «Amo: квал-этапы»)
//   2) Если в БД пусто — defaults (Казахский 7086054, KIDS 8672530, Лидмагниты 10101070)
//      Это синхронно с Apps Script CONFIG.PIPELINES чтобы reconcile работал
//      даже если админ ещё не открывал UI.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { config } from '../lib/config.ts';
import { fetchAmoLeadsByUpdatedAt, fetchPhonesByContactIds, mainContactId, findAmoLeadsByPhone } from '../services/amocrm-leads-fetcher.ts';
import { beat } from '../lib/heartbeat.ts';

const log = logger.child({ component: 'amo-reconcile' });

const RECONCILE_CRON_INTERVAL_MS = 60 * 60 * 1000;     // 1 час
// 120 мин окна при 60-мин cron-интервале даёт 60 мин overlap. Это нужно чтобы не потерять
// события если предыдущий cron упал по timeout посередине: следующий прогон захватит то же
// окно ещё раз. Anti-flap дедуп через amo_lead_id/phone в applyLeadEvent — повторов нет.
const RECONCILE_LOOKBACK_MIN = 120;
const RECONCILE_MIN_INTERVAL_MS = 60 * 1000;            // anti-flap: не чаще раза в минуту
const ENABLED = (process.env.RECONCILE_CRON_ENABLED || 'true') !== 'false';

let timer: NodeJS.Timeout | null = null;

// Defaults (зеркало Apps Script CONFIG.PIPELINES). Используются когда в БД нет конфига.
const DEFAULT_PIPELINES: Record<number, { name: string; qualifiedStatusIds: number[]; wonStatusId: number; lossStatusId: number }> = {
  7086054: {
    name: 'Казахский',
    qualifiedStatusIds: [60868846, 82830342, 66141998, 60121482, 60121486, 60868842, 142],
    wonStatusId: 142, lossStatusId: 143,
  },
  8672530: {
    name: 'KIDS',
    qualifiedStatusIds: [79978774, 84249414, 70288306, 85015242, 80812514, 80812518, 142],
    wonStatusId: 142, lossStatusId: 143,
  },
};

export interface ReconcileOptions {
  lookbackMinutes?: number;
  trigger?: 'cron' | 'manual' | 'apps_script';
}

export interface ReconcileResult {
  ok: boolean;
  scanned: number;
  pushed: number;
  matched: number;
  noMatch: number;
  errors: number;
  byPipeline: Record<string, { scanned: number; pushed: number }>;
  elapsedMs: number;
  skipped?: string;
}

/**
 * Полный reconcile-проход. Можно вызывать из cron, из admin endpoint, из Apps Script.
 * Anti-flap: если был запуск < RECONCILE_MIN_INTERVAL_MS назад, возвращает skipped (только для cron/apps_script).
 */
export async function runReconcile(opts: ReconcileOptions = {}): Promise<ReconcileResult> {
  const t0 = Date.now();
  const lookbackMin = opts.lookbackMinutes ?? RECONCILE_LOOKBACK_MIN;
  const trigger = opts.trigger ?? 'manual';

  if (!config.AMOCRM_ACCESS_TOKEN) {
    log.warn('AMOCRM_ACCESS_TOKEN не задан — reconcile пропущен');
    return { ok: false, scanned: 0, pushed: 0, matched: 0, noMatch: 0, errors: 0, byPipeline: {}, elapsedMs: 0, skipped: 'no_token' };
  }

  // Anti-flap (только для не-manual вызовов): проверяем event_log
  if (trigger !== 'manual') {
    const lastRun = await prisma.eventLog.findFirst({
      where: { event: 'amo_reconcile_run' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (lastRun && Date.now() - lastRun.createdAt.getTime() < RECONCILE_MIN_INTERVAL_MS) {
      log.debug({ trigger, lastRunAt: lastRun.createdAt }, 'reconcile skipped (anti-flap)');
      return { ok: true, scanned: 0, pushed: 0, matched: 0, noMatch: 0, errors: 0, byPipeline: {}, elapsedMs: 0, skipped: 'anti_flap' };
    }
  }

  // Собрать конфиги пайплайнов: defaults + override из БД.
  // Скоуп на легаси-тенанта ОБЯЗАТЕЛЕН: findMany() без where тянул конфиги ВСЕХ тенантов и клал их
  // в одну Map по pipelineId. Сюда прилетали строковые стадии Bitrix ('C3:UC_28OJZJ') в код, который
  // работает с числами: `new Set<number>([...cfg.qualifiedStatusIds])` ниже и `l.status_id === cfg.wonStatusId`.
  // Пока спасало только то, что воронки Радара (3, 5) не совпадают с DEFAULT_PIPELINES (7086054,
  // 8672530) — то есть чистая случайность: появись у легаси-amo воронка с id 3, её конфиг молча
  // подменился бы конфигом чужого клиента.
  const dbConfigs = await prisma.amoPipelineConfig.findMany({ where: { tenantId: config.DEFAULT_TENANT_ID } });
  const pipelines = new Map<number, { name: string; qualifiedStatusIds: number[]; wonStatusId: number; lossStatusId: number }>();
  for (const [pid, cfg] of Object.entries(DEFAULT_PIPELINES)) pipelines.set(Number(pid), cfg);
  for (const c of dbConfigs) {
    pipelines.set(c.pipelineId, {
      name: c.pipelineName,
      qualifiedStatusIds: (c.qualifiedStatusIds as number[]) || [],
      wonStatusId: c.wonStatusId ?? 142,
      lossStatusId: c.lossStatusId ?? 143,
    });
  }

  let totalScanned = 0;
  let totalPushed = 0;
  let totalMatched = 0;
  let totalNoMatch = 0;
  let totalErrors = 0;
  const byPipeline: Record<string, { scanned: number; pushed: number }> = {};

  // REVERSE-RECONCILE: вместо сканирования всех Amo-обновлений за час (8000+ events,
  // из которых 99.96% не наши), берём phones из НАШИХ WA-conv'ов (50-100 phones) и
  // спрашиваем Amo по каждому. Это:
  //   • в 100x меньше нагрузки на Amo API
  //   • дашборд видит обновления статусов как только они происходят, не зависит от lookback
  //   • защита от пропусков если cron упал на час — следующий run всё равно проверит все наши conv'ы
  //
  // Окно по conv: за последние 90 дней firstMessageAt OR lastMessageAt (активные/недавние чаты).
  // Старше — не дёргаем (давно закрытая воронка, статус уже стабилизировался).
  // 180 дней — покрывает 3-месячный аналитический период с запасом, чтобы старые quals
  // (с timestamp в окне расчёта) тоже могли догнать актуальный статус из Amo.
  const since = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000);
  const targetConvs = await prisma.conversation.findMany({
    where: {
      tenantId: config.DEFAULT_TENANT_ID, // легаси-крон работает с ГЛОБАЛЬНЫМ amo Orbita —
      // сканим телефоны ТОЛЬКО легаси-тенанта. Без этого фильтра слали телефоны всех
      // клиентов в чужой (Orbita) amo-аккаунт. Мультитенантные клиенты — через tenant-amo-reconcile.
      contactPhone: { not: null },
      OR: [
        { firstMessageAt: { gte: since } },
        { lastMessageAt: { gte: since } },
      ],
    },
    select: { contactPhone: true },
  });
  const uniquePhones = [...new Set(targetConvs.map(c => c.contactPhone).filter((p): p is string => !!p))];
  log.info({ phones: uniquePhones.length, sinceDays: 180 }, 'reverse-reconcile: scanning phones from our WA conv\'s');

  // Соберём все relevant статусы по всем pipelines
  const relevantStatusByPipeline = new Map<number, Set<number>>();
  for (const [pid, cfg] of pipelines) {
    relevantStatusByPipeline.set(pid, new Set<number>([...cfg.qualifiedStatusIds, cfg.wonStatusId, cfg.lossStatusId]));
  }

  const events: any[] = [];
  // Лимит конкурентности — Amo держит ~100 req/s, каждый phone это 2-5 запросов.
  // Идём sequential для безопасности, sleep уже встроен в findAmoLeadsByPhone.
  for (const phone of uniquePhones) {
    const leads = await findAmoLeadsByPhone(phone);
    totalScanned += leads.length;

    for (const l of leads) {
      const pid = l.pipeline_id;
      const cfg = pipelines.get(pid);
      if (!cfg) continue; // пайплайн не настроен — игнор
      const relevant = relevantStatusByPipeline.get(pid) || new Set();
      if (!relevant.has(l.status_id)) continue;

      const isWon = l.status_id === cfg.wonStatusId;
      const isLost = l.status_id === cfg.lossStatusId;
      const isQualified = cfg.qualifiedStatusIds.includes(l.status_id);
      if (!isWon && !isLost && !isQualified) continue;

      const ts = l.closed_at || l.updated_at || l.created_at;
      events.push({
        amo_lead_id: String(l.id),
        amo_pipeline_id: l.pipeline_id,
        amo_status_id: l.status_id,
        is_qualified: isQualified,
        qualified_status_id: isQualified ? l.status_id : undefined,
        is_won: isWon,
        is_lost: isLost,
        amount: Number(l.price) || 0,
        currency: 'KZT',
        phone,
        occurred_at: ts ? new Date(ts * 1000).toISOString() : new Date().toISOString(),
      });
      const key = String(pid);
      if (!byPipeline[key]) byPipeline[key] = { scanned: 0, pushed: 0 };
      byPipeline[key].scanned += 1;
      byPipeline[key].pushed += 1;
    }
  }

  totalPushed = events.length;

  // Push в наш же /api/external/amo/lead-events батчами по 500
  // Self-HTTP — переиспользуем validate+apply логику без рефакторинга
  if (events.length > 0) {
    const apiUrl = `http://127.0.0.1:${config.PORT}/api/external/amo/lead-events`;
    for (let i = 0; i < events.length; i += 500) {
      const chunk = events.slice(i, i + 500);
      try {
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': config.APPS_SCRIPT_API_KEY },
          body: JSON.stringify({ events: chunk }),
          signal: AbortSignal.timeout(120000),
        });
        if (!res.ok) {
          totalErrors += chunk.length;
          log.warn({ status: res.status, batch: i / 500 }, 'reconcile push non-200');
          continue;
        }
        const r = await res.json() as any;
        totalMatched += r.matched || 0;
        totalNoMatch += r.no_match || 0;
        totalErrors += r.errors || 0;
      } catch (e: any) {
        totalErrors += chunk.length;
        log.warn({ err: e.message, batch: i / 500 }, 'reconcile push failed');
      }
    }
  }

  const elapsedMs = Date.now() - t0;

  // Лог в event_log для анти-flap и аудита
  await prisma.eventLog.create({
    data: {
      level: 'info',
      event: 'amo_reconcile_run',
      payload: {
        trigger, lookbackMin,
        scanned: totalScanned, pushed: totalPushed,
        matched: totalMatched, noMatch: totalNoMatch, errors: totalErrors,
        byPipeline, elapsedMs,
      } as any,
    },
  }).catch(() => {});

  log.info({
    trigger, lookbackMin,
    scanned: totalScanned, pushed: totalPushed,
    matched: totalMatched, noMatch: totalNoMatch, errors: totalErrors,
    elapsedMs,
  }, 'reconcile done');
  beat('amo-reconcile');

  return {
    ok: true,
    scanned: totalScanned,
    pushed: totalPushed,
    matched: totalMatched,
    noMatch: totalNoMatch,
    errors: totalErrors,
    byPipeline,
    elapsedMs,
  };
}

/**
 * Запускает периодический reconcile-cron. Первый прогон через 5 минут после старта,
 * далее каждый час. Не блокирует SIGTERM (timer.unref()).
 */
let cronRunning = false; // overlap-guard только для cron-триггера (ручной self-call не задет)
export function startReconcileCron(): void {
  if (!ENABLED) {
    log.info('amo-reconcile cron disabled by env');
    return;
  }
  if (timer) return;
  log.info({ intervalMin: RECONCILE_CRON_INTERVAL_MS / 60000, lookbackMin: RECONCILE_LOOKBACK_MIN }, 'amo-reconcile cron started');
  // Долгий прогон может превысить часовой интервал: event_log anti-flap ловит только ЗАВЕРШЁННЫЕ
  // прогоны, не идущий → без in-memory гарда tick стартовал бы поверх (удвоенная нагрузка на Amo).
  const runCron = (label: string) => {
    if (cronRunning) { log.warn(`amo-reconcile: предыдущий цикл ещё идёт — пропускаю ${label}`); return; }
    cronRunning = true;
    runReconcile({ trigger: 'cron' }).catch(e => log.warn({ err: e.message }, `reconcile ${label} failed`)).finally(() => { cronRunning = false; });
  };
  setTimeout(() => runCron('first-run'), 5 * 60_000);
  timer = setInterval(() => runCron('tick'), RECONCILE_CRON_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopReconcileCron(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('amo-reconcile cron stopped');
}
