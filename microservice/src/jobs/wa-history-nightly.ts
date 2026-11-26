// Ночной прогон: импорт истории WhatsApp + пересчёт Altegio (решение владельца 16.10.2026).
// Зачем: 1 193 исторических рекламных лида Luma пришли без номера (@lid). Когда такой человек пишет
// снова, живое сообщение несёт пару lid+номер — прогон склеивает его рекламную переписку с номером
// (wa-history-import, aliases), а пересчёт ставит квал/продажу по его записям в салоне. Замер: ~28
// таких людей за первые 30 часов после подключения. Живой приём сообщений не трогаем.
// Только Altegio-тенанты: связка с CRM у них по телефону; у Bitrix/amo история не импортировалась.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat } from '../lib/heartbeat.ts';
import { importWaHistory } from '../services/wa-history-import.ts';
import { recalcAltegioTenant } from '../connectors/altegio-apply.ts';

const log = logger.child({ component: 'wa-history-nightly' });
const HOUR_UTC = 22; // 03:00 Almaty — салон закрыт, Evolution и Altegio без нагрузки

let timer: NodeJS.Timeout | null = null;

async function runNightly(): Promise<void> {
  const tenants = await prisma.tenant.findMany({
    where: { active: true, deletedAt: null, crmType: 'altegio' },
    select: { id: true, slug: true },
  });
  for (const t of tenants) {
    const instances = await prisma.instance.findMany({ where: { tenantId: t.id, status: 'connected', kind: 'evolution' }, select: { instanceName: true } });
    for (const { instanceName } of instances) {
      try {
        const s = await importWaHistory({ tenantId: t.id, instanceName, apply: true });
        log.info({ slug: t.slug, instanceName, created: s.created, merged: s.merged, retargeted: s.retargeted }, 'nightly wa history');
      } catch (e) {
        log.warn({ slug: t.slug, instanceName, err: (e as Error).message }, 'nightly wa history failed');
      }
    }
    // После склейки — пересчёт: квал/продажа ложатся на переписку только когда у неё есть номер.
    await recalcAltegioTenant(t.id, 90).catch((e) => log.warn({ slug: t.slug, err: (e as Error).message }, 'nightly altegio recalc failed'));
  }
  beat('wa-history-nightly');
}

function msUntilNextUtcHour(hourUtc: number): number {
  const now = new Date();
  const next = new Date(now);
  next.setUTCHours(hourUtc, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

export function startWaHistoryNightly(): void {
  const schedule = () => {
    timer = setTimeout(() => { runNightly().catch((e) => log.warn({ err: (e as Error).message }, 'nightly failed')).finally(schedule); }, msUntilNextUtcHour(HOUR_UTC));
    if (timer.unref) timer.unref();
  };
  schedule();
  log.info('wa-history-nightly scheduled (03:00 Almaty)');
}

export function stopWaHistoryNightly(): void {
  if (timer) { clearTimeout(timer); timer = null; }
}
