// Poster-cron: раз в минуту отправляет в WhatsApp-группу когорты «дозревшие» посты.
//
// ScheduledPost создаются seedCohortPosts на дату когорты в TZ Asia/Almaty. Этот cron
// каждую минуту берёт pending-посты с deadlineAt <= now и шлёт их в группу когорты
// через Evolution: с медиа (sendMedia) или текстом (sendText). После отправки —
// markSent, при ошибке — markFailed с текстом ошибки.
//
// Идемпотентно: статус 'pending' → 'sent'/'failed' под where в transition, поэтому
// один и тот же пост не уйдёт дважды даже при пересечении прогонов. Каждый пост
// обрабатывается в своём try/catch — падение одного не блокирует остальные.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '../lib/prisma.ts';
import { beat } from '../lib/heartbeat.ts';
import { logger } from '../lib/logger.ts';
import { evolution } from '../services/evolution-client.ts';

const log = logger.child({ component: 'poster' });

const CHECK_INTERVAL_MS = 60 * 1000; // раз в минуту
const FIRST_CHECK_DELAY_MS = 30 * 1000; // первый прогон через 30 сек после старта

// Корень микросервиса — путь к медиа складывается как <root>/media/cohort/<mediaFile>.
// __dirname здесь = src/jobs, поэтому '../..' поднимает к корню микросервиса.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_ROOT = path.resolve(__dirname, '../..');
const ONAI_INSTANCE = process.env.ONAI_INSTANCE || 'onai';

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.3gp', '.mkv', '.webm']);

let timer: NodeJS.Timeout | null = null;

/** Тип медиа по расширению файла. По умолчанию (неизвестное расширение) — image. */
function mediaTypeByExt(mediaFile: string): 'image' | 'video' {
  const ext = path.extname(mediaFile).toLowerCase();
  if (VIDEO_EXT.has(ext)) return 'video';
  if (IMAGE_EXT.has(ext)) return 'image';
  return 'image';
}

async function sendDuePosts(): Promise<void> {
  beat('poster'); // пульс в начале цикла: видно на /health что джоба жива (частый ранний выход — не stale)
  const now = new Date();
  const due = await prisma.scheduledPost.findMany({
    where: { status: 'pending', deadlineAt: { lte: now } },
    include: { group: true },
    orderBy: { deadlineAt: 'asc' },
  });

  if (due.length === 0) return;

  let sent = 0;
  let failed = 0;
  for (const post of due) {
    try {
      const groupJid = post.group.groupJid;
      if (post.mediaFile) {
        const media = path.join(MEDIA_ROOT, 'media', 'cohort', post.mediaFile);
        await evolution.sendMedia(
          ONAI_INSTANCE,
          groupJid,
          media,
          mediaTypeByExt(post.mediaFile),
          post.text,
        );
      } else {
        await evolution.sendText(ONAI_INSTANCE, groupJid, post.text);
      }
      await prisma.scheduledPost.update({
        where: { id: post.id },
        data: { status: 'sent', sentAt: new Date(), error: null },
      });
      sent++;
      log.info({ postId: post.id, theme: post.theme, groupJid }, 'post sent');
    } catch (e) {
      const msg = (e as Error).message;
      await prisma.scheduledPost
        .update({
          where: { id: post.id },
          data: { status: 'failed', error: msg.slice(0, 500) },
        })
        .catch(() => undefined);
      failed++;
      log.warn({ postId: post.id, theme: post.theme, err: msg }, 'post send failed');
    }
  }

  log.info({ due: due.length, sent, failed }, 'poster cycle done');
}

export function startPoster(): void {
  if (timer) return;
  setTimeout(() => {
    sendDuePosts().catch((e) => log.warn({ err: (e as Error).message }, 'first poster cycle failed'));
  }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => {
    sendDuePosts().catch((e) => log.warn({ err: (e as Error).message }, 'poster cycle failed'));
  }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  log.info({ instance: ONAI_INSTANCE, intervalSec: CHECK_INTERVAL_MS / 1000 }, 'poster cron started');
}

export function stopPoster(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('poster cron stopped');
}
