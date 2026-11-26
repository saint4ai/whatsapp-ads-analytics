// Day-granular наполнение кеша дашборда (таблица DailyMetric через services/metric-cache.ts).
// Свежее окно (последние RECENT_DAYS) — каждые 30 мин (атрибуция ещё меняется).
// Полное окно (FULL_DAYS) — раз в сутки (старые дни могут дозреть до квала/продажи).
// Один процесс/контейнер → двойного крона нет. Отключается CACHE_REFRESH_CRON_ENABLED=false.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { almatyDayString } from '../lib/date-window.ts';
import { warmTenant } from '../services/metric-cache.ts';
import { warmBitrixContext } from '../services/bitrix-funnel.ts';
import { beat } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';

const log = logger.child({ component: 'cache-refresh' });

const INTERVAL_MS = 30 * 60 * 1000; // каждые 30 мин
const FIRST_DELAY_MS = 90 * 1000; // первый прогон через 90с (после инициализации)
const RECENT_DAYS = 3; // свежее окно — частый прогон
const FULL_DAYS = 90; // полное окно — раз в сутки
const DASHBOARD_DAYS = 30; // окно, которое дашборд открывает по умолчанию (Index.html) — его и греем
const ENABLED = (process.env.CACHE_REFRESH_CRON_ENABLED || 'true') !== 'false';

let timer: NodeJS.Timeout | null = null;
let lastFullDay: string | null = null;

// Календарный день ALMATY, а не UTC. Дашборд просит период по Almaty (Index.html almatyYmd), и при
// UTC-нумерации с 00:00 до 05:00 по Алматы «сегодня» крона — это ещё вчера: текущий день вообще не
// попадал в прогрев. На срезе «30 дней» кэш при этом считался непустым и отдавался как есть →
// расход за сегодня 0 при живых заявках из CRM, то есть завышенные CPL/CPA без единого признака.
function ymd(daysAgo: number): string {
  return almatyDayString(Math.floor(Date.now() / 1000) - daysAgo * 86400);
}

async function activeTenants(): Promise<{ id: string; slug: string; bitrix: boolean; hasFb: boolean; hasTiktok: boolean; hasAmo: boolean }[]> {
  // Гейт по ПРИЗНАКУ ДАННЫХ, а не по способу хранения токена. Раньше условие требовало личный
  // fbAccessTokenEnc / tiktokAppId / amoIntegrationId — и тенант radar (FB-кабинет заведён,
  // CRM = bitrix24, реклама тянется ПЛАТФОРМЕННЫМ System-User токеном) не попадал в прогрев вообще:
  // его дашборд показывал только то, что успел записать интерактивный «Обновить».
  const rows = await prisma.tenant.findMany({
    where: { active: true, deletedAt: null },
    select: {
      id: true, slug: true, fbAdAccounts: true,
      fbAccessTokenEnc: true, tiktokAppId: true, amoIntegrationId: true, bitrixWebhookUrlEnc: true,
    },
  });
  return rows
    .filter((t) =>
      t.fbAccessTokenEnc || t.tiktokAppId || t.amoIntegrationId ||
      t.bitrixWebhookUrlEnc ||                                            // CRM-плечо Bitrix
      (Array.isArray(t.fbAdAccounts) && t.fbAdAccounts.length > 0))       // FB на платформенном токене
    .map(({ id, slug, bitrixWebhookUrlEnc, fbAccessTokenEnc, tiktokAppId, amoIntegrationId, fbAdAccounts }) => ({
      id, slug, bitrix: !!bitrixWebhookUrlEnc,
      // Признаки «источник у тенанта есть» — для статуса интеграции (integration_status):
      // пишем ok/error только по тем источникам, которые у тенанта реально подключены.
      hasFb: !!fbAccessTokenEnc || (Array.isArray(fbAdAccounts) && fbAdAccounts.length > 0),
      hasTiktok: !!tiktokAppId,
      hasAmo: !!amoIntegrationId,
    }));
}

/** Какие источники греть у тенанта: только подключённые. Раньше tiktok/amo/ttfunnel грелись у всех и падали
 *  с «TikTok не подключён» / «amoSubdomain не задан» — каждый цикл писал всех тенантов в failed (level 50),
 *  настоящая поломка тонула в этом шуме. */
export function warmSources(t: { hasTiktok: boolean; hasAmo: boolean }): { ins: string[]; qual: string[] } {
  return { ins: ['fb', ...(t.hasTiktok ? ['tiktok'] : []), 'classes'], qual: t.hasAmo ? ['amo', 'ttfunnel'] : [] };
}

