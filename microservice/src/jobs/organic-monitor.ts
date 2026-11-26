// Daily Telegram-сводка по organic-чатам (Conversation без sourceAdId).
//
// Зачем: WhatsApp может НЕ передать externalAdReply при первом сообщении (баг WA на iOS,
// перезапуск приложения, или клиент написал по сохранённому номеру). В этом случае мы
// теряем CTWA-атрибуцию — чат лежит в БД без ad_id.
//
// Раз в сутки (08:30 Алматы) шлём в Telegram:
//   • кол-во organic-чатов за прошедшие сутки
//   • список phone+pushName — менеджер может проверить помнит ли клиент откуда написал
//
// Если organic-чатов слишком много (>30% от всех новых) — это сигнал что webhook парсер
// или Evolution-инстанс что-то теряет, надо разобраться.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { isTelegramConfigured } from '../services/telegram.ts';
import { alertTenantOrOps } from '../services/tenant-telegram.ts';

const log = logger.child({ component: 'organic-monitor' });

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 5 * 60 * 1000;
const ALERT_THRESHOLD_PCT = 30; // если >30% organic — отдельный алерт «парсер что-то теряет»

let timer: NodeJS.Timeout | null = null;

async function checkOrganic(): Promise<void> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  // ПЕР-ТЕНАНТ: без tenantId-скоупа дайджест смешивал переписки ВСЕХ тенантов (organic% по смеси
  // бессмысленный) и выгружал PII клиентов (телефон+имя) всех тенантов в общий ops-чат. Считаем и
  // шлём отдельно на каждого — процент корректен, чужие контакты не утекают.
  const tenants = await prisma.tenant.findMany({ where: { active: true, deletedAt: null }, select: { id: true, name: true } }).catch(() => []);
  for (const t of tenants) {
    try {
      const all = await prisma.conversation.findMany({
        where: { tenantId: t.id, firstMessageAt: { gte: since } },
        select: {
          contactPhone: true,
          contactPushName: true,
          sourceAdId: true,
          firstMessageAt: true,
        },
        orderBy: { firstMessageAt: 'asc' },
      });

      const total = all.length;
      const organic = all.filter(c => !c.sourceAdId);
      const organicCount = organic.length;
      if (organicCount === 0) {
        log.info({ tenantId: t.id, total }, 'no organic conv in last 24h — nothing to report');
        continue;
      }
      const pct = total > 0 ? Math.round((organicCount / total) * 100) : 0;

      const lines = organic.slice(0, 30).map(c => {
        const phone = c.contactPhone || '?';
        const name = (c.contactPushName || '').replace(/[<>]/g, '').slice(0, 30);
        const at = c.firstMessageAt
          ? new Date(c.firstMessageAt.getTime() + 6 * 3600 * 1000).toISOString().slice(11, 16)
          : '?';
        return `  • <code>${phone}</code> ${name} (${at})`;
      }).join('\n');
      const more = organicCount > 30 ? `\n…и ещё ${organicCount - 30}` : '';

      const warningPrefix = pct >= ALERT_THRESHOLD_PCT
        ? `⚠ <b>${pct}% новых чатов БЕЗ CTWA-атрибуции</b> — возможно парсер webhook что-то теряет\n\n`
        : '';

      const msg =
        `${warningPrefix}<b>Organic-чаты за сутки у «${t.name || t.id}»: ${organicCount} из ${total}</b>\n\n` +
        `Это лиды которые написали в WA <b>без клика по рекламе</b>. ` +
        `Они не учитываются в дашборде окупаемости — но если их подозрительно много, ` +
        `проверьте: возможно креатив с CTWA-кнопкой работает криво, либо WhatsApp потерял referral.\n\n` +
        `Свежие 30:\n${lines}${more}`;

      if (isTelegramConfigured()) {
        await alertTenantOrOps(t.id, msg, { parse_mode: 'HTML' });
        log.info({ tenantId: t.id, total, organic: organicCount, pct }, 'organic digest sent');
      } else {
        log.info({ tenantId: t.id, total, organic: organicCount, pct }, 'organic digest (telegram off)');
      }
    } catch (e: any) {
      log.warn({ tenantId: t.id, err: e.message }, 'organic-monitor check failed');
    }
  }
}

export function startOrganicMonitor(): void {
  if (timer) return;
  log.info({ intervalH: CHECK_INTERVAL_MS / 3600000 }, 'organic monitor started');
  setTimeout(() => { checkOrganic().catch(() => {}); }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => { checkOrganic().catch(() => {}); }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopOrganicMonitor(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('organic monitor stopped');
}
