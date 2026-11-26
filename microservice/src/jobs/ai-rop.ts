// «ИИ-РОП»: разбор переписок в моменте (services/ai-rop.ts). Раз в минуту по каждому проекту с rop_enabled:
// чаты после паузы → правила → модель по смысловым случаям в пределах дневного/месячного лимита → подсказки
// в rop_chat_state. Настройки (модель, лимиты, плейбук) читаются на каждом такте: правка в админке действует
// со следующего такта без рестарта. Нет ANTHROPIC_API_KEY — правила работают, модель пропускается (warn в лог).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { config } from '../lib/config.ts';
import { safeError } from '../services/conversation-quality.ts';
import { runTenant } from '../services/ai-rop.ts';

const log = logger.child({ component: 'ai-rop' });
const TICK_MS = 60_000;
const JOB = 'ai-rop';

let timer: NodeJS.Timeout | null = null;
let running = false;
/** Чтобы «лимит исчерпан» и «нет ключа» не писались в лог каждую минуту. */
const noted = new Set<string>();
/** «Джоб жив»: раз в 10 минут на проект — due / backlog / вызовы, даже если такт ничего не разобрал. */
const ALIVE_MS = 10 * 60_000;
const aliveAt = new Map<string, number>();
const sinceAlive = new Map<string, { ticks: number; modelCalls: number; analyzed: number; usd: number }>();

/** Один такт по всем включённым проектам. Экспорт — для тестов. */
export async function tickAiRop(now: Date = new Date()): Promise<{ tenants: number; modelCalls: number; failed: number }> {
  if (running) return { tenants: 0, modelCalls: 0, failed: 0 };
  running = true;
  let modelCalls = 0;
  let failed = 0;
  try {
    const tenants = await prisma.tenant.findMany({ where: { active: true, deletedAt: null, ropEnabled: true }, select: { id: true, slug: true } });
    if (tenants.length && !config.ANTHROPIC_API_KEY && !noted.has('no_key')) {
      noted.add('no_key');
      log.warn('ANTHROPIC_API_KEY не задан: ИИ-РОП работает только правилами');
    }
    for (const t of tenants) {
      try {
        const r = await runTenant(t.id, now);
        modelCalls += r.modelCalls;
        const key = `${t.slug}:${now.toISOString().slice(0, 10)}`;
        if (r.limitReached && !noted.has(key)) { noted.add(key); log.warn({ slug: t.slug, budgetLeftUsd: r.budgetLeftUsd }, 'ai-rop: лимит расхода исчерпан, модель стоит, правила работают'); }
        if (r.analyzed || r.modelCalls) log.info({ slug: t.slug, due: r.due, backlog: r.backlog, analyzed: r.analyzed, modelCalls: r.modelCalls, usd: r.costUsd, rechecked: r.rechecked }, 'ai-rop tick');
        const acc = sinceAlive.get(t.id) ?? { ticks: 0, modelCalls: 0, analyzed: 0, usd: 0 };
        acc.ticks++; acc.modelCalls += r.modelCalls; acc.analyzed += r.analyzed; acc.usd += r.costUsd;
        sinceAlive.set(t.id, acc);
        if (now.getTime() - (aliveAt.get(t.id) ?? 0) >= ALIVE_MS) {
          aliveAt.set(t.id, now.getTime());
          sinceAlive.delete(t.id);
          log.info({ slug: t.slug, due: r.due, backlog: r.backlog, budgetLeftUsd: r.budgetLeftUsd, limitReached: r.limitReached,
            last10min: { ticks: acc.ticks, analyzed: acc.analyzed, modelCalls: acc.modelCalls, usd: Math.round(acc.usd * 1e5) / 1e5 } }, 'ai-rop alive');
        }
      } catch (e) {
        failed++;
        log.warn({ slug: t.slug, err: safeError(e) }, 'ai-rop tenant failed');
      }
    }
    if (failed) beatFail(JOB, 10 * TICK_MS); else beat(JOB, 10 * TICK_MS);
    return { tenants: tenants.length, modelCalls, failed };
  } finally {
    running = false;
  }
}

export function startAiRop(): void {
  if (timer) return;
  timer = setInterval(() => { tickAiRop().catch((e) => log.warn({ err: safeError(e) }, 'ai-rop tick failed')); }, TICK_MS);
  timer.unref?.();
  log.info('ai-rop запущен (такт раз в минуту, только проекты с rop_enabled)');
}

export function stopAiRop(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
