// Админ-эндпоинты: логин по паролю, CRUD инстансов, просмотр диалогов и атрибуции.

import type { FastifyInstance } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { config, publicBase } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { evolution, mapState } from '../services/evolution-client.ts';
import { unlinkActiveByPhone } from '../services/instance-cleanup.ts';
import { fetchAmoPipelines } from '../services/amocrm-client.ts';
import { jidToPhone, normalizePhone } from '../lib/phone.ts';
import { hashCode } from '../lib/crypto.ts';
import { invalidateTenantCache } from '../lib/tenant-context.ts';
import { handleEvent, webhookCallbackUrl } from './webhook.ts';
import { createCohortNow } from '../jobs/cohort-scheduler.ts';
import { listRecentRegistrations } from '../services/registrations.ts';
import { makeConnectToken } from '../lib/connect-token.ts';

const log = logger.child({ component: 'admin' });

// Сравнение пароля в постоянное время (без утечки длины через ранний выход по !==).
function passwordMatches(input: string, secret: string): boolean {
  const a = Buffer.from(input), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

// SEC (отзыв сессии): раньше значение cookie было константой '1' — смена ADMIN_PASSWORD не
// выкидывала выданные сессии (30 дней). Теперь значение = «1:<tag>», tag — короткий HMAC от
// ТЕКУЩЕГО пароля: сменил пароль → все старые cookie невалидны.
function adminSessionValue(): string {
  return '1:' + createHmac('sha256', config.SESSION_SECRET).update('admin:' + config.ADMIN_PASSWORD).digest('hex').slice(0, 16);
}

export function requireAuth(req: any, reply: any): boolean {
  // Cookie signed=true: значение приходит уже подписанным — Fastify через @fastify/cookie
  // unsignCookie() проверяет подпись по SESSION_SECRET. Если valid и tag совпал с текущим
  // паролем — пускаем. Без подписи (например установленный через curl) — unsign().valid=false.
  const raw = req.cookies?.[config.COOKIE_NAME];
  if (!raw) { reply.code(401).send({ error: 'unauthorized' }); return false; }
  const result = req.unsignCookie?.(raw);
  if (result?.valid && result.value === adminSessionValue()) return true;
  reply.code(401).send({ error: 'unauthorized' });
  return false;
}

export async function registerAdmin(app: FastifyInstance) {
  // GET /admin — легаси WhatsApp/Evolution-пульт (корень теперь = список клиентов, /tenants.html).
  // /admin/login ведём на корень: там логин-гейт мульти-тенант админки (та же admin-сессия).
  app.get('/admin', async (_req, reply) => reply.redirect('/whatsapp'));
  app.get('/admin/login', async (_req, reply) => reply.redirect('/'));

  // POST /admin/login — { password }. Rate-limit: 5 попыток / 15 минут / IP (brute-force)
  app.post('/admin/login', {
    config: {
      rateLimit: {
        max: 5,
        timeWindow: '15 minutes',
        // Экран входа показывает ответ как есть: не «неверный пароль», а сколько ждать.
        errorResponseBuilder: (_req: unknown, ctx: { ttl: number }) => Object.assign(
          new Error(`Слишком много попыток. Подождите ${Math.max(1, Math.ceil(ctx.ttl / 60_000))} мин`),
          { statusCode: 429 },
        ),
      },
    },
  }, async (req, reply) => {
    const Body = z.object({ password: z.string() });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request' });
    if (!passwordMatches(r.data.password, config.ADMIN_PASSWORD)) {
      return reply.code(401).send({ error: 'invalid password' });
    }
    reply.setCookie(config.COOKIE_NAME, adminSessionValue(), {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.NODE_ENV === 'production',
      path: '/',
      maxAge: 60 * 60 * 24 * 30, // 30 дней
      signed: true, // подписываем через SESSION_SECRET — защита от подделки cookie через curl
    });
    return { ok: true };
  });

  app.post('/admin/logout', async (_req, reply) => {
    reply.clearCookie(config.COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get('/admin/me', async (req, reply) => {
    const raw = req.cookies?.[config.COOKIE_NAME];
    const r = raw ? req.unsignCookie?.(raw) : null;
    return { authenticated: !!(r?.valid && r.value && r.value === adminSessionValue()) };
  });

  // Код-пароль серверного дашборда клиента (/d/:slug). Ставится при онбординге, хранится хешем.
  app.put('/admin/tenants/:id/dashboard-code', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id } = req.params as { id: string };
    // Мин-длина 4 — решение владельца продукта (короткий код удобнее диктовать клиенту). Защита от
    // перебора держится на rate-limit гейта (8 попыток / 15 мин на IP, см. dashboard-web.ts), а не
    // на длине: 4 цифры — это 10к комбинаций, с одного IP ~неделя, с пула IP — сутки.
    const r = z.object({ code: z.string().min(4) }).safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'code min 4 chars' });
    const t = await prisma.tenant.findUnique({ where: { id }, select: { id: true } });
    if (!t) return reply.code(404).send({ error: 'tenant not found' });
    await prisma.tenant.update({ where: { id }, data: { dashboardAccessCodeHash: hashCode(r.data.code) } });
    // SEC: сброс кеша резолвера — иначе до 60с (TTL) резолвер видит старый хеш и пускает
    // сессии, выданные под прежним кодом (свойство отзыва см. tenant-context.dashSessionValue).
    invalidateTenantCache();
    return { ok: true };
  });

  // ─── Instances ───
  // Возвращает MERGED список: активные DB-инстансы + орфаны из Evolution (есть в Evo, нет у нас).
  // Soft-deleted (deletedAt != null) сюда НЕ попадают — они доступны через ?include_deleted=1
  // или endpoint /admin/instances/deleted.
  app.get('/admin/instances', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const includeDeleted = (req.query as any)?.include_deleted === '1';
    const dbList = await prisma.instance.findMany({
      where: includeDeleted ? {} : { deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    const evoAll = await evolution.fetchInstances().catch(() => []);

    const dbNames = new Set(dbList.map(i => i.instanceName));
    const merged: any[] = dbList.map(i => {
      const evo = evoAll.find(e => e.name === i.instanceName);
      return {
        ...i,
        orphan: false,
        evolutionStatus: evo ? mapState(evo.connectionStatus) : 'missing',
        evolutionPhone: jidToPhone(evo?.ownerJid ?? null) ?? null,
        evolutionProfileName: evo?.profileName ?? null,
      };
    });

    // Орфаны: есть в Evolution, нет в DB
    for (const e of evoAll) {
      if (!dbNames.has(e.name)) {
        merged.push({
          id: 'evo:' + e.name,
          instanceName: e.name,
          phoneNumber: jidToPhone(e.ownerJid) ?? null,
          status: mapState(e.connectionStatus),
          orphan: true,
          evolutionStatus: mapState(e.connectionStatus),
          evolutionPhone: jidToPhone(e.ownerJid) ?? null,
          evolutionProfileName: e.profileName,
          createdAt: null,
          lastConnectedAt: null,
        });
      }
    }
    return { instances: merged };
  });

  /** Полный сброс: удалить все инстансы и в Evolution, и у нас. */
  app.post('/admin/instances/reset-all', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    // Деструктивно: требуем явный confirm:true (как /purge). Раньше один вызов сносил инстансы
    // ВСЕХ тенантов (deleteMany({}) + logout/delete всех Evolution-инстансов) — случайный/повторный
    // вызов = кросс-тенант авария.
    const Body = z.object({ confirm: z.literal(true) });
    if (!Body.safeParse(req.body ?? {}).success) {
      return reply.code(400).send({ error: 'confirm:true required — деструктивная операция' });
    }
    // Скоуп на legacy-тенанта (Orbita): трогаем ТОЛЬКО его инстансы, не чужие.
    const tenantId = config.DEFAULT_TENANT_ID;
    const own = new Set((await prisma.instance.findMany({ where: { tenantId }, select: { instanceName: true } })).map((i) => i.instanceName));
    const evoAll = await evolution.fetchInstances().catch(() => []);
    const results: { name: string; ok: boolean; error?: string }[] = [];
    for (const e of evoAll) {
      if (!own.has(e.name)) continue; // инстанс другого тенанта — не трогаем
      try {
        await evolution.logout(e.name);
        await evolution.deleteInstance(e.name);
        results.push({ name: e.name, ok: true });
      } catch (err) {
        results.push({ name: e.name, ok: false, error: (err as Error).message });
      }
    }
    const deleted = await prisma.instance.deleteMany({ where: { tenantId } });
    // Evolution fetchInstances eventually consistent: ждём пока реально пропадёт
    await new Promise(r => setTimeout(r, 1500));
    log.warn({ tenantId, evoCount: results.length, dbDeleted: deleted.count }, 'reset-all executed (scoped)');
    return { ok: true, evolutionCleaned: results, dbDeleted: deleted.count };
  });

  /** POST /admin/instances — создаёт инстанс. Если { number } — phone-pair, иначе QR. */
  app.post('/admin/instances', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const Body = z.object({
      instanceName: z.string()
        .min(2)
        .max(64)
        .transform(s => s.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, ''))
        .refine(s => /^[a-z0-9_]+$/.test(s) && s.length >= 2, { message: 'имя должно содержать минимум 2 буквенно-цифровых символа' }),
      number: z.string()
        .optional()
        .transform(s => s ? s.replace(/\D/g, '') : undefined)
        .refine(s => !s || (s.length >= 10 && s.length <= 15), { message: 'номер: 10-15 цифр' }),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
      return reply.code(400).send({ error: 'bad request', message: issues });
    }
    const { instanceName, number } = parsed.data;

    const existing = await prisma.instance.findUnique({ where: { instanceName } });
    if (existing) {
      if (existing.deletedAt) {
        return reply.code(409).send({
          error: 'soft_deleted',
          message: `Инстанс "${instanceName}" был удалён ${existing.deletedAt.toISOString().slice(0,19)}. Используй /restore или другое имя.`,
          id: existing.id,
          deletedAt: existing.deletedAt,
        });
      }
      return reply.code(409).send({ error: 'instance already exists', id: existing.id });
    }

    // Phone-pair того же номера плодит связанные устройства → device_removed. Перед новым pair
    // снимаем активные инстансы с этим номером (по всем тенантам).
    if (number) await unlinkActiveByPhone(number);

    const webhookUrl = webhookCallbackUrl(config.WEBHOOK_PUBLIC_URL);
    try {
      const result = await evolution.createInstance({ instanceName, webhookUrl, number });
      const inst = await prisma.instance.create({
        data: {
          // Legacy admin path — instances создаются под DEFAULT_TENANT_ID.
          // Phase 7 admin UI добавит tenant-selector + создание под конкретный tenant.
          tenantId: config.DEFAULT_TENANT_ID,
          instanceName,
          webhookUrl,
          status: 'connecting',
          qrCode: result.qrCode ?? null,
          qrCodeExpiresAt: result.qrCode ? new Date(Date.now() + 45_000) : null,
          pairingCode: result.pairingCode ?? null,
        },
      });
      log.info({ instanceName, hasQr: !!result.qrCode, hasPairCode: !!result.pairingCode }, 'instance created');
      return { instance: inst, qrCode: result.qrCode ?? null, pairingCode: result.pairingCode ?? null };
    } catch (e) {
      log.error({ err: (e as Error).message, instanceName }, 'create instance failed');
      return reply.code(500).send({ error: 'evolution create failed', message: (e as Error).message });
    }
  });

  /**
   * GET /admin/instances/:name/qr — освежить QR + pairing code.
   *
   * Семантика:
   * - Если у инстанса в DB есть phoneNumber и query.number не передан — используем сохранённый
   *   (это нужно чтобы Evolution генерил 8-символьный pair-code, а не только QR).
   * - Pair-code и QR валидны ~45 секунд после генерации.
   * - Rate-limit: WhatsApp/Evolution флудят-протекшен жёстко режут частые /instance/connect.
   *   Минимум 5 секунд между обновлениями этого инстанса. Иначе — 429.
   *   При нарушении user'а WhatsApp может забанить номер на pair на сутки.
   *
   * Сохранение в БД: НЕ fallback'имся на старые qrCode/pairingCode если Evolution
   * вернул undefined — это создаёт впечатление "код не обновился". Лучше очистить, чем
   * показать stale.
   */
  app.get('/admin/instances/:name/qr', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const name = (req.params as any).name as string;
    const queryNumber = (req.query as any).number as string | undefined;

    const inst = await prisma.instance.findUnique({ where: { instanceName: name } });
    if (!inst) return reply.code(404).send({ error: 'not found' });

    // Rate limit: 5 секунд между обновлениями.
    if (inst.qrCodeExpiresAt) {
      const lastGeneratedAt = inst.qrCodeExpiresAt.getTime() - 45_000;
      const sinceMs = Date.now() - lastGeneratedAt;
      if (sinceMs < 5000) {
        const retryAfterSec = Math.ceil((5000 - sinceMs) / 1000);
        return reply.code(429)
          .header('Retry-After', String(retryAfterSec))
          .send({
            error: 'rate_limit',
            message: `Подожди ${retryAfterSec}с перед следующим обновлением (защита от бана WhatsApp).`,
            retry_after_sec: retryAfterSec,
          });
      }
    }

    // Если number не передан явно — берём из инстанса (нужно для phone-pair режима).
    const number = queryNumber || inst.phoneNumber?.replace(/\D/g, '') || undefined;

    try {
      const r = await evolution.connect(name, number);
      await prisma.instance.update({
        where: { id: inst.id },
        data: {
          qrCode: r.qrCode ?? null,
          qrCodeExpiresAt: r.qrCode ? new Date(Date.now() + 45_000) : null,
          pairingCode: r.pairingCode ?? null,
        },
      });
      return { qrCode: r.qrCode ?? null, pairingCode: r.pairingCode ?? null };
    } catch (e) {
      return reply.code(500).send({ error: 'connect failed', message: (e as Error).message });
    }
  });

  /** Публичная self-service ссылка подключения (Wuzzup-стиль): клиент открывает → видит QR → сам сканирует.
   *  Токен keyed by instance.id (TTL 24ч, троттл QR на странице). Основной способ подключения. */
  app.get('/admin/instances/:name/connect-link', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const name = (req.params as any).name as string;
    const inst = await prisma.instance.findUnique({ where: { instanceName: name }, select: { id: true } });
    if (!inst) return reply.code(404).send({ error: 'not found' });
    const base = publicBase();
    return { connectUrl: `${base}/wa/connect/${makeConnectToken(inst.id)}` };
  });

  /** Logout инстанса: разрывает WhatsApp-сессию, инстанс остаётся → можно re-pair через /qr. */
  app.post('/admin/instances/:name/logout', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const name = (req.params as any).name as string;
    try {
      await evolution.logout(name);
    } catch (e) {
      log.warn({ err: (e as Error).message, name }, 'evolution logout returned error (continuing)');
    }
    const inst = await prisma.instance.findUnique({ where: { instanceName: name } });
    if (inst) {
      await prisma.instance.update({
        where: { id: inst.id },
        data: { status: 'disconnected', qrCode: null, qrCodeExpiresAt: null, pairingCode: null, phoneNumber: null },
      });
    }
    return { ok: true };
  });

  /**
   * DELETE /admin/instances/:name — SOFT-DELETE.
   *
   * Что делает:
   *   - Logout + deleteInstance в Evolution (живая сессия рвётся, файлы auth удаляются).
   *   - В нашей БД: ставит deletedAt = now, status = 'disconnected'. Conversations и Messages
   *     ОСТАЮТСЯ — атрибуция за прошлое сохраняется.
   *
   * Чтобы окончательно стереть всё (вместе с переписками) — POST /admin/instances/:name/purge.
   * Для orphan'ов (есть в Evolution, нет в нашей БД) — просто удаление в Evolution.
   */
  app.delete('/admin/instances/:name', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const name = (req.params as any).name as string;
    let evoDeleted = false, softDeleted = false, orphan = false;

    try {
      await evolution.logout(name);
      await evolution.deleteInstance(name);
      evoDeleted = true;
    } catch (e) {
      log.warn({ err: (e as Error).message, name }, 'evolution delete returned error (continuing)');
    }

    const inst = await prisma.instance.findUnique({ where: { instanceName: name } });
    if (inst) {
      const [convCount, msgCount] = await Promise.all([
        prisma.conversation.count({ where: { instanceId: inst.id } }),
        prisma.message.count({ where: { instanceId: inst.id } }),
      ]);
      await prisma.instance.update({
        where: { id: inst.id },
        data: {
          deletedAt: new Date(),
          status: 'disconnected',
          qrCode: null,
          qrCodeExpiresAt: null,
          pairingCode: null,
        },
      });
      softDeleted = true;
      log.info({ name, convCount, msgCount }, 'instance soft-deleted');
      return { ok: true, action: 'soft_delete', evoDeleted, softDeleted, preserved: { conversations: convCount, messages: msgCount } };
    } else {
      orphan = true;
      return { ok: true, action: 'orphan_cleanup', evoDeleted, orphan };
    }
  });

  /**
   * POST /admin/instances/:name/purge — HARD-DELETE.
   *
   * Физически удаляет инстанс + все его conversations + messages.
   * Требует явного флага confirm: true в body, иначе 400. Используется ТОЛЬКО когда
   * пользователь действительно хочет стереть архив (например, GDPR-запрос на удаление данных).
   *
   * Возвращает 409 если инстанс ещё не soft-deleted (нужно сначала DELETE его).
   */
  app.post('/admin/instances/:name/purge', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const name = (req.params as any).name as string;
    const Body = z.object({ confirm: z.literal(true) });
    const r = Body.safeParse(req.body);
    if (!r.success) {
      return reply.code(400).send({
        error: 'confirmation_required',
        message: 'Body должно быть {"confirm": true}. Это окончательное удаление переписок.',
      });
    }

    const inst = await prisma.instance.findUnique({ where: { instanceName: name } });
    if (!inst) return reply.code(404).send({ error: 'not found' });
    if (!inst.deletedAt) {
      return reply.code(409).send({
        error: 'not_soft_deleted',
        message: 'Сначала сделай DELETE (soft-delete), потом purge. Это защита от случайной потери данных.',
      });
    }

    // Транзакция: messages → conversations → instance
    const result = await prisma.$transaction(async tx => {
      const msgs = await tx.message.deleteMany({ where: { instanceId: inst.id } });
      const convs = await tx.conversation.deleteMany({ where: { instanceId: inst.id } });
      await tx.instance.delete({ where: { id: inst.id } });
      return { messages: msgs.count, conversations: convs.count };
    });

    log.warn({ name, ...result }, 'instance HARD-purged');
    return { ok: true, action: 'purged', removed: result };
  });

  /**
   * POST /admin/instances/:name/restore — отменить soft-delete (вернуть в активные).
   * Если у нас всё ещё есть auth-state в Evolution-volume — re-pair не нужен.
   * Если нет — после restore инстанс будет disconnected и потребует pair.
   */
  app.post('/admin/instances/:name/restore', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const name = (req.params as any).name as string;
    const inst = await prisma.instance.findUnique({ where: { instanceName: name } });
    if (!inst) return reply.code(404).send({ error: 'not found' });
    if (!inst.deletedAt) return reply.code(409).send({ error: 'not deleted', message: 'Инстанс не soft-deleted' });

    await prisma.instance.update({
      where: { id: inst.id },
      data: { deletedAt: null, status: 'disconnected' },
    });
    log.info({ name }, 'instance restored');
    return { ok: true };
  });

  // ─── Test injector: симулировать CTWA webhook без реальной рекламы ───
  /**
   * POST /admin/test/inject-ctwa
   * Body: { instanceName, phone, sourceAdId?, ctwaClid?, text?, fromMe? }
   * Синтезирует messages.upsert event с externalAdReply и прогоняет через webhook handler.
   */
  app.post('/admin/test/inject-ctwa', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const Body = z.object({
      instanceName: z.string().min(2),
      phone: z.string().min(7),
      sourceAdId: z.string().optional(),
      ctwaClid: z.string().optional(),
      text: z.string().default('Здравствуйте! Узнал о вас из рекламы.'),
      headline: z.string().default('Orbita — обучающие курсы'),
      body: z.string().default('Запишитесь на пробный урок'),
      fromMe: z.boolean().default(false),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) {
      const issues = r.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
      return reply.code(400).send({ error: 'bad request', message: issues });
    }
    const { instanceName, phone, sourceAdId, ctwaClid, text, headline, body, fromMe } = r.data;

    const inst = await prisma.instance.findUnique({ where: { instanceName } });
    if (!inst) return reply.code(404).send({ error: 'instance not found in DB' });

    const normPhone = normalizePhone(phone);
    if (!normPhone) return reply.code(400).send({ error: 'bad phone format' });
    const jid = normPhone.replace('+', '') + '@s.whatsapp.net';
    const messageId = 'TEST_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);

    // Собираем синтетический Evolution payload
    const externalAdReply = (sourceAdId || ctwaClid) ? {
      sourceId: sourceAdId,
      sourceType: 'ad',
      sourceUrl: 'https://fb.me/test',
      ctwaClid,
      title: headline,
      body,
    } : undefined;

    const messageBlock: any = { conversation: text };
    if (externalAdReply) {
      // CTWA может прийти в любом из этих путей; кладём в самый частый — extendedTextMessage.contextInfo
      messageBlock.extendedTextMessage = {
        text,
        contextInfo: { externalAdReply },
      };
      delete messageBlock.conversation;
    }

    const payload = {
      event: 'messages.upsert',
      instance: instanceName,
      data: {
        key: { id: messageId, remoteJid: jid, fromMe },
        message: messageBlock,
        messageTimestamp: Math.floor(Date.now() / 1000),
        pushName: 'Test Sender',
      },
    };

    log.info({ instanceName, phone: normPhone, sourceAdId, ctwaClid }, 'inject-ctwa');
    try {
      await handleEvent(payload);
      return { ok: true, messageId, jid, attribution: !!externalAdReply };
    } catch (e) {
      return reply.code(500).send({ error: 'handler failed', message: (e as Error).message });
    }
  });

  // ─── Conversations ───
  // По умолчанию показываем ВСЕ диалоги — и CTWA, и organic. Менеджер должен видеть
  // полную картину входящих в WhatsApp-инстансе, иначе непонятно куда делись лиды,
  // которые писали без клика по рекламе. ?ctwaOnly=1 — фильтр только по CTWA.
  app.get('/admin/conversations', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const limit = Math.min(parseInt((req.query as any).limit ?? '50', 10) || 50, 200);
    const ctwaOnly = String((req.query as any).ctwaOnly ?? '') === '1';
    const items = await prisma.conversation.findMany({
      take: limit,
      orderBy: { lastMessageAt: 'desc' },
      where: ctwaOnly ? { sourceAdId: { not: null } } : undefined,
      include: {
        instance: { select: { instanceName: true } },
        _count: { select: { messages: true } },
      },
    });
    return { conversations: items };
  });

  app.get('/admin/conversations/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as any).id as string;
    const conv = await prisma.conversation.findUnique({
      where: { id },
      include: {
        messages: { orderBy: { timestamp: 'asc' }, take: 200 },
        instance: { select: { instanceName: true, phoneNumber: true } },
      },
    });
    if (!conv) return reply.code(404).send({ error: 'not found' });
    return { conversation: conv };
  });

  /**
   * GET /admin/conversations/organic — список чатов БЕЗ CTWA-атрибуции (sourceAdId IS NULL).
   * Это или клиенты которые написали по сохранённому номеру (real organic), или баг WhatsApp/
   * парсера потерял referral. Менеджер вручную решает: оставить organic или назначить ad.
   */
  app.get('/admin/conversations/organic', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const limit = Math.min(parseInt((req.query as any).limit ?? '100', 10) || 100, 500);
    const items = await prisma.conversation.findMany({
      where: { sourceAdId: null },
      take: limit,
      orderBy: { firstMessageAt: 'desc' },
      include: {
        instance: { select: { instanceName: true } },
        _count: { select: { messages: true } },
      },
    });
    return { conversations: items };
  });

  /**
   * POST /admin/conversations/:id/attribute
   * Body: { ad_id: string }
   * Ручное присвоение CTWA-атрибуции для organic-чата. Микросервис резолвит ad_id через
   * ad_mappings/FB Graph и пишет sourceAdId/sourceAdName/sourceCampaignName в Conversation.
   * После этого conv появляется в дашборде в нужной кампании.
   */
  app.post('/admin/conversations/:id/attribute', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as any).id as string;
    const Body = z.object({ ad_id: z.string().min(1) });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'bad request', message: parsed.error.message });

    const conv = await prisma.conversation.findUnique({ where: { id }, select: { id: true, tenantId: true, sourceAdId: true, contactPhone: true } });
    if (!conv) return reply.code(404).send({ error: 'conversation not found' });
    if (conv.sourceAdId) return reply.code(409).send({ error: 'already attributed', sourceAdId: conv.sourceAdId });

    const { resolveAttribution } = await import('../services/attribution.ts');
    const att = await resolveAttribution(parsed.data.ad_id, conv.tenantId);
    if (!att.adName && !att.campaignName) {
      return reply.code(404).send({ error: 'ad_id не резолвится через FB Graph и не в ad_mappings', ad_id: parsed.data.ad_id });
    }

    await prisma.conversation.update({
      where: { id },
      data: {
        sourceAdId: parsed.data.ad_id,
        sourceAdSetId: att.adSetId,
        sourceCampaignId: att.campaignId,
        sourceCreativeId: att.creativeId,
        sourceAdName: att.adName,
        sourceAdSetName: att.adSetName,
        sourceCampaignName: att.campaignName,
        sourceCreativeName: att.creativeName,
        attributionType: 'manual',
      },
    });
    log.info({ convId: id, adId: parsed.data.ad_id, adName: att.adName, by: 'manual' }, 'manual attribution assigned');
    return { ok: true, ad_name: att.adName, campaign: att.campaignName };
  });

  /**
   * GET /admin/ads/known — список известных ads (из ad_mappings).
   * Используется в admin UI Organic-tab чтобы юзер выбрал ad из dropdown.
   */
  app.get('/admin/ads/known', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const items = await prisma.adMapping.findMany({
      orderBy: [{ campaignName: 'asc' }, { adSetName: 'asc' }, { adName: 'asc' }],
      select: { adId: true, adName: true, adSetName: true, campaignName: true },
    });
    return { ads: items };
  });

  // ─── EventLog (отладка вебхуков) ───
  app.get('/admin/events', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const limit = Math.min(parseInt((req.query as any).limit ?? '100', 10) || 100, 500);
    const items = await prisma.eventLog.findMany({ take: limit, orderBy: { createdAt: 'desc' } });
    return { events: items };
  });

  // ─── Unmatched amo-events (audit + ручной rematch) ───
  /**
   * GET /admin/unmatched?status=unresolved|resolved|all&limit=200
   * Список amo-событий, которые не сматчились с Conversation (или уже резолвлены — для аудита).
   */
  app.get('/admin/unmatched', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const q = req.query as any;
    const status = q.status === 'resolved' ? 'resolved' : q.status === 'all' ? 'all' : 'unresolved';
    const limit = Math.min(parseInt(q.limit ?? '200', 10) || 200, 1000);
    const where = status === 'unresolved' ? { resolvedAt: null }
                : status === 'resolved' ? { resolvedAt: { not: null } }
                : {};
    const [items, totalUnresolved, totalResolved] = await Promise.all([
      prisma.unmatchedAmoEvent.findMany({ where, take: limit, orderBy: { occurredAt: 'desc' } }),
      prisma.unmatchedAmoEvent.count({ where: { resolvedAt: null } }),
      prisma.unmatchedAmoEvent.count({ where: { resolvedAt: { not: null } } }),
    ]);
    return { items, stats: { unresolved: totalUnresolved, resolved: totalResolved } };
  });

  /**
   * POST /admin/unmatched/rematch
   * Body (опц.): { lead_id?: string }
   * Без lead_id — прогоняет все unresolved (до 1000 за раз). Возвращает { scanned, resolved }.
   */
  app.post('/admin/unmatched/rematch', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const Body = z.object({ lead_id: z.string().optional() });
    const parsed = Body.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'bad request' });

    // Проксируем во внутренний rematch — собираем events и применяем как в external.ts
    const where: any = parsed.data.lead_id
      ? { amoLeadId: parsed.data.lead_id }
      : { resolvedAt: null };
    const events = await prisma.unmatchedAmoEvent.findMany({
      where, take: 1000, orderBy: { occurredAt: 'asc' },
    });

    let resolved = 0;
    for (const ev of events) {
      // Найти Conversation ТОЛЬКО в рамках тенанта самого события (ev.tenantId), а не хардкод
      // DEFAULT_TENANT_ID: события собираются по всем тенантам, а матч по ctwaClid/contactPhone
      // без tenant-скоупа мог привязать продажу/квал одного тенанта к переписке ЧУЖОГО с тем же
      // телефоном/ctwaClid (RLS в admin-маршрутах не выставлен → без фильтра запрос кросс-тенантный).
      let conv = await prisma.conversation.findUnique({
        where: { tenantId_amoLeadId: { tenantId: ev.tenantId, amoLeadId: ev.amoLeadId } },
      });
      if (!conv && ev.ctwaClid) {
        conv = await prisma.conversation.findFirst({
          where: { tenantId: ev.tenantId, ctwaClid: ev.ctwaClid }, orderBy: { firstMessageAt: 'desc' },
        });
      }
      if (!conv && ev.contactPhone) {
        conv = await prisma.conversation.findFirst({
          where: { tenantId: ev.tenantId, contactPhone: ev.contactPhone }, orderBy: { firstMessageAt: 'desc' },
        });
      }
      if (!conv) continue;

      const updateData: any = {
        amoLeadId: ev.amoLeadId,
        amoPipelineId: ev.amoPipelineId ?? undefined,
        amoStatusId: ev.amoStatusId ?? undefined,
      };
      if (ev.isWon) {
        updateData.saleCompleted = true;
        updateData.saleAmount = ev.amount;
        updateData.saleCurrency = ev.currency;
        updateData.saleRecordedAt = ev.occurredAt;
      } else if (ev.isLost) {
        updateData.saleCompleted = false;
        updateData.saleAmount = null;
        updateData.saleRecordedAt = ev.occurredAt;
      }

      await prisma.conversation.update({ where: { id: conv.id }, data: updateData }).catch(() => {});
      await prisma.unmatchedAmoEvent.update({
        where: { id: ev.id },
        data: { resolvedAt: new Date(), resolvedConvId: conv.id, resolvedBy: 'manual' },
      });
      resolved++;
    }

    log.info({ scanned: events.length, resolved }, 'admin rematch');
    return { ok: true, scanned: events.length, resolved, still_unmatched: events.length - resolved };
  });

  /**
   * POST /admin/reattribute
   * Batch-перерезолв атрибуции для Conversation с sourceAdId но без sourceAdName.
   * Вызывается вручную из admin UI когда видны "дырки" (FB Graph был недоступен).
   * Лимит 200 за раз, чтобы не упереться в FB rate-limit. Если осталось — пользователь нажмёт ещё раз.
   */
  app.post('/admin/reattribute', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { resolveAttribution } = await import('../services/attribution.ts');
    const candidates = await prisma.conversation.findMany({
      where: {
        sourceAdId: { not: null },
        sourceAdName: null,
      },
      select: { id: true, tenantId: true, sourceAdId: true },
      take: 200,
      orderBy: { createdAt: 'desc' },
    });

    let resolved = 0;
    let stillNull = 0;
    for (const c of candidates) {
      if (!c.sourceAdId) continue;
      try {
        const att = await resolveAttribution(c.sourceAdId, c.tenantId);
        if (att.adName || att.campaignName) {
          await prisma.conversation.update({
            where: { id: c.id },
            data: {
              sourceAdName: att.adName,
              sourceAdSetId: att.adSetId,
              sourceAdSetName: att.adSetName,
              sourceCampaignId: att.campaignId,
              sourceCampaignName: att.campaignName,
              sourceCreativeId: att.creativeId,
              sourceCreativeName: att.creativeName,
            },
          });
          resolved++;
        } else {
          stillNull++;
        }
      } catch (e) {
        log.warn({ err: (e as Error).message, convId: c.id }, 'reattribute conv failed');
        stillNull++;
      }
    }

    log.info({ scanned: candidates.length, resolved, stillNull }, 'admin reattribute');
    return {
      ok: true,
      scanned: candidates.length,
      resolved,
      still_null: stillNull,
      hint: candidates.length === 200
        ? 'Возможно есть ещё — нажмите кнопку снова'
        : 'Все обработаны',
    };
  });

  // ─── Amo mapping (qualified-stage configurator) ───
  // GET /admin/amo/pipelines — тянет live данные из Amo (имена пайплайнов и статусов).
  // Используется UI чтобы показать чекбоксы.
  app.get('/admin/amo/pipelines', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    try {
      const pipelines = await fetchAmoPipelines();
      // Параллельно тянем сохранённую конфигурацию чтобы UI пометил чекбоксы.
      // Скоуп на легаси-тенанта: без where сюда попадали конфиги ВСЕХ тенантов, и Map по pipelineId
      // мог отдать легаси-админке чужие (в т.ч. строковые Bitrix) стадии.
      const saved = await prisma.amoPipelineConfig.findMany({ where: { tenantId: config.DEFAULT_TENANT_ID } });
      const savedMap = new Map(saved.map(s => [s.pipelineId, s.qualifiedStatusIds as number[]]));
      return {
        pipelines: pipelines.map(p => ({
          ...p,
          qualifiedStatusIds: savedMap.get(p.id) || [],
        })),
      };
    } catch (e) {
      const msg = (e as Error).message;
      const isAuthErr = msg.includes('401') || msg.includes('unauth');
      return reply.code(isAuthErr ? 401 : 502).send({
        error: isAuthErr ? 'amocrm_token_invalid' : 'amocrm_fetch_failed',
        message: msg,
      });
    }
  });

  // GET /admin/amo/config — текущий сохранённый mapping.
  app.get('/admin/amo/config', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    // Скоуп на легаси-тенанта — иначе легаси-админка показывает конфиги чужих клиентов.
    const items = await prisma.amoPipelineConfig.findMany({
      where: { tenantId: config.DEFAULT_TENANT_ID },
      orderBy: { pipelineId: 'asc' },
    });
    return { config: items };
  });

  // POST /admin/amo/config — сохранить mapping (upsert per pipeline).
  // Body: { items: [{ pipelineId, pipelineName, qualifiedStatusIds: [Int, ...],
  //                   wonStatusId: Int, lossStatusId: Int }] }
  // wonStatusId/lossStatusId UI отдаёт нам как auto-detected (type=1/2 в Amo).
  app.post('/admin/amo/config', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const Body = z.object({
      items: z.array(z.object({
        pipelineId: z.coerce.number().int(),
        pipelineName: z.string().min(1),
        qualifiedStatusIds: z.array(z.coerce.number().int()),
        wonStatusId: z.coerce.number().int().optional(),
        lossStatusId: z.coerce.number().int().optional(),
      })),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) {
      const issues = r.error.issues.slice(0, 5).map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
      return reply.code(400).send({ error: 'bad request', message: issues });
    }

    // Upsert all in transaction
    const tenantId = config.DEFAULT_TENANT_ID;
    await prisma.$transaction(r.data.items.map(it =>
      prisma.amoPipelineConfig.upsert({
        where: { tenantId_pipelineId: { tenantId, pipelineId: it.pipelineId } },
        create: {
          tenantId,
          pipelineId: it.pipelineId,
          pipelineName: it.pipelineName,
          qualifiedStatusIds: it.qualifiedStatusIds as any,
          wonStatusId: it.wonStatusId ?? null,
          lossStatusId: it.lossStatusId ?? null,
        },
        update: {
          pipelineName: it.pipelineName,
          qualifiedStatusIds: it.qualifiedStatusIds as any,
          wonStatusId: it.wonStatusId ?? null,
          lossStatusId: it.lossStatusId ?? null,
        },
      })
    ));
    log.info({ count: r.data.items.length }, 'amo pipeline config saved');
    return { ok: true, saved: r.data.items.length };
  });

  /**
   * POST /admin/amo/reconcile — ручной trigger reconcile-прогона из админ-UI.
   * Нужно когда менеджер видит свежий квал в Amo и хочет немедленно подтянуть его
   * в conversation, не дожидаясь часового cron'a.
   * Body: { lookback_minutes?: 15..1440 }
   */
  app.post('/admin/amo/reconcile', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const Body = z.object({
      lookback_minutes: z.coerce.number().int().min(15).max(1440).optional(),
    });
    const parsed = Body.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad request', message: parsed.error.message });
    }
    const { runReconcile } = await import('../jobs/amo-reconcile.ts');
    const result = await runReconcile({
      lookbackMinutes: parsed.data.lookback_minutes,
      trigger: 'manual',
    });
    log.info({ result }, 'admin reconcile triggered');
    return result;
  });

  // ─── Когорты воркшопа (группы / расписание / доходимость) ───

  /** GET /admin/groups — список когорт (свежие сверху). */
  app.get('/admin/groups', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const groups = await prisma.cohortGroup.findMany({
      orderBy: { cohortDate: 'desc' },
      include: { _count: { select: { posts: true, joins: true } } },
    });
    return { groups };
  });

  /** POST /admin/groups — создать когорту прямо сейчас (та же логика, что у cron'a). */
  app.post('/admin/groups', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    try {
      const group = await createCohortNow();
      log.info({ groupId: group.id, groupJid: group.groupJid }, 'cohort created via admin');
      return { ok: true, group };
    } catch (e) {
      log.error({ err: (e as Error).message }, 'admin create cohort failed');
      return reply.code(500).send({ error: 'create_cohort_failed', message: (e as Error).message });
    }
  });

  /**
   * PATCH /admin/groups/:id — обновить описание/аватар когорты в WhatsApp.
   * Body: { description?, imageUrl? } — хотя бы одно поле.
   */
  app.patch('/admin/groups/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as any).id as string;
    const Body = z.object({
      description: z.string().min(1).optional(),
      imageUrl: z.string().url().optional(),
    }).refine(b => b.description || b.imageUrl, { message: 'нужно description или imageUrl' });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', message: r.error.issues.map(i => i.message).join('; ') });

    const group = await prisma.cohortGroup.findUnique({ where: { id } });
    if (!group) return reply.code(404).send({ error: 'not found' });

    try {
      if (r.data.description) await evolution.updateGroupDescription(group.instanceName, group.groupJid, r.data.description);
      if (r.data.imageUrl) await evolution.updateGroupPicture(group.instanceName, group.groupJid, r.data.imageUrl);
    } catch (e) {
      return reply.code(502).send({ error: 'evolution_update_failed', message: (e as Error).message });
    }
    log.info({ groupId: id, fields: Object.keys(r.data) }, 'cohort group updated via admin');
    return { ok: true };
  });

  /** GET /admin/schedule — посты текущей активной когорты (последняя по дате). */
  app.get('/admin/schedule', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const group = await prisma.cohortGroup.findFirst({
      where: { status: 'active' },
      orderBy: { cohortDate: 'desc' },
    });
    if (!group) return { group: null, posts: [] };
    const posts = await prisma.scheduledPost.findMany({
      where: { cohortGroupId: group.id },
      orderBy: { deadlineAt: 'asc' },
    });
    return { group, posts };
  });

  /**
   * GET /admin/dohodimost — доходимость: зарегано за сутки vs вступило в группу.
   * registered — регистрации за последние 24ч (Supabase). joined — записи GroupJoin
   * текущей активной когорты. notJoined — registered − joined (минимум 0).
   */
  app.get('/admin/dohodimost', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const group = await prisma.cohortGroup.findFirst({
      where: { status: 'active' },
      orderBy: { cohortDate: 'desc' },
    });
    const registrations = await listRecentRegistrations(24 * 60);
    const registered = registrations.length;
    const joined = group
      ? await prisma.groupJoin.count({ where: { groupJid: group.groupJid } })
      : 0;
    const notJoined = Math.max(registered - joined, 0);
    return {
      group: group ? { id: group.id, name: group.name, groupJid: group.groupJid } : null,
      counts: { registered, joined, notJoined },
    };
  });
}
