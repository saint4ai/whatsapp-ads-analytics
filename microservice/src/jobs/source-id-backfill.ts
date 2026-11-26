// Hourly cron: scan conversations без sourceAdId за последние N дней, ищет в event_log
// первое incoming сообщение от этого jid с externalAdReply и проставляет attribution.
//
// Зачем: webhook-парсер обрабатывает messages.upsert как только он приходит. Если
// парсер по какой-то причине пропустил referral (например мы догнали баг старой версии
// после деплоя нового парсера, или Evolution на момент сообщения вернул неполный payload
// и потом обогатил — наблюдалось), conv остаётся с sourceAdId=null. Этот cron перепроверяет.
//
// Идемпотентно: пишем sourceAdId только если он null. Не перезаписываем уже существующие.
//
// Защита от False positive: только первое incoming сообщение клиента (fromMe=false), только
// если в data.contextInfo.externalAdReply.sourceId или message.contextInfo.externalAdReply.sourceId
// есть конкретный ad_id. Не берём из forwarded или quoted сообщений.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'source-id-backfill' });

const CHECK_INTERVAL_MS = 60 * 60 * 1000;          // раз в час
const FIRST_CHECK_DELAY_MS = 3 * 60 * 1000;        // первый прогон через 3 минуты после старта
const LOOKBACK_DAYS = 90;                          // 90 дней под 3-месячный анализ окупаемости
const MAX_PER_RUN = 200;                           // лимит на cron-прогон чтобы не упереться

let timer: NodeJS.Timeout | null = null;

interface BackfillResult {
  scanned: number;
  attributed: number;
  stillNull: number;
}

export async function runSourceIdBackfill(): Promise<BackfillResult> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const candidates = await prisma.conversation.findMany({
    where: {
      sourceAdId: null,
      firstMessageAt: { gte: since },
    },
    select: { id: true, tenantId: true, chatId: true, contactPhone: true, firstMessageAt: true, instance: { select: { instanceName: true } } },
    orderBy: { firstMessageAt: 'desc' },
    take: MAX_PER_RUN,
  });

  if (candidates.length === 0) {
    return { scanned: 0, attributed: 0, stillNull: 0 };
  }

  const { resolveAttribution } = await import('../services/attribution.ts');
  let attributed = 0;
  let stillNull = 0;

  for (const c of candidates) {
    // ИЗОЛЯЦИЯ ТЕНАНТА: матчим event_log ТОЛЬКО по инстансу этой переписки (payload->>'instance').
    // chatId (=remoteJid телефона) уникален лишь в паре (instanceId, chatId), а event_log — общий
    // на всех тенантов и без RLS в кроне. Без instance-скоупа один и тот же телефон, писавший двум
    // тенантам на разные инстансы, мог получить sourceAdId из чужого event_log → чужая атрибуция.
    const instanceName = c.instance?.instanceName;
    if (!instanceName) { stillNull++; continue; }
    // Раз conv мог давно появиться, ищем в event_log первое incoming с externalAdReply.
    // Используем raw SQL: jsonb-фильтрация по нескольким путям сразу. Берём только сообщения
    // от конкретного remoteJid и с fromMe=false. Хитро: оба варианта (data.contextInfo +
    // message.contextInfo + extendedTextMessage.contextInfo) проверяем coalesce-ом.
    // Защита от forwarded-injection: исключаем сообщения с quotedMessage —
    // в них externalAdReply относится к чужой переписке (клиент переслал нам какой-то
    // другой CTWA-баннер), запись чужого sourceId в наш conv нельзя.
    const rows = await prisma.$queryRaw<Array<{ source_id: string | null; ctwa_clid: string | null; raw: any }>>`
      SELECT
        COALESCE(
          payload->'data'->'contextInfo'->'externalAdReply'->>'sourceId',
          payload->'data'->'message'->'contextInfo'->'externalAdReply'->>'sourceId',
          payload->'data'->'message'->'extendedTextMessage'->'contextInfo'->'externalAdReply'->>'sourceId'
        ) AS source_id,
        COALESCE(
          payload->'data'->'contextInfo'->'externalAdReply'->>'ctwaClid',
          payload->'data'->'message'->'contextInfo'->'externalAdReply'->>'ctwaClid',
          payload->'data'->'message'->'extendedTextMessage'->'contextInfo'->'externalAdReply'->>'ctwaClid'
        ) AS ctwa_clid,
        COALESCE(
          (payload->'data'->'contextInfo'->'externalAdReply')::jsonb,
          (payload->'data'->'message'->'contextInfo'->'externalAdReply')::jsonb,
          (payload->'data'->'message'->'extendedTextMessage'->'contextInfo'->'externalAdReply')::jsonb
        ) - 'thumbnail' AS raw
      FROM event_log
      WHERE event = 'messages.upsert'
        AND payload->>'instance' = ${instanceName}
        AND payload->'data'->'key'->>'remoteJid' = ${c.chatId}
        AND payload->'data'->'key'->>'fromMe' = 'false'
        AND (
          payload->'data'->'contextInfo'->'externalAdReply' IS NOT NULL
          OR payload->'data'->'message'->'contextInfo'->'externalAdReply' IS NOT NULL
          OR payload->'data'->'message'->'extendedTextMessage'->'contextInfo'->'externalAdReply' IS NOT NULL
        )
        AND payload->'data'->'message'->'contextInfo'->'quotedMessage' IS NULL
        AND payload->'data'->'message'->'extendedTextMessage'->'contextInfo'->'quotedMessage' IS NULL
        AND payload->'data'->'contextInfo'->'quotedMessage' IS NULL
      ORDER BY created_at ASC
      LIMIT 1
    `;

    // Дополнительная валидация sourceId: должен быть FB Ad ID (14-20 цифр).
    // Защита если в payload остался невалидный или испорченный source_id.
    const FB_AD_ID_REGEX = /^\d{14,20}$/;
    if (rows.length === 0 || !rows[0].source_id || !FB_AD_ID_REGEX.test(rows[0].source_id)) {
      stillNull++;
      continue;
    }

    const adId = rows[0].source_id;
    const ctwaClid = rows[0].ctwa_clid || undefined;
    const raw = rows[0].raw;

    try {
      const att = await resolveAttribution(adId, c.tenantId);
      await prisma.conversation.update({
        where: { id: c.id },
        data: {
          sourceAdId: adId,
          sourceAdSetId: att.adSetId,
          sourceCampaignId: att.campaignId,
          sourceCreativeId: att.creativeId,
          sourceAdName: att.adName,
          sourceAdSetName: att.adSetName,
          sourceCampaignName: att.campaignName,
          sourceCreativeName: att.creativeName,
          ctwaClid: ctwaClid,
          attributionType: 'ad',
          referralData: raw,
        },
      });
      attributed++;
      log.info({
        convId: c.id, phone: c.contactPhone, adId,
        adName: att.adName, campaign: att.campaignName,
      }, 'source_id backfilled from event_log');
    } catch (e: any) {
      stillNull++;
      log.warn({ convId: c.id, adId, err: e.message }, 'backfill update failed');
    }
  }

  return { scanned: candidates.length, attributed, stillNull };
}

