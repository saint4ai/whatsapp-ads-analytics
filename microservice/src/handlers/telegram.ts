// Telegram-handlers:
//   - POST /telegram/webhook — receiver от Telegram (подтверждается секретом X-Telegram-Bot-Api-Secret-Token)
//   - GET /admin/telegram/info — для UI: deep-link + список подписчиков
//   - POST /admin/telegram/test — тестовый broadcast (admin-only)
//   - DELETE /admin/telegram/subscribers/:id — отвязать подписчика (admin-only)

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createHash } from 'node:crypto';
import { prisma } from '../lib/prisma.ts';
import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { safeEqual } from '../lib/crypto.ts';
import { requireAuth } from './admin.ts'; // подписанная cookie (unsignCookie), НЕ плейн-сравнение
import {
  isTelegramConfigured,
  deepLinkUrl,
  handleUpdate,
  notifyAllSubscribers,
  type TgUpdate,
} from '../services/telegram.ts';

const log = logger.child({ component: 'tg-handler' });

/** Секрет для X-Telegram-Bot-Api-Secret-Token (deterministic из SESSION_SECRET, чтоб не плодить env). */
export function getWebhookSecret(): string {
  return createHash('sha256').update(config.SESSION_SECRET + ':telegram').digest('hex');
}

export async function registerTelegram(app: FastifyInstance) {
  // ── Telegram webhook receiver ──
  // Проверяем секретный header: только Telegram знает наш SECRET_TOKEN, переданный в setWebhook.
  // Rate-limit: 600/мин/IP — Telegram может слать всплески, но не атаку.
  app.post('/telegram/webhook', {
    config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
  }, async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isTelegramConfigured()) {
      return reply.code(404).send({ error: 'telegram not configured' });
    }
    const secret = req.headers['x-telegram-bot-api-secret-token'];
    if (typeof secret !== 'string' || !safeEqual(secret, getWebhookSecret())) {
      log.warn({ ip: req.ip }, 'telegram webhook: bad secret');
      return reply.code(401).send({ error: 'unauthorized' });
    }
    // Telegram ждёт 200 быстро — обработка асинхронно.
    handleUpdate(req.body as TgUpdate).catch((e) => {
      log.error({ err: e.message, stack: e.stack }, 'tg handleUpdate crashed');
    });
    return reply.code(200).send({ ok: true });
  });

  // ── Admin: info ──
  app.get('/admin/telegram/info', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const configured = isTelegramConfigured();
    const subscribers = configured
      ? await prisma.telegramSubscriber.findMany({
          where: { active: true },
          orderBy: { subscribedAt: 'desc' },
          select: {
            id: true,
            chatId: true,
            username: true,
            firstName: true,
            lastName: true,
            subscribedAt: true,
            lastNotifiedAt: true,
          },
        })
      : [];
    return {
      configured,
      botUsername: config.TELEGRAM_BOT_USERNAME ?? null,
      deepLink: deepLinkUrl('subscribe'),
      subscribers,
    };
  });

  // ── Admin: тестовое сообщение ──
  app.post('/admin/telegram/test', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    if (!isTelegramConfigured()) {
      return reply.code(400).send({ error: 'telegram not configured on this instance' });
    }
    const result = await notifyAllSubscribers(
      '🔔 <b>Тест Orbita Dashboard alerts</b>\n\nЭто проверочное сообщение от админа. Если видите — подписка работает.',
    );
    return { ok: true, ...result };
  });

  // ── Admin: отвязать подписчика ──
  app.delete('/admin/telegram/subscribers/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as any).id as string;
    await prisma.telegramSubscriber.update({
      where: { id },
      data: { active: false },
    }).catch(() => undefined);
    return { ok: true };
  });
}
