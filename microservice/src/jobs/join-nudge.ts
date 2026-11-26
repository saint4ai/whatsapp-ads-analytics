// Догоняем зарегистрировавшихся, но не вступивших в текущую когортную группу.
//
// Раз в 5 минут: берём регистрации воркшопа за последние 90 минут, у которых нет
// записи GroupJoin в активной CohortGroup и прошло >10 минут с регистрации, и шлём
// им в WhatsApp ссылку-инвайт на группу.
//
// Идемпотентность: in-memory set по последним 10 цифрам номера с TTL — повторно
// одному и тому же номеру не пишем (даже если он так и не вступил). При рестарте
// процесса set очищается — допустимо (повторный nudge раз в редкий рестарт не спам).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { evolution } from '../services/evolution-client.ts';
import { listRecentRegistrationsWithTime } from '../services/registrations.ts';
import { last10 } from '../lib/phone.ts';

const log = logger.child({ component: 'join-nudge' });

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 2 * 60 * 1000; // после listen и прогрева
const LOOKBACK_MIN = 90;
const MIN_AGE_MS = 10 * 60 * 1000; // не дёргать раньше 10 мин после регистрации
const TTL_MS = 24 * 60 * 60 * 1000;

const ONAI_INSTANCE = process.env.ONAI_INSTANCE || 'onai';

let timer: NodeJS.Timeout | null = null;

// phone(last10) → когда занудили. Повторно не пишем (идемпотентность).
const nudged = new Map<string, number>();

function pruneNudged(now: number): void {
  for (const [key, at] of nudged) if (now - at > TTL_MS) nudged.delete(key);
}

async function nudgeNonJoiners(): Promise<void> {
  // Текущая активная когорта (последняя по дате). Нет группы — нечего догонять.
  const group = await prisma.cohortGroup.findFirst({
    where: { status: 'active' },
    orderBy: { cohortDate: 'desc' },
  });
  if (!group || !group.inviteLink) return;

  const now = Date.now();
  pruneNudged(now);

  const regs = await listRecentRegistrationsWithTime(LOOKBACK_MIN);
  if (regs.length === 0) return;

  // Кто уже вступил в эту группу — по последним 10 цифрам.
  const joins = await prisma.groupJoin.findMany({
    where: { groupJid: group.groupJid },
    select: { phone: true },
  });
  const joinedKeys = new Set(joins.map((j) => last10(j.phone)));

  let sent = 0;
  for (const reg of regs) {
    const key = last10(reg.phone);
    if (key.length < 10) continue;
    if (now - reg.createdAt < MIN_AGE_MS) continue; // ещё рано (<10 мин)
    if (joinedKeys.has(key)) continue;              // уже в группе
    if (nudged.has(key)) continue;                  // уже звали

    try {
      await evolution.sendText(
        ONAI_INSTANCE,
        reg.phone,
        `Ты зарегистрировался, но не вступил в группу. Вступай: ${group.inviteLink}`,
      );
      nudged.set(key, now);
      sent++;
    } catch (e) {
      log.warn({ err: (e as Error).message, phone: key }, 'nudge send failed');
    }
  }

  if (sent > 0) {
    log.info({ groupJid: group.groupJid, candidates: regs.length, sent }, 'join-nudge sent');
  }
}

export function startJoinNudge(): void {
  if (timer) return;
  setTimeout(() => {
    nudgeNonJoiners().catch((e) => log.warn({ err: e.message }, 'first nudge cycle failed'));
  }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => {
    nudgeNonJoiners().catch((e) => log.warn({ err: e.message }, 'nudge cycle failed'));
  }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  log.info({ intervalMin: CHECK_INTERVAL_MS / 60_000, instance: ONAI_INSTANCE }, 'join-nudge cron started');
}

export function stopJoinNudge(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('join-nudge cron stopped');
}