/**
 * Fallback по истории телефона (first-touch): диалог без атрибуции (sourceAdId=null,
 * ctwaClid=null), но у номера РАНЬШЕ был диалог, привязанный к объявлению → подтягиваем
 * ту атрибуцию. Добирает «возвратных» клиентов, написавших напрямую без CTWA-клика.
 * attributionType='ad_phone' — видно, что это добор по истории, а не прямой клик.
 * Opt-in (WA_PHONE_HISTORY=true) — меняет модель атрибуции (first-touch по телефону).
 * dryRun=true — только считает, ничего не пишет.
 */
export async function backfillByPhoneHistory(dryRun = false): Promise<{ scanned: number; attributed: number }> {
  if (!dryRun && process.env.WA_PHONE_HISTORY !== 'true') return { scanned: 0, attributed: 0 };
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const orphans = await prisma.conversation.findMany({
    where: { sourceAdId: null, ctwaClid: null, contactPhone: { not: null }, firstMessageAt: { gte: since } },
    select: { id: true, tenantId: true, contactPhone: true },
    take: MAX_PER_RUN,
  });
  let attributed = 0;
  for (const o of orphans) {
    // самый ранний ad-привязанный диалог того же номера (first-touch)
    const hist = await prisma.conversation.findFirst({
      where: { tenantId: o.tenantId, contactPhone: o.contactPhone, sourceAdId: { not: null }, attributionType: 'ad' },
      orderBy: { firstMessageAt: 'asc' },
      select: {
        sourceAdId: true, sourceAdSetId: true, sourceCampaignId: true, sourceCreativeId: true,
        sourceAdName: true, sourceAdSetName: true, sourceCampaignName: true, sourceCreativeName: true,
      },
    });
    if (!hist?.sourceAdId) continue;
    if (dryRun) { attributed++; continue; }
    const upd = await prisma.conversation.updateMany({
      where: { id: o.id, sourceAdId: null }, // идемпотентно: не перезатираем, если уже привязался
      data: { ...hist, attributionType: 'ad_phone' },
    }).catch(() => ({ count: 0 }));
    if (upd.count) attributed++;
  }
  if (attributed) log.info({ scanned: orphans.length, attributed, dryRun }, 'phone-history attribution');
  return { scanned: orphans.length, attributed };
}

export function startSourceIdBackfillCron(): void {
  if (timer) return;
  log.info({ intervalMin: CHECK_INTERVAL_MS / 60000, lookbackDays: LOOKBACK_DAYS }, 'source-id backfill cron started');
  setTimeout(() => {
    runSourceIdBackfill()
      .then(r => log.info(r, 'source-id backfill first run'))
      .catch(e => log.warn({ err: e.message }, 'source-id backfill first run failed'));
  }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => {
    runSourceIdBackfill()
      .then(r => { if (r.attributed > 0) log.info(r, 'source-id backfill tick'); })
      .catch(e => log.warn({ err: e.message }, 'source-id backfill tick failed'));
    // Fallback по истории телефона — opt-in (WA_PHONE_HISTORY=true), иначе no-op.
    backfillByPhoneHistory().catch(e => log.warn({ err: e.message }, 'phone-history tick failed'));
  }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopSourceIdBackfillCron(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('source-id backfill cron stopped');
}
