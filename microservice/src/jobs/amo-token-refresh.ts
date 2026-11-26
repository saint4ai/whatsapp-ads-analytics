// Раз в 30 минут проходит по всем active tenants с подключённым Amo OAuth
// и рефрешит access_token если он истекает в ближайшие 2 часа.
// AmoCRM access_token живёт 24 часа, refresh_token — 90 дней.
//
// Если рефреш падает (например refresh_token инвалиден) — алертим в общий
// TG-чат tenant'а и оставляем для ручного re-authorize через админку.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import { refreshTokens, isTokenExpiringSoon } from '../services/amo-oauth.ts';
import { sendTenantAlert } from '../services/tenant-telegram.ts';

const log = logger.child({ component: 'amo-token-refresh' });

const CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 90 * 1000; // через 90 сек после старта (после listen)

let timer: NodeJS.Timeout | null = null;

async function refreshExpiringTokens(): Promise<void> {
  const tenants = await prisma.tenant.findMany({
    where: {
      active: true,
      deletedAt: null,
      amoRefreshTokenEnc: { not: null },
      amoIntegrationId: { not: null },
      amoSubdomain: { not: null },
    },
  });

  let refreshed = 0;
  let failed = 0;
  for (const t of tenants) {
    if (!isTokenExpiringSoon(t)) continue;
    try {
      await refreshTokens(t.id);
      refreshed++;
      log.info({ tenantId: t.id, slug: t.slug }, 'amo token refreshed');
      // Статус интеграции (ТЗ §3): токен обновился живым запросом — amoCRM работает.
      void reportIntegration(t.id, 'amocrm', { ok: true });
    } catch (e) {
      failed++;
      const msg = (e as Error).message;
      log.warn({ tenantId: t.id, slug: t.slug, err: msg }, 'amo token refresh failed');
      void reportIntegration(t.id, 'amocrm', { ok: false, error: msg });
      // Алерт в чат клиента — нужно re-authorize в админке.
      sendTenantAlert(
        t.id,
        `🚨 <b>AmoCRM не обновился</b>\n` +
          `Tenant: <code>${t.slug}</code>\n` +
          `Ошибка: <pre>${msg.slice(0, 300)}</pre>\n\n` +
          `Откройте админку → ${t.slug} → Amo → «Подключить заново».`,
        { parse_mode: 'HTML' },
      ).catch(() => undefined);
    }
  }
  if (tenants.length > 0) {
    log.info(
      { total: tenants.length, refreshed, failed },
      'amo token refresh cycle done',
    );
  }
  // Пульс: если этот кран тихо умрёт, Amo access_token протухнет за ~24ч и дашборд встанет 401 —
  // staleness должен быть виден на /health.
  beat('amo-token-refresh');
}

export function startAmoTokenRefreshCron(): void {
  if (timer) return;
  setTimeout(() => {
    refreshExpiringTokens().catch((e) => log.warn({ err: e.message }, 'first refresh cycle failed'));
  }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => {
    refreshExpiringTokens().catch((e) => log.warn({ err: e.message }, 'refresh cycle failed'));
  }, CHECK_INTERVAL_MS);
  log.info(
    { intervalMin: CHECK_INTERVAL_MS / 60_000, firstInSec: FIRST_CHECK_DELAY_MS / 1000 },
    'amo-token-refresh cron started',
  );
}

export function stopAmoTokenRefreshCron(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
