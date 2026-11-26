// Webhook handler — то, что Evolution API дёргает на каждое событие.
// Отвечает 200 максимально быстро, всю обработку делает дальше.

import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { parseMessageUpsert, type ParsedMessage } from '../services/webhook-parser.ts';
import { resolveAttribution } from '../services/attribution.ts';
import { mapState, classifyDisconnect } from '../services/evolution-client.ts';
import { jidToPhone, isGroupJid, maskPhone } from '../lib/phone.ts';
import { findRegistrationByPhone } from '../services/registrations.ts';
import { config, publicBase } from '../lib/config.ts';
import { makeConnectToken } from '../lib/connect-token.ts';
import { notifyAllSubscribers, isTelegramConfigured } from '../services/telegram.ts';

const log = logger.child({ component: 'webhook' });

/**
 * SEC: Evolution-протокол не подписывает вебхуки — единственная защита пути была 403 от Caddy
 * (/webhook* закрыт снаружи), внутри docker-сети путь открыт любому контейнеру: фейковое
 * messages.upsert пишет сообщения/атрибуцию, qrcode.updated подменяет QR на странице подключения.
 * WEBHOOK_SECRET (shadow-mode): не задан → принимаем всё (прежнее поведение, выкат безопасен);
 * задан → принимаем только секрет в пути (/webhook/<secret>, /webhook/<event>/<secret>) или в
 * заголовке x-webhook-secret. Сравнение в постоянное время.
 */
export function webhookCallbackUrl(base: string): string {
  return config.WEBHOOK_SECRET ? `${base}/webhook/${config.WEBHOOK_SECRET}` : `${base}/webhook`;
}

function webhookSecretOk(req: any): boolean {
  if (!config.WEBHOOK_SECRET) return true; // shadow-mode: env не задан — поведение как раньше
  const eq = (a: string, b: string) => {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  };
  const seg = (req.url || '').split('?')[0].split('/').filter(Boolean);
  if ((seg.length === 2 || seg.length === 3) && seg[0] === 'webhook'
    && eq(seg[seg.length - 1], config.WEBHOOK_SECRET)) return true;
  const h = req.headers['x-webhook-secret'];
  return typeof h === 'string' && eq(h, config.WEBHOOK_SECRET);
}

export async function registerWebhook(app: FastifyInstance) {
  // Evolution может слать как на /webhook так и на /webhook/{event} в зависимости от настроек.
  // /webhook/* — для формы /webhook/<event>/<secret> (секрет в пути, см. webhookSecretOk).
  // Rate-limit: 1000 events / 60 секунд / IP — Evolution в норме шлёт <50/мин, защищаемся от чужих
  const wopts = { config: { rateLimit: { max: 1000, timeWindow: '1 minute' } } };
  app.post('/webhook', wopts, async (req, reply) => {
    if (!webhookSecretOk(req)) return reply.code(401).send({ error: 'unauthorized' });
    handleEvent(req.body).catch(e => log.error({ err: e.message, stack: e.stack }, 'webhook handler crashed'));
    return reply.code(200).send({ ok: true });
  });
  app.post('/webhook/:event', wopts, async (req, reply) => {
    if (!webhookSecretOk(req)) return reply.code(401).send({ error: 'unauthorized' });
    handleEvent(req.body).catch(e => log.error({ err: e.message }, 'webhook handler crashed'));
    return reply.code(200).send({ ok: true });
  });
  app.post('/webhook/*', wopts, async (req, reply) => {
    if (!webhookSecretOk(req)) return reply.code(401).send({ error: 'unauthorized' });
    handleEvent(req.body).catch(e => log.error({ err: e.message }, 'webhook handler crashed'));
    return reply.code(200).send({ ok: true });
  });
}

