// «Ночной ассистент» ИИ-РОПа (services/night-assistant.ts): раз в 20 с по проектам с rop_enabled и rop_night.enabled.
// Ночью — ответы клиентам (в пробном режиме только в лог/админку), утром — сводки в группу продавцов.
// Настройка читается на каждом такте.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { nightConfigOf, runTenantNight } from '../services/night-assistant.ts';

const log = logger.child({ component: 'night-assistant' });
const TICK_MS = 20_000;
/** Сторож такта (инцидент 06–09.11): зависший внешний вызов держал running=true, и ассистент молчал все ночи без единой строки в логе.
 *  Такт проекта дольше этого — бросаем ожидание (сам вызов доработает в фоне), следующий такт идёт как обычно. */
export const TENANT_TIMEOUT_MS = 120_000;
const ALIVE_MS = 10 * 60_000;
let timer: NodeJS.Timeout | null = null;
let running = false;
let lastAlive = 0;
const ticks = { runs: 0, timeouts: 0, errors: 0 };

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error('night tick timeout ' + ms + 'ms')), ms); })]).finally(() => clearTimeout(t));
}

export async function tickNight(now: Date = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const tenants = await prisma.tenant.findMany({ where: { active: true, deletedAt: null, ropEnabled: true }, select: { id: true, slug: true, ropNight: true } });
    for (const t of tenants) {
      if (!nightConfigOf(t.ropNight).enabled) continue;
      try {
        ticks.runs++;
        const r = await withTimeout(runTenantNight(t.id, now), TENANT_TIMEOUT_MS);
        if (r.replied || r.silenced || r.summaries) log.info({ slug: t.slug, ...r }, 'night tick');
      } catch (e) {
        if (/timeout/.test((e as Error).message)) ticks.timeouts++; else ticks.errors++;
        log.warn({ slug: t.slug, err: (e as Error).message }, 'night tenant failed');
      }
    }
  } finally {
    running = false;
  }
  // Пульс раз в 10 минут: по логу видно, что такты идут (раньше тишина в логе = непонятно, жив ли джоб).
  if (now.getTime() - lastAlive >= ALIVE_MS) { lastAlive = now.getTime(); log.info({ ...ticks }, 'night alive'); ticks.runs = 0; ticks.timeouts = 0; ticks.errors = 0; }
}

export function startNight(): void {
  if (timer) return;
  timer = setInterval(() => { tickNight().catch((e) => log.warn({ err: (e as Error).message }, 'night tick failed')); }, TICK_MS);
  timer.unref?.();
  log.info('night-assistant запущен (раз в 20 с; только проекты с включённым ночным ассистентом)');
}

export function stopNight(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
