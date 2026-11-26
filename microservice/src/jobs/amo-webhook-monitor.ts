// Сторож подписки amoCRM-вебхука.
//
// Зачем: amo сам ставит подписке disabled=true после серии неудачных доставок (например,
// рестарт контейнера на деплое → несколько 502). Подписка остаётся в списке, но события
// НЕ шлются — и это молча: квалы начинают доезжать только ежечасным syncCrmLeads
// (задержка до часа), а дашборд выглядит «рабочим». Ровно так и случилось на Orb Academy.
//
// Здесь: раз в 6 часов прогоняем ensureAmoWebhook по всем amo-тенантам — если подписка
// отключена/пропала/не полна, переподписываем и алёртим в Telegram.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { ensureAmoWebhook } from '../services/amo-webhook.ts';
import { isTelegramConfigured } from '../services/telegram.ts';
import { alertTenantOrOps } from '../services/tenant-telegram.ts';

const log = logger.child({ component: 'amo-webhook-monitor' });

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // раз в 6 часов
const FIRST_CHECK_DELAY_MS = 3 * 60 * 1000;   // первый прогон через 3 мин после старта

let timer: NodeJS.Timeout | null = null;

export async function runAmoWebhookCheck(): Promise<{ checked: number; fixed: number }> {
  const tenants = await prisma.tenant.findMany({
    where: { active: true, deletedAt: null, amoSubdomain: { not: null } },
    select: { id: true, name: true },
  });
  let fixed = 0;
  for (const t of tenants) {
    try {
      const r = await ensureAmoWebhook(t.id);
      if (!r.ok) { log.warn({ tenantId: t.id, action: r.action, err: r.error }, 'amo webhook: не удалось обеспечить подписку'); continue; }
      if (r.action === 'exists' || r.action === 'writes_disabled') continue; // всё ок / запись выключена переключателем: тихо
      fixed++;
      log.warn({ tenantId: t.id, action: r.action }, 'amo webhook: подписка восстановлена');
      if (isTelegramConfigured()) {
        await alertTenantOrOps(t.id,
          `🔧 <b>amoCRM webhook восстановлен</b>\n\nКлиент: <code>${t.name}</code>\nДействие: <code>${r.action}</code>\n\n`
          + `amo отключала подписку — квалы доезжали только ежечасным сканом. Сейчас снова realtime.`,
          { parse_mode: 'HTML' },
        ).catch(() => undefined);
      }
    } catch (e) {
      log.warn({ tenantId: t.id, err: (e as Error).message }, 'amo webhook check failed');
    }
  }
  return { checked: tenants.length, fixed };
}

export function startAmoWebhookMonitor(): void {
  if (timer) return;
  log.info({ intervalH: CHECK_INTERVAL_MS / 3600000 }, 'amo webhook monitor started');
  setTimeout(() => {
    runAmoWebhookCheck()
      .then((r) => { if (r.fixed > 0) log.warn(r, 'amo webhook first check: восстановлено'); })
      .catch((e) => log.warn({ err: (e as Error).message }, 'amo webhook first check failed'));
  }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => {
    runAmoWebhookCheck()
      .then((r) => { if (r.fixed > 0) log.warn(r, 'amo webhook check: восстановлено'); })
      .catch((e) => log.warn({ err: (e as Error).message }, 'amo webhook check failed'));
  }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopAmoWebhookMonitor(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