export async function handleEvent(payload: any): Promise<void> {
  if (!payload) return;
  const event = String(payload.event ?? '').toLowerCase();
  const instanceName = payload.instance ?? payload.instanceName;

  // Пишем raw payload в EventLog для отладки — fire-and-forget через setImmediate
  // чтобы лаги БД не блокировали hot-path обработки webhook'а. Если БД лагает,
  // await pool.acquire может задержать обработку на секунды.
  setImmediate(() => {
    prisma.eventLog.create({
      data: { level: 'info', event: event || 'unknown', payload: payload as any },
    }).catch((e) => { log.debug({ err: (e as Error).message }, 'event log write failed'); });
  });

  if (!instanceName) {
    log.warn({ event, keys: Object.keys(payload) }, 'event without instance');
    return;
  }

  // Найдём наш инстанс. Если нет — это чужой webhook (другой потребитель Evolution на этом же URL),
  // тихо игнорируем.
  const instance = await prisma.instance.findUnique({
    where: { instanceName },
    include: { tenant: true },
  });
  if (!instance) {
    log.debug({ event, instanceName }, 'event for unknown instance, ignoring');
    return;
  }
  // Tenant soft-deleted или paused — webhook'и тихо отбрасываем, не пишем в БД.
  // Иначе после soft-delete клиента микросервис продолжал бы накапливать его данные.
  if (instance.tenant.deletedAt || !instance.tenant.active) {
    log.debug(
      { event, instanceName, tenantId: instance.tenantId, paused: !instance.tenant.active, deleted: !!instance.tenant.deletedAt },
      'event for inactive tenant, dropping',
    );
    return;
  }

  switch (event) {
    case 'connection.update':
      return handleConnectionUpdate(instance.id, payload.data ?? payload);
    case 'qrcode.updated':
      return handleQrUpdate(instance.id, payload.data ?? payload);
    case 'messages.upsert':
      return handleMessagesUpsert(instance.id, instance.tenantId, payload.data ?? payload);
    case 'messages.update':
      // обновление статуса (delivered/read) — пока просто логируем, можем расширить позже
      return;
    case 'group-participants.update':
      return handleGroupParticipantsUpdate(payload.data ?? payload);
    case 'send.message':
      return; // outbound подтверждение
    default:
      log.debug({ event }, 'unhandled event');
  }
}

async function handleConnectionUpdate(instanceId: string, data: any): Promise<void> {
  const state = data?.state ?? data?.instance?.state ?? data?.connectionStatus;
  let status: string = mapState(state); // расширяем: добавляем 'needs_qr' (в БД status — String)
  const wid = data?.wuid ?? data?.instance?.wuid ?? data?.ownerJid ?? data?.instance?.owner;
  const phone = jidToPhone(wid);

  // Читаем причину обрыва: unrecoverable (device_removed/loggedOut) → нужен НОВЫЙ QR (status=needs_qr,
  // watchdog не рестартит впустую, оператор получает ссылку); recoverable → оставляем disconnected,
  // watchdog поднимет рестартом (auth-state цел). См. classifyDisconnect + evolution-monitor (P0.2).
  let disconnectKind: string | null = null;
  if (status === 'disconnected') {
    disconnectKind = classifyDisconnect(data);
    if (disconnectKind === 'unrecoverable') status = 'needs_qr';
  }
  log.info({ instanceId, state, status, phone: maskPhone(phone), disconnectKind }, 'connection.update');

  const inst = await prisma.instance.update({
    where: { id: instanceId },
    data: {
      status,
      phoneNumber: phone ?? undefined,
      lastConnectedAt: status === 'connected' ? new Date() : undefined,
      qrCode: status === 'connected' ? null : undefined,
      pairingCode: status === 'connected' ? null : undefined,
    },
  });

  // Невосстановимый обрыв — немедленный алёрт СО ССЫЛКОЙ на переподключение (не ждём watchdog).
  if (status === 'needs_qr' && isTelegramConfigured()) {
    const base = publicBase();
    const link = `${base}/wa/connect/${makeConnectToken(inst.id)}`;
    await notifyAllSubscribers(
      `🔴 <b>WhatsApp отвалился — нужен новый QR</b>\nИнстанс <code>${inst.instanceName}</code>${inst.phoneNumber ? ' · ' + inst.phoneNumber : ''}\nПривязка слетела (${disconnectKind}) — restart НЕ поможет. Отправьте клиенту ссылку для переподключения:\n${link}`,
      { parse_mode: 'HTML' },
    ).catch((e) => log.warn({ err: (e as Error).message }, 'disconnect alert failed'));
  }
}

