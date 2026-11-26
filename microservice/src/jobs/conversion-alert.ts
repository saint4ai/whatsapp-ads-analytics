// Daily Telegram-алерт: если квал-лидов много, а продаж 0 за последние N дней —
// сигнал что воронка приводит лидов, но менеджеры/процесс не доводят до закрытия.
//
// Срабатывает только если quals >= 5 за окно 7 дней И sales = 0. Цель — не спам,
// а ловить деградацию конверсии quals→won. Один алерт в сутки максимум.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { isTelegramConfigured } from '../services/telegram.ts';
import { alertTenantOrOps } from '../services/tenant-telegram.ts';

const log = logger.child({ component: 'conversion-alert' });

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 10 * 60 * 1000;
const WINDOW_DAYS = 7;
const MIN_QUALS_TO_ALERT = 5;

let timer: NodeJS.Timeout | null = null;

async function checkConversion(): Promise<void> {
  const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
  // ПЕР-ТЕНАНТ (как attribution-health): без tenantId-скоупа count суммировал квалы/продажи ВСЕХ
  // тенантов в один показатель — у одного клиента 0 продаж маскировалось продажами другого (алерт
  // подавлялся), либо суммарные квалы давали ложный «0% конверсия». Считаем и алёртим на каждого.
  const tenants = await prisma.tenant.findMany({ where: { active: true, deletedAt: null }, select: { id: true, name: true } }).catch(() => []);
  for (const t of tenants) {
    try {
      const [quals, sales] = await Promise.all([
        prisma.conversation.count({ where: { tenantId: t.id, sourceAdId: { not: null }, qualifiedAt: { gte: since } } }),
        prisma.conversation.count({ where: { tenantId: t.id, sourceAdId: { not: null }, saleCompleted: true, saleRecordedAt: { gte: since } } }),
      ]);

      log.info({ tenantId: t.id, windowDays: WINDOW_DAYS, quals, sales }, 'conversion check');

      if (quals >= MIN_QUALS_TO_ALERT && sales === 0 && isTelegramConfigured()) {
        const msg =
          `⚠ <b>Конверсия квал → продажа = 0% у «${t.name || t.id}»</b>\n\n` +
          `За последние ${WINDOW_DAYS} дней по WA-рекламе:\n` +
          `  • квалов: <b>${quals}</b>\n` +
          `  • продаж: <b>0</b>\n\n` +
          `Лиды доходят до этапа квалификации, но менеджеры не закрывают на оплату. ` +
          `Стоит проверить:\n` +
          `1. Процесс работы с квал-лидами после ПУ — что именно мешает оплате?\n` +
          `2. Качество скриптов/предложения\n` +
          `3. Время ответа после квалификации (затягивание = потеря)\n` +
          `4. Может, в Amo сделки переводятся в LOST вместо «Успешно реализовано»?`;
        await alertTenantOrOps(t.id, msg, { parse_mode: 'HTML' });
        log.warn({ tenantId: t.id, quals, sales }, 'conversion alert sent');
      }
    } catch (e: any) {
      log.warn({ tenantId: t.id, err: e.message }, 'conversion check failed');
    }
  }
}

export function startConversionAlertCron(): void {
  if (timer) return;
  log.info({ windowDays: WINDOW_DAYS, minQuals: MIN_QUALS_TO_ALERT }, 'conversion alert cron started');
  setTimeout(() => { checkConversion().catch(() => {}); }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => { checkConversion().catch(() => {}); }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopConversionAlertCron(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('conversion alert cron stopped');
}
