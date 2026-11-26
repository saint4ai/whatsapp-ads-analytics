// Ежечасный алерт о депозите рекламного кабинета Meta в WhatsApp-чат с клиентом.
// Повод (01.11, Luma): депозит кончился ночью, реклама стояла до утра — клиенту забыли напомнить.
//
// Включается на тенанта полем tenants.balance_alert (миграция 039), по умолчанию выключено:
//   { "enabled": true, "adAccount": "act_…", "instance": "<инстанс Evolution клиента>",
//     "groupJid": "…@g.us", "thresholdUsd": 200, "state": { … служебное … } }
// Шлём ОТ номера клиента в общий чат «клиент + Радар» (решение владельца 01.11: клиент должен
// видеть сообщение). groupJid задаётся явно: у номера клиента есть и внутренние группы салона —
// алерт не имеет права уйти туда.
// Расчёт остатка и решение «слать ли» — services/ad-balance.ts (чистые функции, с тестами).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { evolution } from '../services/evolution-client.ts';
import { readAdBalance } from '../services/ad-balance-fb.ts';
import { BalanceAlertConfig, decideAlert, formatLow, formatStop, inSendWindow, type BalanceAlertState } from '../services/ad-balance.ts';

const log = logger.child({ component: 'ad-balance-alert' });

const INTERVAL_MS = 60 * 60 * 1000;
const FIRST_DELAY_MS = 3 * 60 * 1000;

let timer: NodeJS.Timeout | null = null;

export async function runAdBalanceCheck(now = new Date()): Promise<void> {
  const tenants = await prisma.tenant.findMany({
    where: { active: true, deletedAt: null },
    select: { id: true, name: true, slug: true, balanceAlert: true },
  });
  let failed = 0;
  for (const t of tenants) {
    if (!t.balanceAlert) continue;
    const parsed = BalanceAlertConfig.safeParse(t.balanceAlert);
    if (!parsed.success) { log.warn({ tenantId: t.id, issues: parsed.error.issues }, 'balance_alert: кривой конфиг — пропускаю'); continue; }
    const cfg = parsed.data;
    if (!cfg.enabled) continue;
    try {
      const a = await readAdBalance(t.id, cfg.adAccount);
      const r = a.remaining;
      const thresholdCents = Math.round(cfg.thresholdUsd * 100);
      const d = decideAlert({ status: a.status, remainingCents: r.remainingCents, thresholdCents, state: cfg.state as BalanceAlertState, now });
      log.info({ tenantId: t.id, acct: cfg.adAccount, status: a.status, remainingCents: r.remainingCents, anchorAt: r.anchorAt,
        perDayCents: a.perDayCents, alert: d.kind }, 'ad balance check');

      const name = t.name || t.slug;
      if (d.kind && !inSendWindow(now)) {
        // Тихие часы: не шлём и состояние НЕ двигаем — алерт уйдёт первым утренним прогоном.
        log.info({ tenantId: t.id, kind: d.kind }, 'ad balance alert deferred: quiet hours');
        continue;
      }
      if (d.kind) {
        const text = d.kind === 'stop' ? formatStop(name) : formatLow(name, r.remainingCents ?? 0, a.perDayCents, a.currency);
        await evolution.sendText(cfg.instance, cfg.groupJid, text);   // упала отправка → состояние НЕ двигаем, повтор через час
        log.warn({ tenantId: t.id, kind: d.kind, remainingCents: r.remainingCents }, 'ad balance alert sent');
      }
      if (JSON.stringify(d.state) !== JSON.stringify(cfg.state)) {
        await prisma.tenant.update({ where: { id: t.id }, data: { balanceAlert: { ...(t.balanceAlert as object), state: d.state } } });
      }
    } catch (e) {
      // Ошибка одного тенанта не обрывает проверку остальных; наружу — после цикла (beatFail).
      failed++;
      log.warn({ tenantId: t.id, err: (e as Error).message }, 'ad balance check failed');
    }
  }
  if (failed) throw new Error(`ad balance check failed for ${failed} tenant(s)`);
}

export function startAdBalanceAlertCron(): void {
  if (timer) return;
  log.info({ intervalMin: INTERVAL_MS / 60000 }, 'ad-balance-alert cron started');
  const tick = () => runAdBalanceCheck()
    .then(() => beat('ad-balance-alert', INTERVAL_MS))
    .catch(() => beatFail('ad-balance-alert', INTERVAL_MS));
  setTimeout(tick, FIRST_DELAY_MS);
  timer = setInterval(tick, INTERVAL_MS);
}

export function stopAdBalanceAlertCron(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