async function handleQrUpdate(instanceId: string, data: any): Promise<void> {
  const b64 = data?.qrcode?.base64 ?? data?.base64 ?? data?.qrcode;
  if (!b64) return;
  const qrCode = b64.startsWith('data:') ? b64 : `data:image/png;base64,${b64}`;
  await prisma.instance.update({
    where: { id: instanceId },
    data: {
      qrCode,
      qrCodeExpiresAt: new Date(Date.now() + 45_000),
      status: 'connecting',
    },
  });
  log.info({ instanceId }, 'qr updated');
}

/**
 * GROUP_PARTICIPANTS_UPDATE: при action 'add' фиксируем вступление участников в группу
 * когорты. На каждого participant — upsert GroupJoin (по @@unique groupJid+phone) и попытка
 * сматчить телефон с регистрацией воркшопа (findRegistrationByPhone → matched).
 * Если группа не наша когорта (нет CohortGroup с этим groupJid) — cohortGroupId остаётся null.
 */
async function handleGroupParticipantsUpdate(data: any): Promise<void> {
  if (String(data?.action ?? '').toLowerCase() !== 'add') return;
  const groupJid = data?.id ?? data?.groupJid ?? data?.remoteJid;
  const participants: string[] = Array.isArray(data?.participants) ? data.participants : [];
  if (!groupJid || participants.length === 0) return;

  const cohort = await prisma.cohortGroup.findUnique({ where: { groupJid } });

  for (const p of participants) {
    const phone = jidToPhone(p) ?? String(p).split('@')[0].replace(/\D/g, '');
    if (!phone) continue;
    const reg = await findRegistrationByPhone(phone);
    await prisma.groupJoin.upsert({
      where: { groupJid_phone: { groupJid, phone } },
      create: { cohortGroupId: cohort?.id ?? null, groupJid, phone, matched: reg.found },
      update: { matched: reg.found, cohortGroupId: cohort?.id ?? undefined },
    }).catch(e => log.warn({ err: e.message, groupJid, phone: maskPhone(phone) }, 'groupJoin upsert failed'));
  }
  log.info({ groupJid, added: participants.length, cohort: !!cohort }, 'group participants added');
}

// Один повтор conversation.upsert при гонке уникального ключа (P2002). Второй upsert
// попадёт в update-ветку — диалог не теряется. Прочие ошибки пробрасываем.
async function upsertConversationWithRetry(
  args: Parameters<typeof prisma.conversation.upsert>[0],
  chatId: string,
) {
  try {
    return await prisma.conversation.upsert(args);
  } catch (e) {
    if ((e as { code?: string })?.code === 'P2002') {
      log.warn({ chatId }, 'conversation.upsert P2002 race — повтор');
      return await prisma.conversation.upsert(args);
    }
    throw e;
  }
}

async function handleMessagesUpsert(instanceId: string, tenantId: string, data: any): Promise<void> {
  const parsed = parseMessageUpsert(data);
  if (!parsed) return;
  return ingestParsed(instanceId, tenantId, parsed);
}

/**
 * Запись одного разобранного сообщения: переписка (first-touch атрибуция, ctwa_clid, TTFR), само сообщение
 * (дубль по messageId игнорируется), rematch amo-событий. Общая для Evolution (messages.upsert) и WhatsApp
 * Cloud API (handlers/wa-cloud.ts) — одна реализация атрибуции на оба провайдера.
 */
