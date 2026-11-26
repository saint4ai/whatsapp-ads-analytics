// Уведомления ИИ-РОПа в рабочую группу WhatsApp продавцов (services/rop-notify.ts): раз в минуту по проектам с
// rop_enabled и rop_notify.enabled, до 3 сообщений за такт с паузой 20 с. Настройка читается на каждом такте.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { parseNotify, runTenantNotify } from '../services/rop-notify.ts';

const log = logger.child({ component: 'rop-notify' });
const TICK_MS = 60_000;
let timer: NodeJS.Timeout | null = null;
let running = false;

export async function tickRopNotify(now: Date = new Date()): Promise<{ sent: number }> {
  if (running) return { sent: 0 };
  running = true;
  let sent = 0;
  try {
    const tenants = await prisma.tenant.findMany({ where: { active: true, deletedAt: null, ropEnabled: true }, select: { id: true, slug: true, ropNotify: true } });
    for (const t of tenants) {
      if (!parseNotify(t.ropNotify)?.enabled) continue;
      try {
        const r = await runTenantNotify(t.id, now);
        sent += r.sent;
        if (r.sent || r.seeded) log.info({ slug: t.slug, ...r }, 'rop-notify tick');
      } catch (e) {
        log.warn({ slug: t.slug, err: (e as Error).message }, 'rop-notify tenant failed');
      }
    }
  } finally {
    running = false;
  }
  return { sent };
}

export function startRopNotify(): void {
  if (timer) return;
  timer = setInterval(() => { tickRopNotify().catch((e) => log.warn({ err: (e as Error).message }, 'rop-notify tick failed')); }, TICK_MS);
  timer.unref?.();
  log.info('rop-notify запущен (раз в минуту, только проекты с включёнными уведомлениями ИИ-РОПа)');
}

export function stopRopNotify(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
