// Ежедневно в 20:00 Asia/Almaty создаёт WhatsApp-группу когорты воркшопа onAI,
// оформляет её (subject/description/picture), забирает invite-ссылку, сохраняет CohortGroup,
// сидит запланированные посты на ЗАВТРА (seedCohortPosts) и ротирует landing-ссылку.
//
// onAI работает как один инстанс Evolution (ONAI_INSTANCE) — домен single-tenant, без tenantId.
// Cron реализован как minute-tick (setInterval) + проверка локального времени Almaty +
// per-day guard (in-memory), по образцу watchdog'а в evolution-monitor.ts.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { evolution } from '../services/evolution-client.ts';
import { seedCohortPosts } from '../services/content-seed.ts';
import { rotateLandingLink } from '../services/landing-link.ts';

const log = logger.child({ component: 'cohort-scheduler' });

const TZ = process.env.COHORT_TZ || 'Asia/Almaty';
const RUN_HOUR = Number(process.env.COHORT_RUN_HOUR || 20);
const INSTANCE = process.env.ONAI_INSTANCE || 'onai';
const GROUP_AVATAR_URL = process.env.GROUP_AVATAR_URL || undefined;
const GROUP_DESCRIPTION =
  process.env.COHORT_GROUP_DESCRIPTION ||
  'Группа когорты воркшопа onAI. Здесь — материалы, ссылки и эфир. Вступай и следи за расписанием.';

const TICK_INTERVAL_MS = 60 * 1000;

let timer: NodeJS.Timeout | null = null;
// Дата (YYYY-MM-DD по Almaty), в которую уже отработали — защита от двойного запуска в 20:00..20:01.
let lastRunDate: string | null = null;

/** Части локальной даты/времени Almaty: год, месяц (1-12), день, час, минута. */
function almatyParts(d: Date): { y: number; m: number; day: number; hour: number; minute: number } {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => Number(f.find((p) => p.type === t)?.value);
  return { y: get('year'), m: get('month'), day: get('day'), hour: get('hour'), minute: get('minute') };
}

/** "YYYY-MM-DD" текущего дня по Almaty. */
function almatyDateKey(p: { y: number; m: number; day: number }): string {
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Завтрашняя дата (полночь UTC от Y-M-D+1 по Almaty) — ключ когорты для seedCohortPosts. */
function tomorrowCohortDate(p: { y: number; m: number; day: number }): Date {
  // +1 день к Almaty-локальной дате; Date.UTC сам нормализует переход месяца/года.
  return new Date(Date.UTC(p.y, p.m - 1, p.day + 1));
}

/**
 * Создаёт группу когорты на cohortDate: оформляет (subject/description/picture),
 * забирает invite-ссылку, сохраняет CohortGroup, сидит посты и ротирует landing-ссылку.
 * Переиспользуется cron'ом (runOnce, дата = завтра) и admin-роутом (createCohortNow, дата = сегодня).
 */
async function createCohortForDate(cohortDate: Date) {
  const dd = String(cohortDate.getUTCDate()).padStart(2, '0');
  const mm = String(cohortDate.getUTCMonth() + 1).padStart(2, '0');
  const name = `onAI Воркшоп · ${dd}.${mm}`;

  const { groupJid } = await evolution.createGroup(INSTANCE, name, []);
  log.info({ groupJid, name }, 'cohort group created');

  await evolution.updateGroupSubject(INSTANCE, groupJid, name);
  await evolution.updateGroupDescription(INSTANCE, groupJid, GROUP_DESCRIPTION);
  if (GROUP_AVATAR_URL) {
    try {
      await evolution.updateGroupPicture(INSTANCE, groupJid, GROUP_AVATAR_URL);
    } catch (e) {
      log.warn({ err: (e as Error).message, groupJid }, 'group picture update failed (ignored)');
    }
  }

  const inviteLink = await evolution.fetchInviteCode(INSTANCE, groupJid);

  const group = await prisma.cohortGroup.create({
    data: {
      instanceName: INSTANCE,
      groupJid,
      inviteLink,
      name,
      cohortDate,
      status: 'active',
    },
  });

  const seeded = await seedCohortPosts(prisma, group.id, cohortDate);
  await rotateLandingLink(inviteLink);

  log.info({ groupJid, cohortGroupId: group.id, seeded, inviteLink }, 'cohort scheduled');
  return group;
}

async function runOnce(p: { y: number; m: number; day: number }): Promise<void> {
  await createCohortForDate(tomorrowCohortDate(p));
}

/**
 * Ручное создание когорты «сейчас» (admin UI). cohortDate = сегодняшняя Almaty-дата —
 * посты сидятся на сегодня. Возвращает созданную CohortGroup.
 */
export async function createCohortNow() {
  const p = almatyParts(new Date());
  const cohortDate = new Date(Date.UTC(p.y, p.m - 1, p.day));
  return createCohortForDate(cohortDate);
}

async function tick(): Promise<void> {
  const p = almatyParts(new Date());
  if (p.hour !== RUN_HOUR || p.minute !== 0) return;

  const dateKey = almatyDateKey(p);
  if (lastRunDate === dateKey) return;
  lastRunDate = dateKey;

  try {
    await runOnce(p);
  } catch (e) {
    // Сброс guard'а: если упали — следующий тик в эту же минуту попробует снова.
    if (p.minute === 0) lastRunDate = null;
    log.error({ err: (e as Error).message }, 'cohort scheduler run failed');
  }
}

export function startCohortScheduler(): void {
  if (timer) return;
  log.info({ tz: TZ, runHour: RUN_HOUR, instance: INSTANCE }, 'cohort scheduler started');
  timer = setInterval(() => {
    tick().catch((e) => log.error({ err: e.message }, 'cohort scheduler tick failed'));
  }, TICK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopCohortScheduler(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('cohort scheduler stopped');
}