export async function ingestParsed(instanceId: string, tenantId: string, parsed: ParsedMessage): Promise<void> {

  // Жёсткий блокатор: групповые/broadcast/newsletter сообщения не пишем в БД.
  // Дашборд работает только с 1-to-1 клиентскими диалогами.
  if (isGroupJid(parsed.remoteJid) || isGroupJid(parsed.remoteJidAlt)) {
    log.debug({ remoteJid: parsed.remoteJid }, 'group/broadcast message ignored');
    return;
  }

  const phone = jidToPhone(parsed.remoteJid) ?? jidToPhone(parsed.remoteJidAlt);

  // 1) Найти или создать Conversation.
  // Ретрай на P2002: два конкурентных сообщения одного НОВОГО чата — оба upsert'а видят
  // "строки нет" → оба идут в create → второй падает уникальным ключом. Повтор попадает
  // в update-ветку (строку уже создал конкурент) → диалог/атрибуция не теряются.
  const convArgs = {
    where: { instanceId_chatId: { instanceId, chatId: parsed.remoteJid } },
    create: {
      tenantId,
      instanceId,
      chatId: parsed.remoteJid,
      // Имя контакта — ТОЛЬКО из входящих: pushName исходящего сообщения = имя оператора/
      // школы (напр. «Мирай Қазақ Жапон Мектебі»), а НЕ клиента. Если школа пишет первой —
      // оставляем null, имя подтянется из первого ответа клиента (update ниже).
      contactName: parsed.fromMe ? null : (parsed.pushName ?? null),
      contactPhone: phone ?? null,
      contactPushName: parsed.fromMe ? null : (parsed.pushName ?? null),
      firstMessageAt: parsed.timestamp,
      lastMessageAt: parsed.timestamp,
      messagesCount: 1,
    },
    update: {
      lastMessageAt: parsed.timestamp,
      messagesCount: { increment: 1 },
      contactPhone: phone ?? undefined,
      // Имя чиним/ставим только из входящих (fromMe=оператор). Перезаписываем именем клиента.
      ...((!parsed.fromMe && parsed.pushName) ? { contactName: parsed.pushName, contactPushName: parsed.pushName } : {}),
    },
  };
  const conv = await upsertConversationWithRetry(convArgs, parsed.remoteJid);

  // 2) Если в сообщении есть referral — резолвим атрибуцию и обогащаем conversation
  // FIRST-TOUCH semantics: пишем sourceAdId ТОЛЬКО при первом касании (когда conv.sourceAdId == null).
  // Если клиент позже кликнул другой ad и снова написал в тот же чат — старая атрибуция остаётся
  // (классическая first-touch модель в маркетинге). Метаданные FB (имена) обновляем всегда — они
  // могут устареть из-за переименования ad'а.
  if (parsed.referral?.sourceId) {
    const adId = parsed.referral.sourceId;
    const att = await resolveAttribution(adId, tenantId);

    if (!conv.sourceAdId) {
      // Первое касание — пишем всё
      log.info({ conversationId: conv.id, adId, source: att.source, campaign: att.campaignName, touch: 'first' }, 'attribution resolved');
      await prisma.conversation.update({
        where: { id: conv.id },
        data: {
          sourceAdId: adId,
          sourceAdSetId: att.adSetId,
          sourceCampaignId: att.campaignId,
          sourceCreativeId: att.creativeId,
          sourceAdName: att.adName,
          sourceAdSetName: att.adSetName,
          sourceCampaignName: att.campaignName,
          sourceCreativeName: att.creativeName,
          ctwaClid: parsed.referral.ctwaClid ?? undefined,
          attributionType: 'ad',
          referralData: parsed.referral.raw as any,
        },
      });
    } else if (conv.sourceAdId === adId) {
      // То же касание — обновляем имена (могло переименоваться в FB)
      log.debug({ conversationId: conv.id, adId, touch: 'same' }, 'attribution refresh');
      await prisma.conversation.update({
        where: { id: conv.id },
        data: {
          sourceAdName: att.adName ?? undefined,
          sourceAdSetName: att.adSetName ?? undefined,
          sourceCampaignName: att.campaignName ?? undefined,
          sourceCreativeName: att.creativeName ?? undefined,
        },
      });
    } else {
      // Новое касание (другой ad) — НЕ перезаписываем, сохраняем first-touch
      log.info({ conversationId: conv.id, firstAdId: conv.sourceAdId, secondAdId: adId, touch: 'second_ignored' }, 'second touch ignored (first-touch policy)');
    }
  }

  // ctwa_clid — ключ матчинга Amo-событий. Пишем ДАЖЕ без sourceId (referral мог прийти
  // только с ctwa_clid, C2) и добираем, если на первом сообщении его не было (C3).
  // Атомарно через WHERE ctwaClid=null: идемпотентно, first-touch не перезатирается.
  if (parsed.referral?.ctwaClid) {
    await prisma.conversation.updateMany({
      where: { id: conv.id, ctwaClid: null },
      data: { ctwaClid: parsed.referral.ctwaClid },
    }).catch((e) => log.warn({ conversationId: conv.id, err: (e as Error).message }, 'ctwaClid backfill from webhook failed'));
  }

  // 3) TTFR — фиксируем первый ответ оператора. ВАЖНО: оператор должен ответить ПОСЛЕ
  // клиента (parsed.timestamp > conv.firstMessageAt), иначе для cold-outreach
  // (когда менеджер пишет первым) TTFR будет negative — бессмысленно.
  if (
    parsed.fromMe
    && !conv.firstResponseAt
    && conv.firstMessageAt
    && parsed.timestamp.getTime() > conv.firstMessageAt.getTime()
  ) {
    await prisma.conversation.update({
      where: { id: conv.id },
      data: { firstResponseAt: parsed.timestamp },
    });
  }

  // 4) Сохраняем само сообщение
  await prisma.message.upsert({
    where: { messageId: parsed.messageId },
    create: {
      tenantId,
      messageId: parsed.messageId,
      instanceId,
      conversationId: conv.id,
      fromMe: parsed.fromMe,
      type: parsed.type,
      text: parsed.text,
      mediaUrl: parsed.mediaUrl,
      pushName: parsed.pushName,
      sourceAdId: parsed.referral?.sourceId,
      sourceUrl: parsed.referral?.sourceUrl,
      ctwaClid: parsed.referral?.ctwaClid,
      referralData: parsed.referral?.raw as any,
      timestamp: parsed.timestamp,
    },
    update: {}, // дубль игнорим
  }).catch(e => {
    if (!String(e?.message ?? '').includes('Unique constraint')) log.warn({ err: e.message }, 'message upsert failed');
  });

  // 5) Auto-rematch: ищем "осиротевшие" amo-события с этим phone/ctwa_clid и применяем к conv.
  // Не блокируем главный поток — fire-and-forget с safe-error.
  rematchUnresolvedFor(tenantId, conv.id, phone, parsed.referral?.ctwaClid).catch(e =>
    log.warn({ err: e.message, convId: conv.id }, 'rematch failed')
  );

  // 6) Привязать amo_lead_id если ещё не привязан и это первое сообщение клиента.
  // Это даст дашборду "Лиды Amo" сразу после первого WA-сообщения, не дожидаясь
  // когда менеджер двинет лид по статусам и hourly reverse-reconcile подхватит.
  // Делаем только при first-time creation conv (messagesCount=1 после upsert) и есть phone.
  // Легаси-линковка через ГЛОБАЛЬНЫЙ amo (config.AMOCRM_*) — только для легаси-тенанта
  // (DEFAULT_TENANT_ID). Мультитенантные клиенты линкуются своим per-tenant reconcile:
  // иначе первое сообщение любого клиента ищет лид в ЧУЖОМ (Orbita) amo, линкует чужой лид,
  // да ещё мимо throttle (риск 403-бана).
  if (!parsed.fromMe && !conv.amoLeadId && phone && conv.messagesCount === 1 && tenantId === config.DEFAULT_TENANT_ID) {
    linkAmoLeadByPhone(conv.id, phone).catch(e =>
      log.warn({ err: e.message, convId: conv.id }, 'amo lead link on create failed')
    );
  }
}

