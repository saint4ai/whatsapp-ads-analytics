// Content-seed для когорт воркшопа.
// Читает фиксированный контент-план (cohort-template.json) и материализует его
// в ScheduledPost на конкретную дату когорты в таймзоне Asia/Almaty.
//
// time в шаблоне: "HH:MM" (точное время дедлайна) или "after" (после эфира → 22:05).
// media: имя файла в media/cohort/ (png/mp4) или null для текстовых постов.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Db } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'content-seed' });

const COHORT_TZ = 'Asia/Almaty';
// time === 'after' (пост-эфир) публикуем в 22:05 по Almaty.
const AFTER_TIME = '22:05';

export interface PostTemplate {
  time: string; // "HH:MM" или "after"
  theme: string;
  text: string;
  media: string | null;
}

const TEMPLATE_PATH = fileURLToPath(new URL('./cohort-template.json', import.meta.url));

export function getCohortTemplate(): PostTemplate[] {
  return JSON.parse(readFileSync(TEMPLATE_PATH, 'utf8')) as PostTemplate[];
}

/**
 * Смещение таймзоны (в минутах) для конкретного instant'а — через Intl, без TZ-библиотек.
 * Корректно учитывает возможную смену offset'а в будущем (Asia/Almaty сейчас UTC+5).
 */
function tzOffsetMinutes(date: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const asUTC = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour === '24' ? '0' : parts.hour), Number(parts.minute), Number(parts.second),
  );
  return (asUTC - date.getTime()) / 60_000;
}

/** UTC-instant, соответствующий "Y-M-D HH:MM" в указанной таймзоне. */
function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  // Берём naive-UTC, измеряем offset на этой дате, корректируем.
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset = tzOffsetMinutes(new Date(naive), timeZone);
  return new Date(naive - offset * 60_000);
}

/**
 * Создаёт ScheduledPost'ы для cohortGroupId на дату cohortDate (день когорты) по шаблону.
 * deadlineAt считается в TZ Asia/Almaty. "after" → 22:05.
 * Возвращает количество созданных постов.
 */
export async function seedCohortPosts(
  prisma: Db,
  cohortGroupId: string,
  cohortDate: Date,
): Promise<number> {
  const template = getCohortTemplate();

  // День когорты определяем по Almaty-дате cohortDate (а не по UTC), чтобы 20:00
  // привязалось к нужным суткам независимо от того, в каком формате пришёл cohortDate.
  const dayParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: COHORT_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(cohortDate).map((p) => [p.type, p.value]),
  );
  const year = Number(dayParts.year);
  const month = Number(dayParts.month);
  const day = Number(dayParts.day);

  const data = template.map((post) => {
    const hhmm = post.time === 'after' ? AFTER_TIME : post.time;
    const [h, m] = hhmm.split(':').map(Number);
    return {
      cohortGroupId,
      deadlineAt: zonedTimeToUtc(year, month, day, h, m, COHORT_TZ),
      theme: post.theme,
      text: post.text,
      mediaFile: post.media,
    };
  });

  const res = await prisma.scheduledPost.createMany({ data });
  log.info({ cohortGroupId, count: res.count, cohortDay: `${year}-${dayParts.month}-${dayParts.day}` }, 'seeded cohort posts');
  return res.count;
}