let cycleRunning = false; // guard от наложения: цикл >30мин не должен стартовать поверх идущего
export async function runCycle(): Promise<void> {
  if (cycleRunning) { log.warn('cache-refresh: предыдущий цикл ещё идёт — пропускаю тик (защита от конкурентных delete→insert)'); return; }
  cycleRunning = true;
  try {
  const today = ymd(0);
  const full = lastFullDay !== today;                    // раз в новый день — полное окно для insights
  const insFrom = full ? ymd(FULL_DAYS) : ymd(RECENT_DAYS);
  const qualFrom = ymd(FULL_DAYS);                        // квалы мутируют → полное окно КАЖДЫЙ цикл
  const tenants = await activeTenants();
  const failed: string[] = [];
  for (const t of tenants) {
    try {
      // FB/TikTok insights + классы: прошлые дни неизменны → инкрементально (полное окно раз в сутки).
      const src = warmSources(t);
      const ins = await warmTenant(t.id, insFrom, today, src.ins);
      // Квалы (amo/ttfunnel): статусы сделок дозревают → пересчитываем полным окном из ТЕКУЩИХ статусов
      // каждый цикл (день привязан к created_at, поэтому дозревшая старая сделка переучитывается целиком).
      const qual = src.qual.length ? await warmTenant(t.id, qualFrom, today, src.qual) : { failed: [] as string[] };
      // Упавший ИСТОЧНИК больше не проходит как успех: warmTenant ловит каждый источник отдельно
      // (чтобы падение TikTok не уносило FB), и раньше ошибка умирала в log.warn — цикл рапортовал
      // failed:0 при нулевых tiktok-тратах. Считаем тенанта сбойным, если упал хоть один источник.
      const bad = [...ins.failed, ...qual.failed];
      if (bad.length) {
        failed.push(`${t.slug}(${bad.join(',')})`);
        log.warn({ tenantId: t.id, slug: t.slug, sources: bad }, 'часть источников не прогрелась');
      }
      // Статус интеграций (ТЗ §3) — по факту прогрева каждого источника (id из catalog.ts):
      // fb→meta_ads, tiktok→tiktok_ads, amo→amocrm. Текст ошибки без деталей: сообщение
      // умирает в metric-cache, наружу идёт только список упавших источников.
      const sourceReport = (integrationId: string, hasSource: boolean, source: string): void => {
        if (!hasSource) return;
        void reportIntegration(t.id, integrationId, bad.includes(source)
          ? { ok: false, error: 'прогрев источника не удался' }
          : { ok: true });
      };
      sourceReport('meta_ads', t.hasFb, 'fb');
      sourceReport('tiktok_ads', t.hasTiktok, 'tiktok');
      sourceReport('amocrm', t.hasAmo, 'amo');
      // CRM-плечо Bitrix дашборд тянет ЖИВЬЁМ при каждом открытии (сделки + история этапов + карта
      // объявлений). У Финконсалта это 20-45с — экран выглядит зависшим, пользователь не дожидается.
      // Греем контекст под дефолтное окно дашборда; TTL кэша (35 мин) перекрывает интервал крона.
      // Сбой прогрева НЕ считаем сбоем тенанта: это только скорость, данные всё равно посчитаются живьём.
      if (t.bitrix) {
        try {
          const n = await warmBitrixContext(t.id, ymd(DASHBOARD_DAYS), today);
          log.info({ tenantId: t.id, slug: t.slug, deals: n, from: ymd(DASHBOARD_DAYS), to: today }, 'bitrix-контекст прогрет');
          // Живой запрос к Bitrix прошёл — статус интеграции ok. Раньше ok писал только резолвер контактов,
          // и то лишь при свежих рекламных переписках: без них админка показывала «Нет свежих данных»
          // при рабочем Bitrix (24.10, «Мир детства»: последний ok 8 ч назад, прогрев каждые 30 мин).
          void reportIntegration(t.id, 'bitrix24', { ok: true });
        } catch (e) {
          log.warn({ tenantId: t.id, slug: t.slug, err: (e as Error).message }, 'bitrix-контекст не прогрелся (дашборд посчитает живьём, но медленно)');
        }
      }
    } catch (e) {
      failed.push(t.slug);
      log.warn({ tenantId: t.id, slug: t.slug, err: (e as Error).message }, 'warm failed for tenant');
    }
  }
  if (full) lastFullDay = today;
  // Явно сигналим частичный сбой прогрева — иначе дашборд тенанта молча показывает stale-кеш.
  if (failed.length) log.error({ failed, of: tenants.length }, 'cache-refresh: часть тенантов не прогрелась');
  beat('cache-refresh');
  log.info({ tenants: tenants.length, failed: failed.length, insFrom, qualFrom, to: today, full }, 'cache-refresh cycle done');
  } finally { cycleRunning = false; }
}

export function startCacheRefresh(): void {
  if (!ENABLED) { log.info('cache-refresh disabled by env'); return; }
  if (timer) return;
  setTimeout(() => runCycle().catch((e) => log.warn({ err: (e as Error).message }, 'first cycle failed')), FIRST_DELAY_MS);
  timer = setInterval(() => runCycle().catch((e) => log.warn({ err: (e as Error).message }, 'cycle failed')), INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  log.info({ intervalMin: INTERVAL_MS / 60000 }, 'cache-refresh cron started');
}

export function stopCacheRefresh(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('cache-refresh cron stopped');
}