/**
 * Один Amo /v4/contacts?query={phone} → берём первый найденный lead → пишем
 * amoLeadId/amoPipelineId/amoStatusId в conv. Fire-and-forget из webhook handler.
 * Идемпотентно: только если amoLeadId ещё null.
 */
async function linkAmoLeadByPhone(convId: string, phone: string): Promise<void> {
  const { findAmoLeadsByPhone } = await import('../services/amocrm-leads-fetcher.ts');
  const leads = await findAmoLeadsByPhone(phone);
  if (!leads.length) return;
  // Берём самый свежий lead (max created_at)
  const newest = leads.sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0];
  await prisma.conversation.update({
    where: { id: convId },
    data: {
      amoLeadId: String(newest.id),
      amoPipelineId: newest.pipeline_id,
      amoStatusId: newest.status_id,
    },
  }).catch(e => {
    if (!String(e?.message ?? '').includes('Unique constraint')) {
      log.warn({ err: e.message, convId, leadId: newest.id }, 'amo link update failed');
    }
  });
  log.info({ convId, phone: maskPhone(phone), leadId: newest.id, pipeline: newest.pipeline_id, status: newest.status_id }, 'amo lead linked on first message');
}

/**
 * Поиск unresolved amo-событий по phone или ctwa_clid и применение их к conv.
 * Помечаем event как resolved (resolvedAt + resolvedConvId + resolvedBy).
 * НЕ удаляем — нужен audit trail.
 */
