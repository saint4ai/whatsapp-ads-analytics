// Вебхук WhatsApp Cloud API (Meta) для номеров instance.kind='waba' — параллельно с действующим провайдером номера:
// на WABA подписано и его приложение (у Radar — Corta), мы подписываем своё и получаем КОПИИ вебхуков. Номер и
// провайдера не трогаем, ничего не отправляем.
//
//   GET  /wa/cloud/:token — подтверждение подписки (hub.mode=subscribe, hub.verify_token, hub.challenge)
//   POST /wa/cloud/:token — события: быстрый 200, обработка после ответа
//
// Защита: :token — неугадываемый (32 байта) сегмент Callback URL, у каждого номера свой; если задан app secret —
// дополнительно X-Hub-Signature-256 (HMAC-SHA256 сырого тела), без верной подписи — 401. Caddy: /wa/* уже
// проксируется в микросервис (dash.example.kz).
// Маршрутизация: у приложения Meta ОДИН Callback URL на все его WABA — токен в URL только пускает (и даёт verify_token /
// app secret), а каждое изменение уходит номеру по value.metadata.phone_number_id (номера разных проектов на одном
// приложении не смешиваются; чужой/неизвестный phone_number_id — пропускаем).
// Идемпотентность: сообщение — по wamid (messages.message_id unique; дубль ретрая Meta не пишется и не
// увеличивает счётчики), маркер исходящего — один на wamid (sent/delivered/read приходят отдельно).

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { decryptNullable } from '../lib/crypto.ts';
import { ingestParsed } from './webhook.ts';
import { markerFromStatus, parseCloudWebhook } from '../services/cloud-api-parser.ts';
import type { ParsedMessage } from '../services/webhook-parser.ts';

const log = logger.child({ component: 'wa-cloud' });

/** Подпись Meta: X-Hub-Signature-256 = "sha256=" + hex(HMAC_SHA256(app_secret, сырое тело)). */
export function signatureOk(raw: string, header: unknown, appSecret: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const want = Buffer.from(createHmac('sha256', appSecret).update(raw, 'utf8').digest('hex'));
  const got = Buffer.from(header.slice(7));
  return want.length === got.length && timingSafeEqual(want, got);
}

const TOKEN_RE = /^[A-Za-z0-9_-]{20,100}$/;
type CloudInstance = { id: string; tenantId: string; phoneNumberId: string | null; verifyToken: string | null; appSecretEnc: string | null; tenant: { active: boolean; deletedAt: Date | null } };

async function instanceByToken(token: string): Promise<CloudInstance | null> {
  if (!TOKEN_RE.test(token)) return null;
  return prisma.instance.findFirst({
    where: { webhookToken: token, kind: 'waba', deletedAt: null },
    select: { id: true, tenantId: true, phoneNumberId: true, verifyToken: true, appSecretEnc: true, tenant: { select: { active: true, deletedAt: true } } },
  });
}

export async function registerWaCloud(app: FastifyInstance) {
  // Отдельный контекст: сырое тело нужно для подписи — свой парсер JSON только для этих маршрутов.
  await app.register(async (sub) => {
    sub.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 2 * 1024 * 1024 }, (req, body, done) => {
      (req as FastifyRequest & { rawBody?: string }).rawBody = body as string;
      try { done(null, body ? JSON.parse(body as string) : {}); } catch { done(null, null); }
    });
    const ropts = { config: { rateLimit: { max: 2000, timeWindow: '1 minute' } } };

    sub.get('/wa/cloud/:token', ropts, async (req, reply) => {
      const inst = await instanceByToken((req.params as { token: string }).token);
      const q = req.query as Record<string, string | undefined>;
      if (!inst || q['hub.mode'] !== 'subscribe' || !inst.verifyToken || q['hub.verify_token'] !== inst.verifyToken) {
        log.warn({ found: !!inst, mode: q['hub.mode'] }, 'wa-cloud: verify rejected');
        return reply.code(403).send('forbidden');
      }
      log.info({ instanceId: inst.id }, 'wa-cloud: webhook verified by Meta');
      return reply.code(200).type('text/plain').send(String(q['hub.challenge'] ?? ''));
    });

    sub.post('/wa/cloud/:token', ropts, async (req, reply) => {
      const inst = await instanceByToken((req.params as { token: string }).token);
      if (!inst) return reply.code(404).send({ error: 'not found' });
      const secret = decryptNullable(inst.appSecretEnc);
      const raw = (req as FastifyRequest & { rawBody?: string }).rawBody ?? '';
      if (secret && !signatureOk(raw, req.headers['x-hub-signature-256'], secret)) {
        log.warn({ instanceId: inst.id }, 'wa-cloud: bad signature');
        return reply.code(401).send({ error: 'bad signature' });
      }
      const body = req.body;
      // Ответ сразу (Meta ретраит при медленном ответе), обработка — после.
      setImmediate(() => { handleCloudEvent(inst, body).catch((e) => log.error({ err: (e as Error).message }, 'wa-cloud handler crashed')); });
      return reply.code(200).send({ ok: true });
    });
  });
}

export interface CloudResult { messages: number; markers: number; duplicates: number; skipped: number }

/** Разбор и запись одного вебхука. Экспорт — для тестов. */
export async function handleCloudEvent(inst: CloudInstance, body: unknown): Promise<CloudResult> {
  const res: CloudResult = { messages: 0, markers: 0, duplicates: 0, skipped: 0 };
  const now = new Date();
  await prisma.instance.update({ where: { id: inst.id }, data: { lastWebhookAt: now } }).catch(() => undefined);
  for (const batch of parseCloudWebhook(body)) {
    // Номер по phone_number_id: свой — этот инстанс, иначе другой waba-инстанс с тем же приложением Meta.
    let target: CloudInstance | null = inst;
    if (batch.phoneNumberId && batch.phoneNumberId !== inst.phoneNumberId) {
      target = await prisma.instance.findFirst({
        where: { phoneNumberId: batch.phoneNumberId, kind: 'waba', deletedAt: null },
        select: { id: true, tenantId: true, phoneNumberId: true, verifyToken: true, appSecretEnc: true, tenant: { select: { active: true, deletedAt: true } } },
      });
      if (target) await prisma.instance.update({ where: { id: target.id }, data: { lastWebhookAt: now } }).catch(() => undefined);
    }
    const n = batch.messages.length + batch.statuses.length;
    if (!target) { res.skipped += n; log.debug({ phoneNumberId: batch.phoneNumberId }, 'wa-cloud: unknown phone_number_id'); continue; }
    if (target.tenant.deletedAt || !target.tenant.active) { res.skipped += n; continue; }   // как у Evolution: неактивный проект — не пишем
    const items: ParsedMessage[] = [...batch.messages, ...batch.statuses.map(markerFromStatus).filter((m): m is ParsedMessage => !!m)];
    for (const p of items) {
      // Идемпотентность до записи: ретрай вебхука и delivered/read того же wamid не увеличивают счётчики переписки.
      const seen = await prisma.message.findUnique({ where: { messageId: p.messageId }, select: { id: true } });
      if (seen) { res.duplicates++; continue; }
      await ingestParsed(target.id, target.tenantId, p);
      if (p.fromMe) res.markers++; else res.messages++;
    }
  }
  if (res.messages || res.markers) log.debug({ instanceId: inst.id, ...res }, 'wa-cloud: webhook processed');
  return res;
}
