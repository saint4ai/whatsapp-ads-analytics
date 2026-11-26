// Публичный self-service клиент подключения WhatsApp по ссылке.
// Админ генерит ссылку /wa/connect/<token> и шлёт клиенту; клиент открывает → видит живой QR →
// сканирует телефоном → страница ловит «Подключено». Без авторизации, доступ по HMAC-токену
// (verifyConnectToken → instanceId). QR держим свежим: webhook QRCODE_UPDATED пишет новый QR в БД,
// а /refresh просит Evolution перегенерировать по требованию (пока вкладка открыта — QR валиден).

import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { evolution, mapState } from '../services/evolution-client.ts';
import { verifyConnectToken } from '../lib/connect-token.ts';

const log = logger.child({ component: 'wa-connect' });

// 'expired' — подпись валидна, но TTL ссылки вышел (клиенту показываем «попросите новую»).
async function instanceFromToken(token: string) {
  const v = verifyConnectToken(token);
  if (!v) return null;
  if (v.expired) return 'expired' as const;
  const inst = await prisma.instance.findFirst({ where: { id: v.instanceId, deletedAt: null } });
  return inst;
}

// Троттл регенерации QR: чаще одного раза в N секунд Evolution не дёргаем (даже если
// открыто несколько вкладок) — спам /instance/connect ловит rate-limit со стороны WhatsApp.
const lastRefreshAt = new Map<string, number>();
const REFRESH_MIN_MS = 15_000;

export function registerWaConnect(app: FastifyInstance): void {
  // Публичная страница подключения (токен читается на клиенте из URL).
  app.get('/wa/connect/:token', async (_req, reply) => {
    return reply.sendFile('wa-connect.html');
  });

  // Поллинг состояния: свежий QR + статус. Пока не подключён — сверяем реальное состояние
  // у Evolution (ловит пропущенный webhook и даёт быстрый «Подключено»).
  app.get('/wa/connect/:token/state', async (req, reply) => {
    const token = (req.params as { token: string }).token;
    const inst = await instanceFromToken(token);
    if (inst === 'expired') return reply.code(410).send({ error: 'link_expired' });
    if (!inst) return reply.code(404).send({ error: 'link_invalid' });

    let status = inst.status;
    if (status !== 'connected') {
      const state = await evolution.getConnectionState(inst.instanceName);
      if (mapState(state) === 'connected') {
        await prisma.instance.update({
          where: { id: inst.id },
          data: { status: 'connected', qrCode: null, pairingCode: null, lastConnectedAt: new Date() },
        }).catch(() => {});
        status = 'connected';
      }
    }
    return {
      status,                                       // connecting | connected | disconnected | ...
      qrCode: status === 'connected' ? null : inst.qrCode,
      phoneNumber: status === 'connected' ? inst.phoneNumber : null,
      expiresAt: inst.qrCodeExpiresAt,
    };
  });

  // Перегенерировать QR по требованию (клиент открыл ссылку позже / QR протух).
  app.post('/wa/connect/:token/refresh', async (req, reply) => {
    const token = (req.params as { token: string }).token;
    const inst = await instanceFromToken(token);
    if (inst === 'expired') return reply.code(410).send({ error: 'link_expired' });
    if (!inst) return reply.code(404).send({ error: 'link_invalid' });
    if (inst.status === 'connected') return { status: 'connected', qrCode: null };
    // Троттл: в окне отдаём последний известный QR, Evolution не трогаем.
    const last = lastRefreshAt.get(inst.id) ?? 0;
    if (Date.now() - last < REFRESH_MIN_MS) {
      return { status: 'connecting', qrCode: inst.qrCode ?? null, throttled: true };
    }
    // Ленивая чистка протухших записей (запись старше окна == отсутствие записи).
    for (const [k, v] of lastRefreshAt) if (Date.now() - v > REFRESH_MIN_MS) lastRefreshAt.delete(k);
    lastRefreshAt.set(inst.id, Date.now());
    try {
      const r = await evolution.connect(inst.instanceName); // GET /instance/connect → свежий QR
      if (r.qrCode) {
        await prisma.instance.update({
          where: { id: inst.id },
          data: { qrCode: r.qrCode, qrCodeExpiresAt: new Date(Date.now() + 45_000), status: 'connecting' },
        }).catch(() => {});
      }
      return { status: 'connecting', qrCode: r.qrCode ?? inst.qrCode ?? null };
    } catch (e) {
      log.warn({ instanceName: inst.instanceName, err: (e as Error).message }, 'qr refresh failed');
      // не роняем клиента — отдаём последний известный QR
      return { status: 'connecting', qrCode: inst.qrCode ?? null };
    }
  });
}