async function rematchUnresolvedFor(tenantId: string, convId: string, phone: string | null, ctwaClid: string | null | undefined): Promise<void> {
  if (!phone && !ctwaClid) return;

  // Ищем unresolved события ЭТОГО ТЕНАНТА с этим phone ИЛИ ctwa_clid. Фильтр по tenantId
  // обязателен: без него событие одного клиента прилетает в переписку другого (кросс-тенант).
  const conditions: any[] = [];
  if (phone) conditions.push({ contactPhone: phone });
  if (ctwaClid) conditions.push({ ctwaClid });
  const events = await prisma.unmatchedAmoEvent.findMany({
    where: { tenantId, resolvedAt: null, OR: conditions },
    orderBy: { occurredAt: 'asc' },
  });
  if (events.length === 0) return;

  log.info({ convId, phone: maskPhone(phone), ctwaClid, count: events.length }, 'rematch: applying unresolved amo events');

  // Применяем каждое событие к Conversation в порядке occurredAt asc.
  // qualifiedAt — first-time only: ставим только если ещё null, иначе обновляем только status_id.
  // saleCompleted — последний по occurredAt побеждает (won/lost).
  let convQualifiedAt: Date | null = null; // отслеживаем локально чтобы first-event выиграл
  for (const ev of events) {
    const matchedBy = (ctwaClid && ev.ctwaClid === ctwaClid) ? 'auto_ctwa' : 'auto_phone';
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
    if (ev.isQualified) {
      // Если в этой conv ещё нет qualifiedAt — ставим (берётся самое раннее occurredAt из events).
      // Дополнительно проверяем БД на случай другой parallel-conv с тем же phone.
      if (!convQualifiedAt) {
        const fresh = await prisma.conversation.findUnique({
          where: { id: convId }, select: { qualifiedAt: true },
        });
        if (!fresh?.qualifiedAt) {
          updateData.qualifiedAt = ev.occurredAt;
          updateData.qualifiedBy = matchedBy;
          convQualifiedAt = ev.occurredAt;
        }
      }
      if (ev.qualifiedAmoStatusId) updateData.qualifiedAmoStatusId = ev.qualifiedAmoStatusId;
    }

    await prisma.conversation.update({ where: { id: convId }, data: updateData }).catch(e => {
      // Если amoLeadId уже занят другой Conversation — фолбэк без него
      if (String(e?.message ?? '').includes('Unique constraint')) {
        delete updateData.amoLeadId;
        return prisma.conversation.update({ where: { id: convId }, data: updateData });
      }
      throw e;
    });

    await prisma.unmatchedAmoEvent.update({
      where: { id: ev.id },
      data: { resolvedAt: new Date(), resolvedConvId: convId, resolvedBy: matchedBy },
    });
  }
}
