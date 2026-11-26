// Расшифровка голосовых клиентов (services/stt.ts): раз в 30 с по проектам с rop_enabled, до 3 файлов за такт
// (сервис orbita-stt обрабатывает по одному). Нет STT_URL — джоб не стартует (один info). Сервис недоступен —
// пауза 10 мин внутри runTenantStt, ИИ-РОП работает без расшифровки.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { config } from '../lib/config.ts';
import { runTenantStt } from '../services/stt.ts';

const log = logger.child({ component: 'stt' });
const TICK_MS = 30_000;
const PER_TICK = 3;
let timer: NodeJS.Timeout | null = null;
let running = false;

export async function tickStt(now: Date = new Date()): Promise<{ transcribed: number }> {
  if (running) return { transcribed: 0 };
  running = true;
  let transcribed = 0;
  try {
    const tenants = await prisma.tenant.findMany({ where: { active: true, deletedAt: null, ropEnabled: true }, select: { id: true, slug: true } });
    for (const t of tenants) {
      try {
        const r = await runTenantStt(t.id, now, PER_TICK);
        transcribed += r.transcribed;
        if (r.picked) log.info({ slug: t.slug, picked: r.picked, transcribed: r.transcribed, failed: r.failed, left: r.left }, 'stt tick');
        if (r.unavailable) break;
      } catch (e) {
        log.warn({ slug: t.slug, err: (e as Error).message }, 'stt tenant failed');
      }
    }
  } finally {
    running = false;
  }
  return { transcribed };
}

export function startStt(): void {
  if (!config.STT_URL) { log.info('STT_URL не задан: расшифровка голосовых выключена'); return; }
  if (timer) return;
  timer = setInterval(() => { tickStt().catch((e) => log.warn({ err: (e as Error).message }, 'stt tick failed')); }, TICK_MS);
  timer.unref?.();
  log.info('stt запущен (раз в 30 с, выборочно: голосовые без ответа в открытых диалогах ИИ-РОПа)');
}

export function stopStt(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
