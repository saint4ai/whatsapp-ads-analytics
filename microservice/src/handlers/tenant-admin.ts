// Tenant management — CRUD, секреты, тесты, OAuth-callback Amo.
// Параллельно existing admin.ts (legacy Orbita-instances). Авторизация через
// тот же cookie (requireAuth, экспортирован из admin.ts).
//
// Маршруты:
//   GET    /admin/tenants                 — список
//   POST   /admin/tenants                 — создать (отвечает с raw apiKey один раз)
//   GET    /admin/tenants/:id             — детали (без секретов; флаги "configured")
//   PATCH  /admin/tenants/:id             — обновить name / fbAdAccounts / siteDomain / etc.
//   DELETE /admin/tenants/:id             — soft-delete
//   POST   /admin/tenants/:id/api-key/rotate — новый apiKey
//   PUT    /admin/tenants/:id/secrets/fb  — установить FB system-user token
//   PUT    /admin/tenants/:id/secrets/amo — subdomain + integration_id + client_secret
//   POST   /admin/tenants/:id/test/fb     — пробный GET /me/adaccounts
//   POST   /admin/tenants/:id/test/amo    — пробный GET /api/v4/account
//   GET    /admin/tenants/:id/amo/connect — редирект на amocrm.ru/oauth (302)
//   GET    /amo/oauth/callback            — публичный, обмен code на токены

import type { FastifyInstance } from 'fastify';
import type { Tenant } from '@prisma/client';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { encrypt, decrypt, hmacKey } from '../lib/crypto.ts';
import { invalidateTenantCache } from '../lib/tenant-context.ts';
import { RESERVED_SLUGS, slugFromName } from '../lib/slug.ts';
import { crmLinks } from '../lib/crm-links.ts';
import { buildAuthorizeUrl, exchangeCodeForTokens, verifyState } from '../services/amo-oauth.ts';
import { testFbToken, getPlatformFbToken, listFbAdAccounts, getFbAdAccounts } from '../services/tenant-fb.ts';
import { getAltegioCreds, invalidateAltegioCreds, listLocations } from '../services/altegio-client.ts';
import { createAltegioAdapter } from '../connectors/altegio-adapter.ts';
import { saveAvatar, deleteAvatar, decodeAvatarPair } from '../services/tenant-avatar.ts';
import { listPixels, sendEvents, buildEvent, suggestEvent, META_EVENT_NAME_MAX } from '../services/capi.ts';
import { runCapiDispatch, capiWindowDays, runCapiWa, sendCapiWaTest } from '../jobs/capi-dispatch.ts';
import { CapiWaConfig, META_STANDARD_EVENTS, hasNoCrm, parseCapiWa, waAllowed } from '../services/capi-wa.ts';
import { subscribeApp, upsertWaba, wabaView } from '../services/waba.ts';
import { getTenantAmoClient } from '../services/tenant-amo.ts';
import { requireAuth } from './admin.ts';
import { config, publicBase, adminBase } from '../lib/config.ts';
import { evolution, mapState } from '../services/evolution-client.ts';
import { isTelegramConfigured } from '../services/telegram.ts';
import { isReportBotConfigured } from '../services/report-bot.ts';
import { hardUnlink, unlinkActiveByPhone, instancesToRetireOnConnect } from '../services/instance-cleanup.ts';
import { makeConnectToken } from '../lib/connect-token.ts';
import { getCrmAdapter } from '../connectors/registry.ts';
import { createBitrixAdapter } from '../connectors/bitrix-adapter.ts';
import { pickEnumDealFields } from '../connectors/deal-fields.ts';
import { suggestMapping } from '../connectors/stage-suggest.ts';
import { assertPublicUrl } from '../lib/net-guard.ts';
import { catalogJson, INTEGRATIONS, crmTypeSchema } from '../integrations/catalog.ts';
import { stateFromRow, isAmoWritesEnabled, sanitizeError } from '../integrations/status.ts';
import { probeParaplanAccount, decryptParaplanAccounts, resetParaplanAccount, clearParaplanHostPause, type ParaplanAccount } from '../services/paraplan-client.ts';
import {
  paraplanPutSchema, paraplanSettingsSchema, PARAPLAN_DEFAULTS, PARAPLAN_LIMITS, PARAPLAN_SETTINGS_APPLIED_BY_SYNC,
  maskParaplanAccounts, mergeParaplanAccounts, loadParaplanAccounts, saveParaplanAccounts, paraplanBranchOwner,
  paraplanBranchesView, paraplanHostPause, getParaplanSettings, saveParaplanSettings,
  probeGate, probeMark, probeFailText, gateText,
} from '../integrations/paraplan-admin.ts';
import { webhookCallbackUrl } from './webhook.ts';

const log = logger.child({ component: 'tenant-admin' });

// CAPI: CRM, которые обслуживает runCapiDispatch.
const CAPI_CRM_TYPES: readonly string[] = ['bitrix24', 'amocrm', 'altegio'];
const CAPI_CRM_ERROR = 'CAPI работает для Bitrix24, amoCRM и Altegio';

function genApiKey(): string {
  return 'tk_' + randomBytes(32).toString('base64url');
}

/** Свободная ссылка из названия: занята → -2, -3 и дальше. */
async function uniqueSlug(base: string): Promise<string> {
  let slug = base;
  let n = 1;
  while (await prisma.tenant.findUnique({ where: { slug } })) {
    n++;
    slug = `${base}-${n}`;
    if (n > 100) throw new Error('slug uniqueness exhausted');
  }
  return slug;
}

/**
 * Сериализатор: НЕ возвращает encrypted-поля или apiKey целиком — только флаги
 * "configured?" и hint (для UI). apiKey возвращается raw только при create / rotate.
 */
function serializeTenant(t: Tenant, hasPlatformFbToken = false): Record<string, unknown> {
  // Превью ключа — из AES-копии (плейнтекста в БД больше нет, миграция 012). Нет копии (ключ не
  // ротировался с выкатки hmac) → показываем '***': сам ключ восстановить неоткуда, только ротация.
  const apiKeyRaw = t.apiKeyEnc ? (() => { try { return decrypt(t.apiKeyEnc as string); } catch { return ''; } })() : '';
  const apiKeyHint = apiKeyRaw.length > 12 ? `${apiKeyRaw.slice(0, 6)}…${apiKeyRaw.slice(-4)}` : '***';
  return {
    id: t.id,
    slug: t.slug,
    name: t.name,
    apiKeyHint,
    // FB настроен, если есть СВОЙ токен ИЛИ общий токен платформы (штатный путь — один System User
    // на всех клиентов). Изоляцию держит список кабинетов тенанта, а не токен.
    fbConfigured: !!t.fbAccessTokenEnc || hasPlatformFbToken,
    fbTokenSource: t.fbAccessTokenEnc ? 'own' : (hasPlatformFbToken ? 'platform' : 'none'),
    fbAdAccounts: t.fbAdAccounts,
    amoSubdomain: t.amoSubdomain,
    amoIntegrationId: t.amoIntegrationId,
    amoSecretConfigured: !!t.amoClientSecretEnc,
    amoConnected: !!t.amoAccessTokenEnc,
    amoTokenExpiresAt: t.amoTokenExpiresAt,
    tiktokConnected: !!t.tiktokAccessTokenEnc,
    tiktokAdvertiserId: t.tiktokAdvertiserId,
    tiktokAdvertiserIds: t.tiktokAdvertiserIds,
    tiktokAppId: t.tiktokAppId,
    crmType: t.crmType,
    analyticsSince: t.analyticsSince ? t.analyticsSince.toISOString().slice(0, 10) : null,
    shortName: t.shortName,
    bitrixDomain: t.bitrixDomain,
    bitrixConfigured: !!t.bitrixWebhookUrlEnc,
    bitrixLossReasonField: t.bitrixLossReasonField, // выбранное поле причины отказа (для дропдауна)
    bitrixUtmWriteback: t.bitrixUtmWriteback,       // запись UTM FB в сделки Bitrix (тумблер)
    capiEnabled: t.capiEnabled,                     // CAPI: отправка событий в пиксель
    capiPixelId: t.capiPixelId,
    capiEventMap: (t.capiEventMap as Record<string, string>) || {}, // {stageId: eventName}
    // Код-пароль дашборда (/d/:slug). Храним хэш → в UI показываем только «задан/нет».
    dashboardCodeSet: !!t.dashboardAccessCodeHash,
    googleAdsConnected: !!t.googleAdsRefreshTokenEnc,
    googleAdsCustomerId: t.googleAdsCustomerId,
    paraplanConnected: !!t.paraplanAccountsEnc,
    tgAlertChatId: t.tgAlertChatId,
    siteDomain: t.siteDomain,
    active: t.active,
    deletedAt: t.deletedAt,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

// ---- Интеграции (ТЗ этап 3, коммит 4а): подключённость, значения полей без секретов ----

/** Подключена ли интеграция у тенанта — по тем же фактам, что показывает serializeTenant.
 *  Неизвестная интеграция (без проводки) → false: честное «не подключено», а не догадка. */
function isIntegrationConnected(
  t: Tenant,
  key: string,
  extra: { waInstances: number },
): boolean {
  switch (key) {
    case 'altegio': return Array.isArray(t.altegioLocationIds) && (t.altegioLocationIds as unknown[]).length > 0;
    case 'amocrm': return !!t.amoAccessTokenEnc;
    case 'bitrix24': return !!t.bitrixWebhookUrlEnc;
    case 'whatsapp': return extra.waInstances > 0;
    case 'meta_ads': return Array.isArray(t.fbAdAccounts) && (t.fbAdAccounts as unknown[]).length > 0;
    case 'meta_capi': return !!t.capiPixelId;
    case 'tiktok_ads': return !!t.tiktokAccessTokenEnc;
    case 'google_ads': return !!t.googleAdsRefreshTokenEnc;
    case 'paraplan': return !!t.paraplanAccountsEnc;
    case 'telegram_alerts': return !!t.tgAlertChatId;
    case 'telegram_reports': return !!t.dashboardAccessCodeHash;
    default: return false;
  }
}

/** Текущие НЕ-секретные значения полей формы (секреты не возвращаются никогда — ТЗ §8). */
function integrationFieldValues(t: Tenant, key: string): Record<string, unknown> {
  switch (key) {
    case 'altegio': return { locationIds: ((t.altegioLocationIds as unknown[]) ?? []).map(Number) };
    case 'amocrm': return { subdomain: t.amoSubdomain ?? '', integrationId: t.amoIntegrationId ?? '' };
    case 'meta_capi': return { pixelId: t.capiPixelId ?? '' };
    case 'tiktok_ads': return {
      appId: t.tiktokAppId ?? '',
      advertiserId: (Array.isArray(t.tiktokAdvertiserIds) && (t.tiktokAdvertiserIds as unknown[]).length
        ? (t.tiktokAdvertiserIds as unknown[]).join(', ')
        : (t.tiktokAdvertiserId ?? '')),
    };
    case 'google_ads': return { customerId: t.googleAdsCustomerId ?? '', loginCustomerId: t.googleAdsLoginCustomerId ?? '', clientId: t.googleAdsClientId ?? '' };
    case 'telegram_alerts': return { tgAlertChatId: t.tgAlertChatId ?? '' };
    // Параплан: логин виден, пароль только маской «•••• задан» (ТЗ §8: секреты в ответах не возвращаются).
    case 'paraplan': {
      try { return { accounts: maskParaplanAccounts(decryptParaplanAccounts(t.paraplanAccountsEnc)) }; }
      catch { return { accounts: [], unreadable: true }; }
    }
    default: return {};
  }
}

/** Какие секреты заданы. Дата — t.updatedAt (лучшая доступная: время установки секрета
 *  нигде не хранится; любое обновление тенанта её двигает). В отчёте: для точной даты
 *  нужна миграция (колонки *_set_at). */
function integrationSecrets(
  t: Tenant,
  key: string,
  platform: { altegioPartnerTokenEnc: string | null; altegioUserTokenEnc: string | null; updatedAt: Date } | null,
): Record<string, { set: boolean; at: string | null }> {
  const at = t.updatedAt.toISOString();
  switch (key) {
    // Токены Altegio общие для платформы: дата — updatedAt платформенных настроек.
    case 'altegio': {
      const pat = platform?.updatedAt?.toISOString() ?? null;
      return {
        partnerToken: { set: !!platform?.altegioPartnerTokenEnc, at: platform?.altegioPartnerTokenEnc ? pat : null },
        userToken: { set: !!platform?.altegioUserTokenEnc, at: platform?.altegioUserTokenEnc ? pat : null },
      };
    }
    case 'amocrm': return {
      clientSecret: { set: !!t.amoClientSecretEnc, at },
      token: { set: !!t.amoAccessTokenEnc, at },
    };
    case 'bitrix24': return { webhookUrl: { set: !!t.bitrixWebhookUrlEnc, at } };
    case 'meta_ads': return { token: { set: !!t.fbAccessTokenEnc, at } };
    case 'tiktok_ads': return { secret: { set: !!t.tiktokSecretEnc, at }, authCode: { set: false, at: null } };
    case 'google_ads': return {
      developerToken: { set: !!t.googleAdsDeveloperTokenEnc, at },
      clientSecret: { set: !!t.googleAdsClientSecretEnc, at },
      refreshToken: { set: !!t.googleAdsRefreshTokenEnc, at },
    };
    default: return {};
  }
}

/** Rate limit «Проверить подключение» (ТЗ §8): 6/мин на тенант+интеграцию, в памяти процесса. */
const testHits = new Map<string, number[]>();
function testRateLimited(key: string): boolean {
  const now = Date.now();
  const win = (testHits.get(key) ?? []).filter((ts) => now - ts < 60_000);
  win.push(now);
  testHits.set(key, win);
  return win.length > 6;
}
/** Для тестов: счётчик живёт в памяти процесса, между тестами с поддельным временем его надо обнулять. */
export function resetTestRateLimits(): void { testHits.clear(); }

/** «Проверить подключение» сохраняет введённые креды ДО проверки (test() читает их из базы).
 *  Чтобы опечатка не перезатёрла рабочий доступ, перед этим снимаем снимок полей; проверка не
 *  прошла → вызываем restore(). Для токенов Altegio это особенно важно: они общие для всех проектов. */
async function snapshotCreds(id: string, key: string): Promise<() => Promise<void>> {
  if (key === 'altegio') {
    const p = await prisma.platformSettings.findUnique({ where: { id: 'singleton' } });
    const data = { altegioPartnerTokenEnc: p?.altegioPartnerTokenEnc ?? null, altegioUserTokenEnc: p?.altegioUserTokenEnc ?? null };
    return async () => {
      await prisma.platformSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...data }, update: data });
      invalidateAltegioCreds();
    };
  }
  const select = key === 'amocrm'
    ? { amoSubdomain: true, amoIntegrationId: true, amoClientSecretEnc: true, amoAccessTokenEnc: true, amoRefreshTokenEnc: true, amoTokenExpiresAt: true }
    : { bitrixWebhookUrlEnc: true, bitrixDomain: true };
  const before = await prisma.tenant.findUnique({ where: { id }, select });
  return async () => {
    if (before) await prisma.tenant.update({ where: { id }, data: before });
    invalidateTenantCache();
  };
}

/** Привязать филиалы Altegio к тенанту (общая логика POST /altegio и шаблонного сохранения). */
async function bindAltegioLocations(id: string, locationIds: number[]) {
  await prisma.tenant.update({
    where: { id },
    data: { altegioLocationIds: locationIds, crmType: 'altegio' },
  });
  invalidateTenantCache();

  // Входящий вебхук для событий Altegio: один на тенант (kind='altegio').
  let wh = await prisma.webhookConfig.findFirst({ where: { tenantId: id, direction: 'in', kind: 'altegio' } });
  if (!wh) {
    wh = await prisma.webhookConfig.create({
      data: { tenantId: id, direction: 'in', kind: 'altegio', token: `altegio_${randomBytes(16).toString('hex')}`, active: true },
    });
  }
  const callbackUrl = `${publicBase()}/api/hooks/in/${wh.token}`;
  log.info({ tenantId: id, locations: locationIds }, 'altegio tenant locations set');
  return { ok: true, callbackUrl, note: 'события филиалов включаются установкой приложения; сервис работает с Altegio строго read-only' };
}

/** Платформенные токены Altegio (общая логика PUT /admin/platform/altegio и шаблона):
 *  сохранить пару и сразу проверить живым запросом — опечатка видна в момент сохранения. */
async function saveAltegioPlatformTokens(partnerToken: string, userToken: string) {
  await prisma.platformSettings.upsert({
    where: { id: 'singleton' },
    create: { id: 'singleton', altegioPartnerTokenEnc: encrypt(partnerToken), altegioUserTokenEnc: encrypt(userToken) },
    update: { altegioPartnerTokenEnc: encrypt(partnerToken), altegioUserTokenEnc: encrypt(userToken) },
  });
  invalidateAltegioCreds();
  try {
    const locs = await listLocations();
    log.info({ locations: locs.length }, 'platform altegio creds updated');
    return { ok: true, locations: locs.length };
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'altegio creds saved but test failed');
    return { ok: true, warning: `токены сохранены, но проверка не прошла: ${(e as Error).message}` };
  }
}

/** Сохранить URL входящего вебхука Bitrix (общая логика PUT secrets/bitrix и шаблона).
 *  setSource=false — сохранить креды БЕЗ переключения источника записей (так их сохраняет
 *  «Проверить подключение»: проверяют именно введённые поля, но проверка до успешной
 *  не включает источник). */
async function saveBitrixWebhook(id: string, webhookUrl: string, opts: { setSource?: boolean } = {}) {
  const m = webhookUrl.match(/^https:\/\/([^/]+)\/rest\/\d+\/[^/]+\/?$/);
  if (!m) throw new Error('URL должен быть вида https://<домен>/rest/<id>/<токен>/');
  try { await assertPublicUrl(webhookUrl, { httpsOnly: true }); }
  catch (e) { throw new Error(`небезопасный URL: ${(e as Error).message}`); }
  await prisma.tenant.update({
    where: { id },
    data: {
      bitrixWebhookUrlEnc: encrypt(webhookUrl.replace(/\/?$/, '/')),
      bitrixDomain: m[1],
      ...(opts.setSource === false ? {} : { crmType: 'bitrix24' }),
    },
  });
  invalidateTenantCache();
  log.info({ tenantId: id, domain: m[1], setSource: opts.setSource !== false }, 'bitrix webhook set');
  return { ok: true, domain: m[1] };
}

const AMO_SUBDOMAIN = /^[a-z0-9-]+\.amocrm\.(ru|com)$/;

/** Сохранить креды amoCRM: долгосрочный токен (запасной путь) или OAuth-тройка.
 *  setSource=false — без переключения источника записей (путь «Проверить подключение»). */
async function saveAmoCreds(id: string, fields: Record<string, unknown>, opts: { setSource?: boolean } = {}): Promise<{ ok: true; next?: 'oauth' }> {
  // §10 п.1 (вариант б): amoCRM ещё не подключён → проект новый, запись в CRM клиента выключена до
  // согласия. Строку создаём ДО сохранения кредов: как только токен лёг в базу, фоновая задача
  // уже видит проект. update: {} — существующий выбор админа не перетираем.
  const prev = await prisma.tenant.findUnique({ where: { id }, select: { amoAccessTokenEnc: true, amoClientSecretEnc: true } });
  if (prev && !prev.amoAccessTokenEnc && !prev.amoClientSecretEnc) {
    await prisma.integrationStatus.upsert({
      where: { tenantId_integrationId: { tenantId: id, integrationId: 'amocrm_writes' } },
      create: { tenantId: id, integrationId: 'amocrm_writes', state: 'off' },
      update: {},
    });
  }
  const sub = String(fields.subdomain ?? '').trim().toLowerCase();
  const token = String(fields.token ?? '').trim();
  const integrationId = String(fields.integrationId ?? '').trim();
  const clientSecret = String(fields.clientSecret ?? '').trim();
  const crm = opts.setSource === false ? {} : { crmType: crmTypeSchema.parse('amocrm') };
  if (token) {
    if (!AMO_SUBDOMAIN.test(sub)) throw new Error('Адрес аккаунта — в формате <name>.amocrm.ru');
    if (token.length < 20) throw new Error('Токен короткий — скопируйте его целиком из amoCRM');
    await prisma.tenant.update({
      where: { id },
      data: {
        amoSubdomain: sub,
        amoAccessTokenEnc: encrypt(token),
        // Долгосрочный токен: срок далеко в будущем — getAccessToken не пытается рефрешить.
        amoTokenExpiresAt: new Date('2035-01-01T00:00:00.000Z'),
        amoRefreshTokenEnc: null,
        ...crm,
      },
    });
    invalidateTenantCache();
    log.info({ tenantId: id, subdomain: sub }, 'amo long-term token saved');
    return { ok: true };
  }
  if (!sub || !integrationId || !clientSecret) {
    throw new Error('Заполните адрес аккаунта, ID интеграции и секретный ключ — либо вставьте долгосрочный токен');
  }
  if (!AMO_SUBDOMAIN.test(sub)) throw new Error('Адрес аккаунта — в формате <name>.amocrm.ru');
  if (clientSecret.length < 20) throw new Error('Секретный ключ короткий — скопируйте его целиком из amoCRM');
  await prisma.tenant.update({
    where: { id },
    data: { amoSubdomain: sub, amoIntegrationId: integrationId, amoClientSecretEnc: encrypt(clientSecret), ...crm },
  });
  invalidateTenantCache();
  log.info({ tenantId: id, subdomain: sub }, 'amo secrets updated');
  return { ok: true, next: 'oauth' }; // остался шаг авторизации в amoCRM
}

export async function registerTenantAdmin(app: FastifyInstance) {
  // ---- GET /admin/integrations/catalog — реестр интеграций (ТЗ этап 3 §2) ----
  // Отдаёт каталог БЕЗ функций (test/status живут на сервере) и без секретов — FieldDef
  // описывает поля формы, значений не содержит. Экран интеграции рисуется по записи.
  app.get('/admin/integrations/catalog', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    return { items: catalogJson() };
  });

  // ---- GET /admin/config — публичная база для ссылок, которые админка отдаёт клиенту ----
  // Зачем: админка раньше строила ссылку на дашборд от location.origin — это было верно, пока
  // админка и дашборды жили на ОДНОМ хосте. После разделения (admin-dash.* / dash.*) origin стал
  // админским, и клиенту уходила ссылка на админский хост. Единственный, кто знает публичную базу, —
  // сервер (PUBLIC_BASE_URL), поэтому он её и отдаёт; фронт больше не гадает по origin.
  app.get('/admin/config', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    return { publicBase: publicBase(), adminBase: adminBase() };
  });

  // ============ Интеграции: единый экран по шаблону §6 (ТЗ этап 3, коммит 4а) ============

  // GET /admin/tenants/:id/integrations — состояние всех интеграций проекта: каталог +
  // подключённость + статус (ok/stale/error/off по окнам свежести §3) + значения полей.
  // Секретов в ответе нет ни в каком виде: у секрета только флаг «задан» и дата (ТЗ §8).
  app.get('/admin/tenants/:id/integrations', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const [statuses, waInstances, platform] = await Promise.all([
      prisma.integrationStatus.findMany({ where: { tenantId: id } }),
      prisma.instance.count({ where: { tenantId: id, deletedAt: null } }),
      prisma.platformSettings.findUnique({ where: { id: 'singleton' } }),
    ]);
    const byId = new Map(statuses.map((s) => [s.integrationId, s]));
    const items = catalogJson().map((item) => {
      let writesEnabled: boolean | undefined;
      if (item.id === 'amocrm') {
        // Переключатель «Запись в amoCRM» (§10 п.1): строка 'amocrm_writes' в integration_status.
        writesEnabled = isAmoWritesEnabled(byId.get('amocrm_writes'), !!t.amoAccessTokenEnc);
      } else if (item.id === 'bitrix24') {
        writesEnabled = t.bitrixUtmWriteback; // UTM-метки в сделки — opt-in (PUT bitrix/utm-writeback)
      }
      return {
        ...item,
        connected: isIntegrationConnected(t, item.id, { waInstances }),
        status: stateFromRow(byId.get(item.id), item.id),
        values: integrationFieldValues(t, item.id),
        secrets: integrationSecrets(t, item.id, platform),
        ...(writesEnabled !== undefined ? { writesEnabled } : {}),
      };
    });
    return { items };
  });

  // POST /admin/tenants/:id/integrations/:key/test — «Проверить подключение» (§6 п.5):
  // вызывает test() из каталога (только чтение), ДО сохранения. Введённые в форме поля
  // сохраняются ПЕРЕД проверкой (test() читает креды из БД) — иначе админ проверял бы старые;
  // источник записей при этом НЕ переключается (setSource=false), а при неудаче креды откатываются
  // к прежним. Rate limit — ТЗ §8. Текст ошибки проходит санитайзер (без токенов и вебхук-URL).
  app.post('/admin/tenants/:id/integrations/:key/test', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, key } = req.params as { id: string; key: string };
    const def = INTEGRATIONS.find((i) => i.id === key);
    if (!def) return reply.code(404).send({ error: 'unknown integration' });
    if (!(await prisma.tenant.findUnique({ where: { id }, select: { id: true } }))) return reply.code(404).send({ error: 'not found' });
    if (testRateLimited(`${id}:${key}`)) {
      return reply.code(429).send({ error: 'проверка запускается не чаще 6 раз в минуту — подождите немного' });
    }
    const fields = ((req.body ?? {}) as { fields?: Record<string, unknown> }).fields ?? {};
    const str = (k: string) => String(fields[k] ?? '').trim();
    const fail = (error: string, hint?: string) => ({ ok: false, summary: { ru: 'Проверка не прошла', kk: 'Тексеру сәтсіз аяқталды' }, error, ...(hint ? { hint } : {}) });

    if (key === 'altegio' && !!str('partnerToken') !== !!str('userToken')) {
      return fail('Токены Altegio меняются парой: заполните оба поля или оставьте оба пустыми');
    }
    // OAuth-тройка amoCRM (без долгосрочного токена) заранее не проверяется: токена ещё нет.
    if (key === 'amocrm' && !str('token') && str('subdomain') && str('clientSecret')) {
      return fail(
        'Вход через OAuth проверить заранее нельзя: токен появится только после подтверждения в amoCRM',
        'Нажмите «Войти в amoCRM (OAuth)»: ключи сохранятся и откроется окно amoCRM. После входа вернитесь сюда и нажмите «Проверить подключение».',
      );
    }

    const dirty =
      (key === 'altegio' && !!str('partnerToken') && !!str('userToken')) ||
      (key === 'amocrm' && !!str('token')) ||
      (key === 'bitrix24' && !!str('webhookUrl'));
    const restore = dirty ? await snapshotCreds(id, key) : null;
    try {
      if (key === 'altegio' && dirty) await saveAltegioPlatformTokens(str('partnerToken'), str('userToken'));
      if (key === 'amocrm' && dirty) await saveAmoCreds(id, fields, { setSource: false });
      if (key === 'bitrix24' && dirty) await saveBitrixWebhook(id, str('webhookUrl'), { setSource: false });
    } catch (e) {
      // Кривые введённые поля — причина сразу, до похода во внешний сервис (§6 п.7).
      if (restore) await restore();
      return fail(sanitizeError(e));
    }
    const r = await def.test(id);
    if (!r.ok) {
      if (restore) await restore(); // опечатка не должна перезатереть рабочий доступ
      return { ...r, error: sanitizeError(r.error ?? 'причина неизвестна') };
    }
    return r;
  });

  // POST /admin/tenants/:id/integrations/:key — сохранить (диспетчер по записи каталога).
  // Логика существующих эндпоинтов НЕ переписана — извлечена в общие функции, старые маршруты
  // зовут то же самое (ТЗ §2).
  app.post('/admin/tenants/:id/integrations/:key', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, key } = req.params as { id: string; key: string };
    if (!INTEGRATIONS.some((i) => i.id === key)) return reply.code(404).send({ error: 'unknown integration' });
    if (!(await prisma.tenant.findUnique({ where: { id }, select: { id: true } }))) return reply.code(404).send({ error: 'not found' });
    const fields = ((req.body ?? {}) as { fields?: Record<string, unknown> }).fields ?? {};
    try {
      switch (key) {
        case 'altegio': {
          if (!!String(fields.partnerToken ?? '').trim() !== !!String(fields.userToken ?? '').trim()) {
            return reply.code(400).send({ error: 'Токены Altegio меняются парой: заполните оба поля или оставьте оба пустыми' });
          }
          // Токены, введённые тут же (D1), сохраняем в платформу — иначе привязке неоткуда взять список филиалов.
          if (String(fields.partnerToken ?? '').trim() && String(fields.userToken ?? '').trim()) {
            await saveAltegioPlatformTokens(String(fields.partnerToken).trim(), String(fields.userToken).trim());
          }
          const locIds = Array.isArray(fields.locationIds)
            ? [...new Set((fields.locationIds as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
            : [];
          if (!locIds.length) return reply.code(400).send({ error: 'Выберите хотя бы один филиал — без него записи не поступят' });
          // Один филиал у двух проектов = записи одного клиента попадают в дашборд другого.
          const others = await prisma.tenant.findMany({
            where: { deletedAt: null, id: { not: id } },
            select: { name: true, altegioLocationIds: true },
          });
          for (const o of others) {
            const taken = ((o.altegioLocationIds as unknown[]) ?? []).map(Number).filter((n) => locIds.includes(n));
            if (taken.length) return reply.code(400).send({ error: `Филиал ${taken[0]} уже привязан к проекту «${o.name}». Снимите отметку или отвяжите его там` });
          }
          return await bindAltegioLocations(id, locIds);
        }
        case 'amocrm':
          return await saveAmoCreds(id, fields);
        case 'bitrix24': {
          const url = String(fields.webhookUrl ?? '').trim();
          if (!url) {
            // Вебхук уже сохранён, поле «задан» не трогали: сохраняем только источник воронки, без 400
            // (27.10 владелец нажал «Сохранить» после успешной проверки и получил «Вставьте адрес»).
            const cur = await prisma.tenant.findUnique({ where: { id }, select: { bitrixWebhookUrlEnc: true, bitrixDomain: true } });
            if (!cur?.bitrixWebhookUrlEnc) return reply.code(400).send({ error: 'Вставьте адрес входящего вебхука' });
            await prisma.tenant.update({ where: { id }, data: { crmType: 'bitrix24' } });
            invalidateTenantCache();
            return { ok: true, domain: cur.bitrixDomain, unchanged: true };
          }
          return await saveBitrixWebhook(id, url);
        }
        default:
          return reply.code(400).send({ error: 'Эта интеграция настраивается в своей вкладке карточки проекта' });
      }
    } catch (e) {
      return reply.code(400).send({ error: sanitizeError(e) });
    }
  });

  // PUT /admin/tenants/:id/integrations/:key/writes — переключатель «Что мы пишем» (§6 п.6).
  // amocrm → строка 'amocrm_writes' в integration_status (ok = включено, off = выключено);
  // bitrix24 → существующий тумблер UTM-записи (bitrix_utm_writeback).
  app.put('/admin/tenants/:id/integrations/:key/writes', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, key } = req.params as { id: string; key: string };
    const Body = z.object({ enabled: z.boolean() });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request' });
    if (!(await prisma.tenant.findUnique({ where: { id }, select: { id: true } }))) return reply.code(404).send({ error: 'not found' });
    if (key === 'amocrm') {
      const state = r.data.enabled ? 'ok' : 'off';
      await prisma.integrationStatus.upsert({
        where: { tenantId_integrationId: { tenantId: id, integrationId: 'amocrm_writes' } },
        create: { tenantId: id, integrationId: 'amocrm_writes', state, lastSuccessAt: r.data.enabled ? new Date() : null },
        update: { state, ...(r.data.enabled ? { lastSuccessAt: new Date() } : {}) },
      });
      log.info({ tenantId: id, enabled: r.data.enabled }, 'amo writes toggled');
      return { ok: true, enabled: r.data.enabled };
    }
    if (key === 'bitrix24') {
      await prisma.tenant.update({ where: { id }, data: { bitrixUtmWriteback: r.data.enabled } });
      invalidateTenantCache();
      log.info({ tenantId: id, enabled: r.data.enabled }, 'bitrix utm-writeback toggled (integrations screen)');
      return { ok: true, enabled: r.data.enabled };
    }
    return reply.code(400).send({ error: 'у этой интеграции нет записи в вашу систему' });
  });

  // DELETE /admin/tenants/:id/integrations/:key — «Отключить» (§6 п.8): подтверждение на
  // странице делает UI; здесь — отключение с сохранением истории. crmType НЕ трогаем:
  // смена источника записей происходит только подключением другой интеграции группы.
  app.delete('/admin/tenants/:id/integrations/:key', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, key } = req.params as { id: string; key: string };
    if (!(await prisma.tenant.findUnique({ where: { id }, select: { id: true } }))) return reply.code(404).send({ error: 'not found' });
    switch (key) {
      case 'altegio':
        await prisma.tenant.update({ where: { id }, data: { altegioLocationIds: [] } });
        break;
      case 'amocrm':
        await prisma.tenant.update({
          where: { id },
          data: { amoAccessTokenEnc: null, amoRefreshTokenEnc: null, amoTokenExpiresAt: null, amoClientSecretEnc: null },
        });
        break;
      case 'bitrix24':
        await prisma.tenant.update({ where: { id }, data: { bitrixWebhookUrlEnc: null, bitrixDomain: null } });
        break;
      case 'paraplan': {
        // Сессии и статусы филиалов в памяти синка сбрасываем: иначе остановленный аккаунт висел бы призраком.
        let before: ParaplanAccount[] = [];
        try { before = (await loadParaplanAccounts(id)) ?? []; } catch { /* битое поле всё равно очищаем */ }
        await prisma.tenant.update({ where: { id }, data: { paraplanAccountsEnc: null } });
        for (const a of before) resetParaplanAccount(id, a.companyId);
        break;
      }
      default:
        return reply.code(400).send({ error: 'Эта интеграция отключается в своей вкладке карточки проекта' });
    }
    await prisma.integrationStatus.upsert({
      where: { tenantId_integrationId: { tenantId: id, integrationId: key } },
      create: { tenantId: id, integrationId: key, state: 'off' },
      update: { state: 'off' },
    });
    invalidateTenantCache();
    log.info({ tenantId: id, integrationId: key }, 'integration disconnected');
    return { ok: true };
  });

  // GET /admin/problems — сводка для раздела «Проблемы» (ТЗ §4): все интеграции в error или stale по всем
  // проектам, самые старые сверху (с какого момента данных нет). Источник — integration_status, статус
  // считается при чтении по окнам свежести §3 (stateFromRow). Только интеграции из каталога: служебные строки
  // (amocrm_writes, paraplan_settings, '_platform') в список не попадают. Проекты на паузе и удалённые не
  // показываем: у них отсутствие данных ожидаемо.
  app.get('/admin/problems', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const catalog = new Map(INTEGRATIONS.map((i) => [i.id, i]));
    const rows = await prisma.integrationStatus.findMany({
      where: { integrationId: { in: [...catalog.keys()] }, tenantId: { not: '_platform' }, state: { not: 'off' } },
    });
    const tenants = rows.length
      ? await prisma.tenant.findMany({
          where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] }, deletedAt: null, active: true },
          select: { id: true, name: true, slug: true },
        })
      : [];
    const byTenant = new Map(tenants.map((t) => [t.id, t]));
    const items = rows.flatMap((r) => {
      const t = byTenant.get(r.tenantId);
      const def = catalog.get(r.integrationId);
      if (!t || !def) return [];
      const st = stateFromRow(r, r.integrationId);
      if (st.state !== 'error' && st.state !== 'stale') return [];
      return [{
        tenantId: t.id, tenantName: t.name, slug: t.slug,
        integrationId: def.id, integrationName: def.name.ru, logo: def.logo, legacyTab: def.legacyTab ?? null,
        state: st.state,
        since: st.lastSuccessAt ?? r.lastErrorAt?.toISOString() ?? null, // с какого момента данных нет
        neverWorked: !st.lastSuccessAt, // успеха не было ни разу: since считается от последней ошибки
        lastError: st.state === 'error' ? st.lastError : null,
      }];
    }).sort((a, b) => (a.since ?? '9999').localeCompare(b.since ?? '9999'));
    return { items, total: items.length };
  });

  // ============ Параплан: аккаунты филиалов, проверка, сброс, частота синка ============
  // Протокол: documents/paraplan-readonly-protocol.md. Всё за requireAuth. Пароль сотрудника принимается только
  // на запись и наружу не возвращается ни в одном ответе (маска «•••• задан»); в логи не пишется.
  // Клиент Параплана читает только; PATCH user/company и любые записи в Параплан здесь не вызываются.

  // Сохранённые аккаунты проекта. found=false → проекта нет (404); битое шифрованное поле → пустой список,
  // экран попросит ввести аккаунты заново.
  const paraplanStored = async (id: string): Promise<{ found: boolean; accounts: ParaplanAccount[] }> => {
    try {
      const accounts = await loadParaplanAccounts(id);
      return { found: accounts !== null, accounts: accounts ?? [] };
    } catch {
      log.warn({ tenantId: id }, 'paraplan: сохранённые аккаунты не разобраны');
      return { found: true, accounts: [] };
    }
  };

  // POST /admin/tenants/:id/paraplan/test — «Проверить» одного аккаунта: вход + GET user (probeParaplanAccount).
  // Тело: { username, password } или { companyId } для сохранённого аккаунта (пароль берём из базы).
  // Не чаще раза в 30 с на аккаунт, не больше трёх неудачных входов подряд за 15 минут и общий лимит
  // «Проверить подключение» (ТЗ §8): пять неудач подряд включают капчу на учётке сотрудника клиента.
  app.post('/admin/tenants/:id/paraplan/test', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      companyId: z.string().trim().min(1).max(64).optional(),
      username: z.string().trim().min(1).max(120).optional(),
      password: z.string().min(1).max(200).optional(),
    });
    const b = Body.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: 'Введите логин и пароль сотрудника' });
    const stored = await paraplanStored(id);
    if (!stored.found) return reply.code(404).send({ error: 'not found' });
    let creds: { username: string; password: string } | null = null;
    if (b.data.password && b.data.username) creds = { username: b.data.username, password: b.data.password };
    else if (b.data.companyId) {
      const a = stored.accounts.find((x) => x.companyId === b.data.companyId);
      if (!a) return reply.code(404).send({ error: 'Такого аккаунта нет среди сохранённых. Введите логин и пароль сотрудника' });
      creds = { username: a.username, password: a.password };
    }
    if (!creds) return reply.code(400).send({ error: 'Введите логин и пароль сотрудника' });

    const gate = probeGate(id, creds.username);
    if (!gate.ok) {
      reply.header('Retry-After', String(gate.retryAfterSec));
      return reply.code(429).send({ ok: false, error: gateText(gate), retryAfterSec: gate.retryAfterSec });
    }
    if (testRateLimited(`${id}:paraplan`)) {
      reply.header('Retry-After', '60');
      return reply.code(429).send({ ok: false, error: 'Проверка запускается не чаще 6 раз в минуту. Подождите немного', retryAfterSec: 60 });
    }
    const r = await probeParaplanAccount(creds);
    probeMark(id, creds.username, r);
    log.info({ tenantId: id, ok: r.ok, reason: r.reason }, 'paraplan probe'); // ни логина, ни пароля
    if (!r.ok) {
      const t = probeFailText(r.reason, r.reason === 'throttled' ? new Date(paraplanHostPause() ?? Date.now()) : null);
      return { ok: false, reason: r.reason, companyId: null, companyName: null, message: t.message, hint: t.hint };
    }
    const owner = await paraplanBranchOwner(id, r.companyId);
    // Одна учётка на несколько филиалов: по строке на каждый филиал с ролью сотрудника; занятый
    // другим проектом остаётся в списке с takenBy — экран покажет его с ошибкой и не сохранит.
    const companies: Array<{ companyId: string; name: string | null; takenBy: string | null }> = [];
    for (const c of r.companies) {
      companies.push({ companyId: c.companyId, name: c.name, takenBy: c.companyId === r.companyId ? owner : await paraplanBranchOwner(id, c.companyId) });
    }
    return {
      ok: true, reason: null, companyId: r.companyId, companyName: r.companyName,
      takenBy: owner,
      companies,
      message: r.companyName ? `Нашли филиал «${r.companyName}»` : 'Вход прошёл, филиал определён',
    };
  });

  // PUT /admin/tenants/:id/paraplan { accounts: [{ companyId, branch, username, password? }] } → шифрованное поле.
  // Пароль не прислали и логин прежний → остаётся сохранённый. Один филиал не уходит двум проектам.
  app.put('/admin/tenants/:id/paraplan', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const stored = await paraplanStored(id);
    if (!stored.found) return reply.code(404).send({ error: 'not found' });
    const r = paraplanPutSchema.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'Добавьте хотя бы один филиал: название, логин, пароль и «Проверить»' });
    const merged = mergeParaplanAccounts(stored.accounts, r.data.accounts);
    if (!merged.ok) return reply.code(400).send({ error: merged.error });
    for (const a of merged.accounts) {
      const owner = await paraplanBranchOwner(id, a.companyId);
      if (owner) return reply.code(400).send({ error: `Филиал «${a.branch}» уже подключён у проекта «${owner}». Один филиал Параплана не может быть у двух проектов` });
    }
    await saveParaplanAccounts(id, stored.accounts, merged.accounts);
    invalidateTenantCache();
    log.info({ tenantId: id, branches: merged.accounts.length }, 'paraplan accounts saved');
    return { ok: true, accounts: maskParaplanAccounts(merged.accounts) };
  });

  // GET /admin/tenants/:id/paraplan/status — по филиалам итоги последнего прохода синка (getParaplanStatus):
  // ok, причина и выход, пауза после 429/503, lastTick (запросов, 429/503, длительность), смещение тика;
  // плюс настройки частоты и общая пауза хоста.
  app.get('/admin/tenants/:id/paraplan/status', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const stored = await paraplanStored(id);
    if (!stored.found) return reply.code(404).send({ error: 'not found' });
    const settings = await getParaplanSettings(id);
    return {
      settings,
      defaults: PARAPLAN_DEFAULTS,
      limits: PARAPLAN_LIMITS,
      appliedBySync: PARAPLAN_SETTINGS_APPLIED_BY_SYNC,
      hostPausedUntil: paraplanHostPause(),
      branches: paraplanBranchesView(id, stored.accounts, settings),
    };
  });

  // PUT /admin/tenants/:id/paraplan/settings — частота синка: интервал (15–60 мин), потолок запросов на тик
  // (10–60), пауза между запросами (1–10 с). Хранится без миграции (integration_status, paraplan-admin.ts).
  app.put('/admin/tenants/:id/paraplan/settings', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    if (!(await prisma.tenant.findUnique({ where: { id }, select: { id: true } }))) return reply.code(404).send({ error: 'not found' });
    const r = paraplanSettingsSchema.safeParse(req.body);
    if (!r.success) {
      const L = PARAPLAN_LIMITS;
      return reply.code(400).send({
        error: `Интервал от ${L.intervalMin.min} до ${L.intervalMin.max} мин, запросов на проход от ${L.maxRequestsPerTick.min} до ${L.maxRequestsPerTick.max}, пауза между запросами от ${L.pauseSec.min} до ${L.pauseSec.max} с. Только целые числа`,
      });
    }
    await saveParaplanSettings(id, r.data);
    log.info({ tenantId: id, ...r.data }, 'paraplan settings saved');
    return { ok: true, settings: r.data };
  });

  // POST /admin/tenants/:id/paraplan/:companyId/reset — «Сбросить остановку» (resetParaplanAccount): сессия и
  // статус филиала забываются, следующий проход входит заново. Только для филиалов этого проекта.
  app.post('/admin/tenants/:id/paraplan/:companyId/reset', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, companyId } = req.params as { id: string; companyId: string };
    const stored = await paraplanStored(id);
    if (!stored.found) return reply.code(404).send({ error: 'not found' });
    if (!stored.accounts.some((a) => a.companyId === companyId)) return reply.code(404).send({ error: 'филиал не найден у этого проекта' });
    resetParaplanAccount(id, companyId);
    log.info({ tenantId: id, companyId }, 'paraplan account reset');
    return { ok: true };
  });

  // POST /admin/tenants/:id/paraplan/host-pause/clear — снять общую паузу хоста после 429/503 (clearParaplanHostPause).
  // Пауза одна на все проекты: кнопка на экране просит подтверждение и предупреждает об этом.
  app.post('/admin/tenants/:id/paraplan/host-pause/clear', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    if (!(await prisma.tenant.findUnique({ where: { id }, select: { id: true } }))) return reply.code(404).send({ error: 'not found' });
    clearParaplanHostPause();
    log.warn({ tenantId: id }, 'paraplan host pause cleared by admin');
    return { ok: true };
  });

  // ---- GET /admin/tenants ----
  app.get('/admin/tenants', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const includeDeleted = (req.query as any)?.include_deleted === '1';
    const items = await prisma.tenant.findMany({
      where: includeDeleted ? {} : { deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });
    const hasPlatform = !!(await getPlatformFbToken().catch(() => null));
    return { items: items.map((t) => serializeTenant(t, hasPlatform)), platformFbToken: hasPlatform };
  });

  // ---- Общий FB System-User токен платформы ----
  // Мы подключаем всех клиентов ОДНИМ SU (клиенты шарят кабинеты в наш BM) → токен вводится ОДИН РАЗ
  // здесь, а не копипастится каждому тенанту. Ротация SU = одно поле вместо N тенантов.
  app.get('/admin/platform/fb', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const tok = await getPlatformFbToken().catch(() => null);
    if (!tok) return { configured: false, accounts: [] };
    // Показываем, какие кабинеты видит SU — оператор сразу понимает, что раздавать тенантам.
    const accounts = await listFbAdAccounts(tok).catch((e) => { log.warn({ err: (e as Error).message }, 'platform fb accounts failed'); return []; });
    // Кто уже владеет кабинетом — чтобы в карточке клиента не назначить чужой кабинет дважды.
    const tenants = await prisma.tenant.findMany({ where: { deletedAt: null }, select: { id: true, slug: true, name: true, fbAdAccounts: true } });
    const owner = new Map<string, { id: string; slug: string; name: string }>();
    for (const t of tenants) for (const a of ((t.fbAdAccounts as string[]) ?? [])) owner.set(String(a), { id: t.id, slug: t.slug, name: t.name });
    return { configured: true, accounts: accounts.map((a) => ({ ...a, takenBy: owner.get(a.id) ?? null })) };
  });

  app.put('/admin/platform/fb', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const Body = z.object({ token: z.string().min(20) });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request' });
    await prisma.platformSettings.upsert({
      where: { id: 'singleton' },
      create: { id: 'singleton', fbSystemUserTokenEnc: encrypt(r.data.token) },
      update: { fbSystemUserTokenEnc: encrypt(r.data.token) },
    });
    invalidateTenantCache();
    log.info('platform fb system-user token updated');
    return { ok: true };
  });

  // ============ Altegio (ex-YCLIENTS) ============

  // GET /admin/platform/altegio — состояние платформенных кредов + филиалы, видимые токену.
  app.get('/admin/platform/altegio', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const creds = await getAltegioCreds().catch(() => null);
    if (!creds) return { configured: false, locations: [] };
    const locations = await listLocations().catch((e) => {
      log.warn({ err: (e as Error).message }, 'altegio locations failed');
      return [] as { id: number; title: string; city?: string; active?: number }[];
    });
    // Какой тенент какими филиалами владеет — чтобы не назначить один филиал двум клиентам.
    const tenants = await prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true, slug: true, name: true, altegioLocationIds: true },
    });
    const owner = new Map<number, { id: string; slug: string; name: string }>();
    for (const t of tenants) {
      for (const loc of ((t.altegioLocationIds as unknown[]) ?? [])) {
        const n = Number(loc);
        if (Number.isFinite(n)) owner.set(n, { id: t.id, slug: t.slug, name: t.name });
      }
    }
    return { configured: true, locations: locations.map((l) => ({ ...l, takenBy: owner.get(l.id) ?? null })) };
  });

  // PUT /admin/platform/altegio — partner-токен + user-токен системного юзера приложения.
  app.put('/admin/platform/altegio', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const Body = z.object({ partnerToken: z.string().min(10), userToken: z.string().min(10) });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request' });
    return await saveAltegioPlatformTokens(r.data.partnerToken, r.data.userToken);
  });

  // GET /admin/platform/evolution — живость Evolution API (лёгкий запрос, таймаут 5 с — isHealthy)
  // и счётчики инстансов WhatsApp из таблицы instances без удалённых. needsQr = все не-connected:
  // их клиенту нужно привязать заново (QR или переподключение).
  app.get('/admin/platform/evolution', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const [reachable, total, connected] = await Promise.all([
      evolution.isHealthy(),
      prisma.instance.count({ where: { deletedAt: null } }),
      prisma.instance.count({ where: { deletedAt: null, status: 'connected' } }),
    ]);
    return { ok: true, reachable, instances: { total, connected, needsQr: total - connected } };
  });

  // GET /admin/platform/telegram — боты: только факт «настроен / не настроен».
  // Сами токены и chat id наружу не отдаём никогда (секреты в env, не в UI).
  app.get('/admin/platform/telegram', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    return {
      alerts: { configured: isTelegramConfigured() },
      reports: { configured: isReportBotConfigured() },
    };
  });

  // POST /admin/tenants/:id/altegio — привязать филиалы сети к тенанту: сохранить список,
  // переключить crmType, гарантировать входящий вебхук kind='altegio'. READ-ONLY протокол:
  // события в филиалах включаются САМИ фактом установки приложения — сервис ничего
  // в Altegio не пишет (hooks_settings не трогаем, см. docs/altegio-readonly-protocol.md).
  app.post('/admin/tenants/:id/altegio', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({ locationIds: z.array(z.number().int().positive()).min(1) });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request' });
    return await bindAltegioLocations(id, r.data.locationIds);
  });

  // POST /admin/tenants/:id/test/altegio — проверка подключения (список филиалов).
  app.post('/admin/tenants/:id/test/altegio', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const adapter = await createAltegioAdapter(id);
      return await adapter.testConnection();
    } catch (e) {
      return reply.code(200).send({ ok: false, error: (e as Error).message });
    }
  });

  // ── Конструктор этапов Altegio ──────────────────────────────────────────────

  // GET /admin/tenants/:id/altegio/stages — статусы + текущий/дефолтный маппинг + доп. критерии.
  app.get('/admin/tenants/:id/altegio/stages', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const { loadAltegioConfig } = await import('../services/altegio-funnel.ts');
    const { ALTEGIO_STATUSES, ALTEGIO_DEFAULT_STAGE_CONFIG } = await import('../connectors/altegio-adapter.ts');
    const { stage, extra } = await loadAltegioConfig(id).catch(() => ({
      stage: ALTEGIO_DEFAULT_STAGE_CONFIG, extra: {},
    }));
    return { statuses: ALTEGIO_STATUSES, config: stage, extra, defaults: ALTEGIO_DEFAULT_STAGE_CONFIG };
  });

  // PUT /admin/tenants/:id/altegio/stages — сохранить маппинг (qualifiedStatusIds — многовыбор-
  // порог; wonStatusId/lossStatusId/saleStatusId — по одному) + доп. критерии продажи.
  app.put('/admin/tenants/:id/altegio/stages', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      qualifiedStatusIds: z.array(z.string()).min(1),
      wonStatusId: z.string().nullable(),
      lossStatusId: z.string().nullable(),
      saleStatusId: z.string().nullable(),
      extra: z.object({
        saleRequiresPayment: z.boolean().optional(),
        minSaleAmount: z.number().int().nonnegative().optional(),
      }).optional(),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });

    const { ALTEGIO_STATUSES } = await import('../connectors/altegio-adapter.ts');
    const valid = new Set(ALTEGIO_STATUSES.map((s) => s.id));
    const q = r.data.qualifiedStatusIds;
    if (q.some((s) => !valid.has(s))) return reply.code(400).send({ error: 'неизвестный статус в qualifiedStatusIds' });
    // продажа ⊆ квал: won-этап обязан лежать не раньше порога квала (правило classifyDeal:
    // won всегда qualified). Если оператор отметил продажу раньше квала — дополняем порог.
    let qualified = q;
    const wonStatus = ALTEGIO_STATUSES.find((s) => s.id === r.data.wonStatusId);
    if (wonStatus) {
      const fromSort = wonStatus.sort;
      const mustQualify = ALTEGIO_STATUSES.filter((s) => s.sort >= fromSort && s.kind !== 'loss').map((s) => s.id);
      qualified = [...new Set([...qualified, ...mustQualify])];
    }
    for (const field of ['lossStatusId'] as const) {
      const v = r.data[field];
      if (v != null && !valid.has(v)) return reply.code(400).send({ error: `неизвестный статус в ${field}` });
    }

    await prisma.amoPipelineConfig.upsert({
      where: { tenantId_pipelineId: { tenantId: id, pipelineId: 0 } },
      create: {
        tenantId: id, pipelineId: 0, pipelineName: 'Altegio · Записи',
        qualifiedStatusIds: qualified,
        wonStatusId: r.data.wonStatusId != null ? Number(r.data.wonStatusId) : null,
        lossStatusId: r.data.lossStatusId != null ? Number(r.data.lossStatusId) : null,
        saleStatusId: r.data.saleStatusId,
        trackedStageIds: qualified,
      },
      update: {
        qualifiedStatusIds: qualified,
        wonStatusId: r.data.wonStatusId != null ? Number(r.data.wonStatusId) : null,
        lossStatusId: r.data.lossStatusId != null ? Number(r.data.lossStatusId) : null,
        saleStatusId: r.data.saleStatusId,
        trackedStageIds: qualified,
      },
    });
    if (r.data.extra) {
      // taplinkPrefixes живут в том же JSON, но форма конструктора их не присылает — не затираем
      // (иначе сохранение этапов молча убирает строки Taplink с дашборда салона).
      const cur = await prisma.tenant.findUnique({ where: { id }, select: { altegioExtra: true } });
      const taplinkPrefixes = (cur?.altegioExtra as { taplinkPrefixes?: string[] } | null)?.taplinkPrefixes;
      await prisma.tenant.update({ where: { id }, data: { altegioExtra: taplinkPrefixes ? { ...r.data.extra, taplinkPrefixes } : r.data.extra } });
      invalidateTenantCache();
    }
    log.info({ tenantId: id, qualified }, 'altegio stage config saved');
    return { ok: true, qualifiedStatusIds: qualified };
  });

  // POST /admin/tenants/:id/altegio/recalc { days } — ретро-пересчёт по текущему маппингу:
  // прогоняет записи за N дней заново. Проставляет ПРОПУЩЕННЫЕ квалы/продажи; уже выставленные
  // не снимает (qualifiedAt CAS-семантика, источник может быть не только Altegio).
  app.post('/admin/tenants/:id/altegio/recalc', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({ days: z.number().int().min(1).max(90).default(30) });
    const r = Body.safeParse(req.body ?? {});
    if (!r.success) return reply.code(400).send({ error: 'bad request' });
    const { recalcAltegioTenant } = await import('../connectors/altegio-apply.ts');
    try {
      const res = await recalcAltegioTenant(id, r.data.days);
      return { ok: true, days: r.data.days, ...res };
    } catch (e) {
      return reply.code(200).send({ ok: false, error: (e as Error).message });
    }
  });

  // ---- POST /admin/tenants ----
  app.post('/admin/tenants', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    // Окно «Новый проект» показывает ответ как есть, поэтому каждая ошибка по-русски: причина и что делать.
    const body = (req.body ?? {}) as { name?: unknown; slug?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return reply.code(400).send({ error: 'Впишите название проекта' });
    if (name.length > 100) return reply.code(400).send({ error: 'Название длиннее 100 символов. Сократите его' });
    const typed = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
    if (typed) {
      if (!/^[a-z0-9-]+$/.test(typed)) {
        return reply.code(400).send({ error: 'Ссылка может состоять только из латинских букв, цифр и дефиса. Например: mir-detstva' });
      }
      if (typed.length < 2) return reply.code(400).send({ error: 'Ссылка слишком короткая. Впишите не меньше двух символов' });
      if (typed.length > 50) return reply.code(400).send({ error: 'Ссылка длиннее 50 символов. Сократите её' });
      if (RESERVED_SLUGS.has(typed)) return reply.code(400).send({ error: `Ссылка ${typed} занята служебным адресом. Впишите другую латиницей` });
    }
    const fromName = slugFromName(name);
    // Собранная из названия служебная ссылка («Help» → help) получает -2, как занятая
    const baseSlug = typed || (RESERVED_SLUGS.has(fromName) ? `${fromName}-2` : fromName);
    if (baseSlug.length < 2) {
      return reply.code(400).send({ error: 'Из названия не получилось собрать ссылку. Впишите её латиницей в поле «Ссылка»' });
    }
    const taken = (slug: string) => reply.code(409).send({ error: `Ссылка ${slug} уже занята. Впишите другую латиницей` });
    // Ссылку набрали руками и она занята: молча менять нельзя. Собранную из названия делаем свободной (-2, -3).
    if (typed && await prisma.tenant.findUnique({ where: { slug: typed } })) return taken(typed);
    const apiKey = genApiKey();
    for (let attempt = 0; attempt < 3; attempt++) {
      const slug = typed || await uniqueSlug(baseSlug);
      try {
        const t = await prisma.tenant.create({
          // apiKeyHmac — поисковый индекс, apiKeyEnc — чтобы показать ключ в админке позже (hmac односторонний).
          data: { name, slug, apiKeyHmac: hmacKey(apiKey), apiKeyEnc: encrypt(apiKey) },
        });
        log.info({ tenantId: t.id, slug }, 'tenant created');
        // RAW apiKey возвращаем только тут — больше нигде; админ должен скопировать.
        return { tenant: serializeTenant(t), apiKey };
      } catch (e) {
        // Два создания одновременно взяли одну ссылку: уникальный индекс отбил второе.
        if ((e as { code?: string }).code !== 'P2002') throw e;
        if (typed) return taken(typed);
      }
    }
    return reply.code(409).send({ error: 'Не получилось подобрать свободную ссылку. Впишите её латиницей в поле «Ссылка»' });
  });

  // ---- GET /admin/tenants/:id ----
  app.get('/admin/tenants/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id } });
    if (!t) return reply.code(404).send({ error: 'not found' });

    // bonus: счётчики
    const [instances, conversations] = await Promise.all([
      prisma.instance.count({ where: { tenantId: id, deletedAt: null } }),
      prisma.conversation.count({
        where: {
          tenantId: id,
          firstMessageAt: { gte: new Date(Date.now() - 7 * 86400_000) },
        },
      }),
    ]);
    const hasPlatform = !!(await getPlatformFbToken().catch(() => null));
    return {
      tenant: serializeTenant(t, hasPlatform),
      stats: { instances, conversations7d: conversations },
    };
  });

  // ---- PATCH /admin/tenants/:id ----
  app.patch('/admin/tenants/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      name: z.string().min(1).max(100).optional(),
      shortName: z.string().trim().max(16).optional().nullable(), // пусто или null = берём name
      fbAdAccounts: z.array(
        z.string().trim().transform(s => /^\d+$/.test(s) ? `act_${s}` : s)
          .refine(s => /^act_\d+$/.test(s), { message: 'формат act_xxx или просто цифры' }),
      ).optional(),
      tgAlertChatId: z.string().optional().nullable(),
      siteDomain: z.string().optional().nullable(),
      active: z.boolean().optional(),
      analyticsSince: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(), // null = авто
    });
    // crmType здесь НЕ меняется: источник записей выставляется только подключением интеграции группы
    // records_source (ТЗ этап 3 §2), иначе воронка клиента молча пересчитается по другому источнику.
    if (req.body && typeof req.body === 'object' && 'crmType' in (req.body as object)) {
      return reply.code(400).send({ error: 'crmType меняется только подключением источника записей' });
    }
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });

    const data: any = {};
    if (r.data.name !== undefined) data.name = r.data.name;
    if (r.data.shortName !== undefined) data.shortName = r.data.shortName ? r.data.shortName : null;
    if (r.data.fbAdAccounts !== undefined) data.fbAdAccounts = r.data.fbAdAccounts as any;
    if (r.data.tgAlertChatId !== undefined) data.tgAlertChatId = r.data.tgAlertChatId;
    if (r.data.siteDomain !== undefined) data.siteDomain = r.data.siteDomain;
    if (r.data.active !== undefined) data.active = r.data.active;
    if (r.data.analyticsSince !== undefined) data.analyticsSince = r.data.analyticsSince ? new Date(`${r.data.analyticsSince}T00:00:00Z`) : null;

    const t = await prisma.tenant.update({ where: { id }, data });
    invalidateTenantCache();
    return { tenant: serializeTenant(t) };
  });

  // ---- DELETE /admin/tenants/:id (soft) ----
  app.delete('/admin/tenants/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    await prisma.tenant.update({
      where: { id },
      data: { deletedAt: new Date(), active: false },
    });
    invalidateTenantCache();
    log.info({ tenantId: id }, 'tenant soft-deleted');
    return { ok: true };
  });

  // ---- POST /admin/tenants/:id/api-key/rotate ----
  app.post('/admin/tenants/:id/api-key/rotate', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const apiKey = genApiKey();
    await prisma.tenant.update({ where: { id }, data: { apiKeyHmac: hmacKey(apiKey), apiKeyEnc: encrypt(apiKey) } });
    invalidateTenantCache();
    log.info({ tenantId: id }, 'api-key rotated');
    return { apiKey };
  });

  // ---- PUT /admin/tenants/:id/secrets/fb ----
  app.put('/admin/tenants/:id/secrets/fb', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({ token: z.string().min(20) });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request' });
    await prisma.tenant.update({
      where: { id },
      data: { fbAccessTokenEnc: encrypt(r.data.token) },
    });
    invalidateTenantCache();
    log.info({ tenantId: id }, 'fb token updated');
    return { ok: true };
  });

  // ---- PUT /admin/tenants/:id/secrets/amo ----
  app.put('/admin/tenants/:id/secrets/amo', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      subdomain: z
        .string()
        .min(1)
        .regex(/^[a-z0-9-]+\.amocrm\.(ru|com)$/, 'формат: <name>.amocrm.ru'),
      integrationId: z.string().min(10),
      clientSecret: z.string().min(20),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) {
      return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    }
    await prisma.tenant.update({
      where: { id },
      data: {
        amoSubdomain: r.data.subdomain,
        amoIntegrationId: r.data.integrationId,
        amoClientSecretEnc: encrypt(r.data.clientSecret),
      },
    });
    invalidateTenantCache();
    log.info({ tenantId: id, subdomain: r.data.subdomain }, 'amo secrets updated');
    return { ok: true };
  });

  // ---- POST /admin/tenants/:id/test/fb ----
  app.post('/admin/tenants/:id/test/fb', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    return await testFbToken(id);
  });

  // ---- POST /admin/tenants/:id/test/amo ----
  app.post('/admin/tenants/:id/test/amo', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const client = await getTenantAmoClient(id);
      return await client.testConnection();
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  // ---- GET /admin/tenants/:id/amo/connect ----
  // Редирект на amocrm.ru/oauth — открывать через target=_blank или popup,
  // чтобы redirect_uri callback мог постить message в opener (Phase 7 UI).
  app.get('/admin/tenants/:id/amo/connect', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    try {
      const url = buildAuthorizeUrl(t);
      return reply.redirect(url);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  // ---- GET /amo/oauth/callback ----
  // ПУБЛИЧНЫЙ (без cookie auth) — Amo вернёт пользователя сюда. Защита от CSRF:
  // state подписан HMAC-SHA256 на SESSION_SECRET + 30-минутный TTL (см. signState
  // / verifyState в amo-oauth.ts). Подделать или переиграть старый state нельзя.
  app.get('/amo/oauth/callback', async (req, reply) => {
    const q = req.query as { code?: string; state?: string; referer?: string; error?: string };
    if (q.error) {
      return reply.type('text/html').send(callbackHtml(false, `Amo вернул ошибку: ${q.error}`));
    }
    if (!q.code || !q.state) {
      return reply.code(400).type('text/html').send(callbackHtml(false, 'отсутствуют code или state'));
    }
    const verified = verifyState(q.state);
    if (!verified) {
      log.warn({ stateLen: q.state.length, referer: q.referer }, 'invalid or expired oauth state');
      return reply
        .code(400)
        .type('text/html')
        .send(callbackHtml(false, 'state-параметр невалиден или истёк (>30 мин). Запустите авторизацию заново.'));
    }
    try {
      await exchangeCodeForTokens(verified.tenantId, q.code, q.referer);
      log.info({ tenantId: verified.tenantId, referer: q.referer }, 'amo oauth completed');
      return reply.type('text/html').send(callbackHtml(true));
    } catch (e) {
      log.warn({ tenantId: verified.tenantId, err: (e as Error).message }, 'amo oauth callback failed');
      return reply
        .code(500)
        .type('text/html')
        .send(callbackHtml(false, (e as Error).message));
    }
  });

  // ---- PUT /admin/tenants/:id/secrets/amo-token (долгосрочный токен, без OAuth) ----
  app.put('/admin/tenants/:id/secrets/amo-token', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      subdomain: z.string().min(1)
        .transform(s => s.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase())
        .refine(s => /^[a-z0-9-]+\.amocrm\.(ru|com)$/.test(s), { message: 'формат: <name>.amocrm.ru' }),
      token: z.string().min(20),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    await prisma.tenant.update({
      where: { id },
      data: {
        amoSubdomain: r.data.subdomain,
        amoAccessTokenEnc: encrypt(r.data.token),
        // Долгосрочный токен: срок далеко в будущем — getAccessToken не пытается рефрешить.
        amoTokenExpiresAt: new Date('2035-01-01T00:00:00.000Z'),
        amoRefreshTokenEnc: null,
      },
    });
    invalidateTenantCache();
    log.info({ tenantId: id, subdomain: r.data.subdomain }, 'amo long-term token saved');
    return { ok: true };
  });

  // ---- GET /admin/tenants/:id/whatsapp — инстансы tenant'а ----
  app.get('/admin/tenants/:id/whatsapp', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const instances = await prisma.instance.findMany({
      where: { tenantId: id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    // Reconcile-on-read: не-connected сверяем с живым состоянием Evolution (ловит
    // пропущенный CONNECTION_UPDATE-webhook — «Обновить статус» в админке видит правду).
    for (const i of instances) {
      if (i.status === 'connected' || i.kind === 'waba') continue;   // waba — Cloud API, у Evolution его нет
      const state = mapState(await evolution.getConnectionState(i.instanceName));
      if (state === 'connected') {
        await prisma.instance.update({
          where: { id: i.id },
          data: { status: 'connected', qrCode: null, pairingCode: null, lastConnectedAt: new Date() },
        }).catch(() => {});
        i.status = 'connected';
      }
    }
    return {
      instances: instances.map(i => ({
        id: i.id,
        instanceName: i.instanceName,
        status: i.status,
        phoneNumber: i.phoneNumber,
        pairingCode: i.status === 'connected' ? null : i.pairingCode,
        connectUrl: i.status === 'connected' ? null : `${publicBase()}/wa/connect/${makeConnectToken(i.id)}`,
        lastConnectedAt: i.lastConnectedAt,
      })),
    };
  });

  // ---- POST /admin/tenants/:id/whatsapp/connect — инстанс под tenant.
  //      Без number → QR-режим (публичная ссылка клиенту). С number → phone-pair (8-значный код). ----
  app.post('/admin/tenants/:id/whatsapp/connect', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id } });
    if (!t) return reply.code(404).send({ error: 'tenant not found' });
    const Body = z.object({
      number: z.string()
        .transform(s => s.replace(/\D/g, ''))
        .refine(s => s === '' || (s.length >= 10 && s.length <= 15), { message: 'номер: 10-15 цифр' })
        .optional(),
    });
    const r = Body.safeParse(req.body ?? {});
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    const number = r.data.number && r.data.number.length ? r.data.number : undefined;
    // Мульти-устройство: connected-инстансы НЕ трогаем (второй номер добавляется рядом с первым),
    // гасим только брошенные попытки (connecting/error/disconnected), чтобы они не копились.
    // Жёсткий unlink (logout+delete, ошибки в лог). Дубль ОДНОГО номера ловит unlinkActiveByPhone ниже.
    const existing = await prisma.instance.findMany({ where: { tenantId: id, deletedAt: null } });
    for (const ex of instancesToRetireOnConnect(existing)) {
      await hardUnlink(ex.instanceName);
      await prisma.instance.update({ where: { id: ex.id }, data: { deletedAt: new Date(), status: 'disconnected' } });
    }
    // Phone-pair того же номера плодит связанные устройства → device_removed. Перед новым pair
    // снимаем активные инстансы с этим номером по всем тенантам (не только этого tenant'а).
    if (number) await unlinkActiveByPhone(number);
    const instanceName = `${t.slug}_${randomBytes(3).toString('hex')}`.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
    const webhookUrl = webhookCallbackUrl(config.WEBHOOK_PUBLIC_URL);
    try {
      const result = await evolution.createInstance({ instanceName, webhookUrl, number });
      const inst = await prisma.instance.create({
        data: {
          tenantId: id,
          instanceName,
          phoneNumber: number ?? null,
          webhookUrl,
          status: 'connecting',
          pairingCode: result.pairingCode ?? null,
          qrCode: result.qrCode ?? null,
          qrCodeExpiresAt: result.qrCode ? new Date(Date.now() + 45_000) : null,
        },
      });
      // Публичная (внешняя) база для ссылки клиенту — НЕ WEBHOOK_PUBLIC_URL (тот внутренний, для Evolution→нас).
      const connectUrl = `${publicBase()}/wa/connect/${makeConnectToken(inst.id)}`;
      log.info({ tenantId: id, instanceName, mode: number ? 'pair' : 'qr' }, 'tenant whatsapp connect');
      return {
        ok: true, instanceId: inst.id, instanceName, mode: number ? 'pair' : 'qr',
        pairingCode: result.pairingCode ?? null, qrCode: result.qrCode ?? null, connectUrl,
      };
    } catch (e) {
      log.error({ tenantId: id, err: (e as Error).message }, 'tenant whatsapp connect failed');
      return reply.code(500).send({ error: 'evolution create failed', message: (e as Error).message });
    }
  });

  // ---- POST /admin/tenants/:id/whatsapp/:instanceId/reconnect — оживить СУЩЕСТВУЮЩИЙ инстанс ----
  // В отличие от /connect НЕ удаляет инстанс: auth-state в volume сохраняется, поэтому если
  // pair жив — Evolution просто резюмирует сессию (без QR); если pair слетел — вернётся свежий QR.
  app.post('/admin/tenants/:id/whatsapp/:instanceId/reconnect', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, instanceId } = req.params as { id: string; instanceId: string };
    const inst = await prisma.instance.findFirst({ where: { id: instanceId, tenantId: id, deletedAt: null } });
    if (!inst) return reply.code(404).send({ error: 'instance not found' });
    if (inst.kind === 'waba') return reply.code(400).send({ error: 'Номер на WhatsApp Cloud API подключается вебхуком Meta, переподключение не нужно' });
    try {
      // Без number: QR-ссылка — путь восстановления. phoneNumber затирается webhook'ом из ownerJid
      // у ЛЮБОГО подключения, так что number здесь включал бы pair-режим даже для QR-клиентов.
      const r = await evolution.connect(inst.instanceName);
      // Evolution ничего не выдал (ни QR, ни pairing) — pair жив, сессия резюмирована.
      // Сверяем реальное состояние, чтобы живой инстанс не пометить 'connecting'
      // (иначе он выпадает из watchdog-мониторинга до следующего reconcile-on-read).
      let status = 'connecting';
      if (!r.qrCode && !r.pairingCode) {
        const state = mapState(await evolution.getConnectionState(inst.instanceName));
        if (state === 'connected') status = 'connected';
      }
      await prisma.instance.update({
        where: { id: inst.id },
        data: {
          status,
          qrCode: r.qrCode ?? null,
          qrCodeExpiresAt: r.qrCode ? new Date(Date.now() + 45_000) : null,
          pairingCode: r.pairingCode ?? null,
          lastConnectedAt: status === 'connected' ? new Date() : undefined,
        },
      });
      const connectUrl = `${publicBase()}/wa/connect/${makeConnectToken(inst.id)}`;
      log.info({ tenantId: id, instanceName: inst.instanceName, status, needsQr: !!r.qrCode }, 'tenant whatsapp reconnect');
      return { ok: true, status, qrCode: r.qrCode ?? null, pairingCode: r.pairingCode ?? null, connectUrl };
    } catch (e) {
      log.error({ tenantId: id, instanceName: inst.instanceName, err: (e as Error).message }, 'tenant whatsapp reconnect failed');
      // Инстанс удалён руками из Evolution → 404: подсказываем явно, а не общим 502.
      if ((e as any).status === 404) {
        return reply.code(409).send({ error: 'instance missing in evolution', message: 'Инстанс отсутствует в Evolution — нажмите «Отключить» и создайте подключение заново.' });
      }
      return reply.code(502).send({ error: 'evolution connect failed', message: (e as Error).message });
    }
  });

  // ---- POST /admin/tenants/:id/whatsapp/:instanceId/disconnect — logout + удалить ----
  app.post('/admin/tenants/:id/whatsapp/:instanceId/disconnect', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, instanceId } = req.params as { id: string; instanceId: string };
    const inst = await prisma.instance.findFirst({ where: { id: instanceId, tenantId: id } });
    if (!inst) return reply.code(404).send({ error: 'instance not found' });
    // Evolution-вызовы best-effort: даже если упадут (deleteInstance ре-throw'ит не-404),
    // soft-delete в БД ДОЛЖЕН пройти — иначе инстанс «застрянет» (в БД активен, в Evo разлогинен).
    if (inst.kind !== 'waba') await evolution.logout(inst.instanceName).catch(() => {});
    if (inst.kind !== 'waba') await evolution.deleteInstance(inst.instanceName).catch((e: unknown) =>
      log.warn({ err: (e as Error).message, instanceName: inst.instanceName }, 'evolution delete failed (ignored)'));
    await prisma.instance.update({
      where: { id: instanceId },
      data: { deletedAt: new Date(), status: 'disconnected' },
    });
    log.info({ tenantId: id, instanceName: inst.instanceName }, 'tenant whatsapp disconnect');
    return { ok: true };
  });

  // ---- GET /admin/tenants/:id/amo/pipelines — воронки+этапы из amoCRM + сохранённый конфиг ----
  app.get('/admin/tenants/:id/amo/pipelines', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const client = await getTenantAmoClient(id);
      const pipelines = await client.fetchPipelines();
      const saved = await prisma.amoPipelineConfig.findMany({ where: { tenantId: id } });
      const savedMap: Record<string, { qualifiedStatusIds: number[]; wonStatusId: number | null; lossStatusId: number | null }> = {};
      for (const s of saved) {
        savedMap[String(s.pipelineId)] = {
          qualifiedStatusIds: (s.qualifiedStatusIds as number[]) || [],
          wonStatusId: s.wonStatusId,
          lossStatusId: s.lossStatusId,
        };
      }
      return { pipelines, saved: savedMap };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  // ---- PUT /admin/tenants/:id/amo/pipelines-config — сохранить этапы (квал/won/loss) ----
  app.put('/admin/tenants/:id/amo/pipelines-config', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      pipelines: z.array(z.object({
        pipelineId: z.coerce.number().int(),
        pipelineName: z.string().default(''),
        qualifiedStatusIds: z.array(z.coerce.number().int()).default([]),
        wonStatusId: z.coerce.number().int().nullable().optional(),
        lossStatusId: z.coerce.number().int().nullable().optional(),
      })).min(1),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    for (const p of r.data.pipelines) {
      await prisma.amoPipelineConfig.upsert({
        where: { tenantId_pipelineId: { tenantId: id, pipelineId: p.pipelineId } },
        create: {
          tenantId: id, pipelineId: p.pipelineId, pipelineName: p.pipelineName,
          qualifiedStatusIds: p.qualifiedStatusIds as unknown as object,
          wonStatusId: p.wonStatusId ?? null, lossStatusId: p.lossStatusId ?? null,
        },
        update: {
          pipelineName: p.pipelineName,
          qualifiedStatusIds: p.qualifiedStatusIds as unknown as object,
          wonStatusId: p.wonStatusId ?? null, lossStatusId: p.lossStatusId ?? null,
        },
      });
    }
    invalidateTenantCache();
    log.info({ tenantId: id, count: r.data.pipelines.length }, 'amo pipeline config saved');
    return { ok: true };
  });

  // ---- POST /admin/tenants/:id/amo/reconcile — ручной прогон per-tenant Amo-синка ----
  app.post('/admin/tenants/:id/amo/reconcile', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const { runTenantReconcile } = await import('../jobs/tenant-amo-reconcile.ts');
      return await runTenantReconcile(id);
    } catch (e) {
      return reply.code(500).send({ error: (e as Error).message });
    }
  });

  // ---- POST /admin/tenants/:id/amo/webhook — подписать наш URL в amoCRM (add_lead + status_lead) ----
  // Без этой подписки amo не шлёт события → квал доезжает только ежечасным сканом (задержка до часа).
  app.post('/admin/tenants/:id/amo/webhook', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const { ensureAmoWebhook } = await import('../services/amo-webhook.ts');
      return await ensureAmoWebhook(id);
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  // ---- PUT /admin/tenants/:id/secrets/tiktok — подключить TikTok-кабинет ----
  app.put('/admin/tenants/:id/secrets/tiktok', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      appId: z.string().trim().min(1),
      secret: z.string().trim().min(1),
      // Один или несколько advertiser_id через запятую (мульти-каб TikTok): "123" или "123, 456".
      advertiserId: z.string().trim().regex(/^\d+(\s*,\s*\d+)*$/, 'advertiser_id — цифры (несколько через запятую)'),
      authCode: z.string().trim().optional(),
      accessToken: z.string().trim().optional(),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: r.error.issues[0]?.message || 'bad request' });
    if (!r.data.authCode && !r.data.accessToken) return reply.code(400).send({ error: 'нужен auth_code или готовый access_token' });
    const advertisers = [...new Set(r.data.advertiserId.split(',').map(s => s.trim()).filter(Boolean))];

    const TT = 'https://business-api.tiktok.com/open_api/v1.3';
    let token = r.data.accessToken;
    if (!token && r.data.authCode) {
      const ex: any = await fetch(`${TT}/oauth2/access_token/`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: r.data.appId, secret: r.data.secret, auth_code: r.data.authCode }),
        signal: AbortSignal.timeout(15_000),
      }).then(x => x.json()).catch(() => ({ code: -1 }));
      if (ex.code !== 0 || !ex?.data?.access_token) return reply.code(400).send({ error: `TikTok: обмен auth_code не удался (${ex.message || ex.code})` });
      token = ex.data.access_token;
    }
    const info: any = await fetch(`${TT}/advertiser/info/?advertiser_ids=${encodeURIComponent(JSON.stringify(advertisers))}&fields=${encodeURIComponent(JSON.stringify(['advertiser_id', 'name', 'currency']))}`, { headers: { 'Access-Token': token! }, signal: AbortSignal.timeout(15_000) }).then(x => x.json()).catch(() => ({}));
    const list: any[] = info?.data?.list ?? [];
    const okIds = new Set(list.filter(a => a?.name).map(a => String(a.advertiser_id)));
    const bad = advertisers.filter(a => !okIds.has(a));
    if (bad.length) return reply.code(400).send({ error: `TikTok: токен или advertiser_id не прошли проверку (${bad.join(', ')}) — открой кабинет ещё раз` });

    await prisma.tenant.update({
      where: { id },
      data: {
        tiktokAppId: r.data.appId,
        tiktokSecretEnc: encrypt(r.data.secret),
        tiktokAccessTokenEnc: encrypt(token!),
        tiktokAdvertiserId: advertisers[0], // legacy single = первый
        tiktokAdvertiserIds: advertisers as unknown as object, // мульти-каб
      },
    });
    invalidateTenantCache();
    return { ok: true, advertisers: list.filter(a => a?.name).map(a => a.name), currency: list[0]?.currency };
  });

  // ---- DELETE /admin/tenants/:id/secrets/tiktok — отключить ----
  app.delete('/admin/tenants/:id/secrets/tiktok', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    await prisma.tenant.update({ where: { id }, data: { tiktokAppId: null, tiktokSecretEnc: null, tiktokAccessTokenEnc: null, tiktokAdvertiserId: null, tiktokAdvertiserIds: [] } });
    invalidateTenantCache();
    return { ok: true };
  });

  // ============ Bitrix24 (входящий вебхук token-URL) ============

  // PUT /admin/tenants/:id/secrets/bitrix — сохранить URL входящего вебхука Bitrix.
  app.put('/admin/tenants/:id/secrets/bitrix', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({ webhookUrl: z.string().url() });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    try {
      return await saveBitrixWebhook(id, r.data.webhookUrl);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  // POST /admin/tenants/:id/test/bitrix — проверка подключения (crm.deal.list limit 1).
  app.post('/admin/tenants/:id/test/bitrix', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const adapter = await createBitrixAdapter(id);
      return await adapter.testConnection();
    } catch (e) {
      return reply.code(200).send({ ok: false, error: (e as Error).message });
    }
  });

  // GET /admin/tenants/:id/bitrix/deal-fields — enum-поля сделки (для выбора поля «причина отказа»).
  // Отдаём только enumeration-userfields: причина отказа всегда список значений, а не строка/число.
  app.get('/admin/tenants/:id/bitrix/deal-fields', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const adapter = await createBitrixAdapter(id);
      if (!adapter.fetchDealFields) return { fields: [] };
      const raw = await adapter.fetchDealFields();
      return { fields: pickEnumDealFields(raw) };
    } catch (e) {
      log.warn({ tenantId: id, err: (e as Error).message }, 'bitrix deal-fields failed');
      return reply.code(502).send({ error: 'не удалось получить поля из Bitrix' });
    }
  });

  // PUT /admin/tenants/:id/bitrix/loss-reason-field — выбрать/очистить поле причины отказа.
  app.put('/admin/tenants/:id/bitrix/loss-reason-field', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    // '' → очистить (разбивка выключена). Непустое — валидируем как id поля (буквы/цифры/_), чтобы
    // не записать произвольную строку, которую адаптер потом подставит в select.
    const Body = z.object({ field: z.string().regex(/^$|^[A-Za-z0-9_]+$/) });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    await prisma.tenant.update({ where: { id }, data: { bitrixLossReasonField: r.data.field || null } });
    invalidateTenantCache();
    log.info({ tenantId: id, field: r.data.field || null }, 'bitrix loss-reason field set');
    return { ok: true, field: r.data.field || null };
  });

  // PUT /admin/tenants/:id/bitrix/utm-writeback — вкл/выкл запись UTM-меток FB в сделки Bitrix.
  // Это ЗАПИСЬ в живой CRM (см. jobs/bitrix-utm-writeback): по умолчанию выкл, включается осознанно.
  app.put('/admin/tenants/:id/bitrix/utm-writeback', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({ enabled: z.boolean() });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    await prisma.tenant.update({ where: { id }, data: { bitrixUtmWriteback: r.data.enabled } });
    invalidateTenantCache();
    log.info({ tenantId: id, enabled: r.data.enabled }, 'bitrix utm-writeback toggled');
    return { ok: true, enabled: r.data.enabled };
  });

  // ============ CAPI (Meta Conversions API) — события квал/продажа в пиксель ============

  // GET /admin/tenants/:id/capi/pixels — пиксели рекламного кабинета (для дропдауна выбора).
  app.get('/admin/tenants/:id/capi/pixels', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const accts = await getFbAdAccounts(id);
      if (!accts.length) return { pixels: [], error: 'нет рекламных кабинетов' };
      const pixels = await listPixels(id, accts[0]);
      return { pixels };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  // GET /admin/tenants/:id/capi/stages — этапы трекинга дашборда (квал + отслеживаемые + продажа)
  // с именами + предложенным именем события + сохранённым маппингом. Те же этапы, что на дашборде.
  app.get('/admin/tenants/:id/capi/stages', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const tt = await prisma.tenant.findUnique({ where: { id }, select: { capiEventMap: true } });
    const savedMap = (tt?.capiEventMap as Record<string, string>) || {};
    // Счётчик отправленных CAPI-событий по каждому этапу (из дедуп-таблицы).
    const grp = await prisma.capiSentEvent.groupBy({ by: ['stageId'], where: { tenantId: id }, _count: { _all: true } });
    const sentCount: Record<string, number> = {};
    for (const g of grp) sentCount[g.stageId] = g._count._all;
    try {
      const adapter = await getCrmAdapter(id);
      const pipelines = await adapter.fetchPipelines();
      const cfgs = await prisma.amoPipelineConfig.findMany({ where: { tenantId: id } });
      // Роль этапа из конфигурации дашборда (для бейджа): квал/продажа/отслеживаемый.
      const roleOf = new Map<string, string>();
      for (const c of cfgs) {
        for (const sid of ((c.qualifiedStatusIds as any[]) || []).map(String)) roleOf.set(sid, 'qual');
        for (const sid of ((c.trackedStageIds as any[]) || []).map(String)) if (!roleOf.has(sid)) roleOf.set(sid, 'tracked');
        if (c.saleStatusId) roleOf.set(String(c.saleStatusId), 'sale');
      }
      // Все этапы всех воронок клиента — воронку выбираешь дропдауном в UI, этапы тумблеришь сам.
      const out: any[] = [];
      for (const p of pipelines) {
        for (const s of [...p.statuses].sort((a, b) => a.sort - b.sort)) {
          out.push({
            id: s.id, name: s.name, pipeline: p.name, pipelineId: p.id, sort: s.sort,
            role: roleOf.get(s.id) || (s.kind === 'loss' ? 'loss' : s.kind === 'won' ? 'won' : ''),
            // Сохранённое имя длиннее 50 Meta не покажет — предлагаем годное (Luma 27.10.2026).
            event: savedMap[s.id] && savedMap[s.id].length <= META_EVENT_NAME_MAX ? savedMap[s.id] : suggestEvent(p.name, s.name),
            enabled: s.id in savedMap,
            sent: sentCount[s.id] || 0,
          });
        }
      }
      return { stages: out };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  // PUT /admin/tenants/:id/capi — сохранить конфиг (пиксель, карта этап→событие, вкл/выкл).
  app.put('/admin/tenants/:id/capi', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      enabled: z.boolean().optional(),
      pixelId: z.string().regex(/^\d*$/).optional(),
      eventMap: z.record(z.string(), z.string().max(META_EVENT_NAME_MAX, 'Название события длиннее 50 символов: Meta его не покажет')).optional(), // {stageId: eventName}
    });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    const data: Record<string, unknown> = {};
    if (r.data.enabled !== undefined) data.capiEnabled = r.data.enabled;
    if (r.data.pixelId !== undefined) data.capiPixelId = r.data.pixelId || null;
    if (r.data.eventMap !== undefined) {
      // пустые имена выкидываем (этап не шлём)
      const m: Record<string, string> = {};
      for (const [k, v] of Object.entries(r.data.eventMap)) if (v && v.trim()) m[k] = v.trim();
      data.capiEventMap = m;
    }
    await prisma.tenant.update({ where: { id }, data });
    invalidateTenantCache();
    log.info({ tenantId: id, enabled: data.capiEnabled, pixel: data.capiPixelId, stages: data.capiEventMap ? Object.keys(data.capiEventMap as object).length : undefined }, 'capi config saved');
    return { ok: true };
  });

  // POST /admin/tenants/:id/capi/test — проверка связи с пикселем.
  // Bitrix24: тестовое событие (первое из карты). Altegio (D2) и amoCRM: сухой прогон диспетчера
  // (dryRun runCapiDispatch — та же логика, что у джобы): считаем, какие события ушли бы
  // в пиксель, ничего не отправляя. Параллельной реализации нет.
  app.post('/admin/tenants/:id/capi/test', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { slug: true, crmType: true, capiPixelId: true, capiEventMap: true } });
    if (!t || !CAPI_CRM_TYPES.includes(t.crmType)) return reply.code(400).send({ error: CAPI_CRM_ERROR });
    if (!t.capiPixelId) return reply.code(400).send({ error: 'Пиксель не задан: укажите ID пикселя на этой вкладке' });
    if (t.crmType !== 'bitrix24') {
      const r = await runCapiDispatch({ tenantSlug: t.slug, dryRun: true, ignoreEnabled: true }); // проверка ДО включения отправки
      log.info({ tenantId: id, crm: t.crmType, events: r.sent, deals: r.deals }, 'capi dry-run test');
      return {
        ok: true, dryRun: true, events: r.sent, deals: r.deals, byEvent: r.byEvent, skippedOld: r.skippedOld,
        ...(r.tenants === 0 ? { note: 'событий не нашлось: разметьте этапы на этой вкладке или у проекта ещё нет рекламных записей' } : {}),
      };
    }
    const map = (t.capiEventMap as Record<string, string>) || {};
    const eventName = Object.values(map)[0] || 'QualifiedLead';
    const conv = await prisma.conversation.findFirst({
      where: { tenantId: id, sourceAdId: { not: null }, contactPhone: { not: null } },
      select: { contactPhone: true, referralData: true },
      orderBy: { createdAt: 'desc' },
    });
    const ctwaClid = (conv?.referralData as any)?.ctwaClid || null;
    const ev = buildEvent({ eventName, phone: conv?.contactPhone || '+70000000000', ctwaClid, eventId: `capi-test-${Math.floor(Date.now() / 1000)}` });
    const res = await sendEvents(id, t.capiPixelId, [ev], 'TEST_ONAI');
    if (res.ok) return { ok: true, received: res.received, event: eventName, matchedBy: ctwaClid ? 'ctwa_clid' : 'phone' };
    return reply.code(502).send({ ok: false, error: res.error });
  });

  // POST /admin/tenants/:id/capi/dispatch — «догрузить сейчас»: разовый прогон диспетчера ЖИВЬЁМ по
  // включённым этапам (все ещё-не-отправленные события, датированные «сейчас»). Кнопка в UI.
  app.post('/admin/tenants/:id/capi/dispatch', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { slug: true, crmType: true, capiPixelId: true, capiEventMap: true } });
    // D2: Altegio и amoCRM обслуживаются той же джобой (ветки в runCapiDispatch) — гейт снят.
    if (!t || !CAPI_CRM_TYPES.includes(t.crmType)) return reply.code(400).send({ error: CAPI_CRM_ERROR });
    if (!t.capiPixelId) return reply.code(400).send({ error: 'Пиксель не задан: укажите ID пикселя на этой вкладке' });
    if (!t.capiEventMap || !Object.keys(t.capiEventMap as object).length) return reply.code(400).send({ error: 'включите хотя бы один этап' });
    // Отчёт о прогоне пишет само ядро runCapiDispatch (по факту отправки >0) — и для кнопки, и для крона.
    const r = await runCapiDispatch({ tenantSlug: t.slug, ignoreEnabled: true }); // ignoreEnabled: кнопка = явное действие; окно — по CRM, как у крона
    log.info({ tenantId: id, sent: r.sent, deals: r.deals }, 'capi manual dispatch');
    return { ok: true, sent: r.sent, deals: r.deals, alreadySent: r.alreadySent, skippedOld: r.skippedOld, windowDays: capiWindowDays(t.crmType), byEvent: r.byEvent };
  });

  // GET /admin/tenants/:id/capi/backfills — журнал прогонов «Догрузить историю» (сворачиваемые отчёты).
  app.get('/admin/tenants/:id/capi/backfills', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const runs = await prisma.capiBackfillRun.findMany({
      where: { tenantId: id }, orderBy: { createdAt: 'desc' }, take: 20,
    });
    return { runs };
  });

  // ============ CAPI без CRM (WhatsApp): события из переписок в пиксель (jobs/capi-dispatch.ts runCapiWa) ============
  //   GET  /admin/tenants/:id/capi-wa           — настройка, пиксель, есть ли CRM, счётчики, журнал последних 20 отправок
  //   PUT  /admin/tenants/:id/capi-wa           — {enabled?, pixelId?, events?, engagedMin?, adsOnly?}; включение ставит since=сейчас
  //   POST /admin/tenants/:id/capi-wa/test      — {testEventCode, event?} → «Тест событий» в Events Manager
  //   POST /admin/tenants/:id/capi-wa/backfill  — переписки за последние 7 дней (Meta принимает события до 7 дней)
  app.get('/admin/tenants/:id/capi-wa', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { crmType: true, amoAccessTokenEnc: true, bitrixWebhookUrlEnc: true, capiPixelId: true, capiWa: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const grp = await prisma.capiSentEvent.groupBy({ by: ['stageId'], where: { tenantId: id, dealId: { startsWith: 'wa:' } }, _count: { _all: true } });
    const log20 = await prisma.capiWaLog.findMany({ where: { tenantId: id }, orderBy: { createdAt: 'desc' }, take: 20 });
    return {
      noCrm: hasNoCrm(t), pixelId: t.capiPixelId, config: parseCapiWa(t.capiWa), configured: t.capiWa != null,
      sent: Object.fromEntries(grp.map((g) => [g.stageId, g._count._all])),
      log: log20.map((l) => ({ at: l.createdAt, event: l.eventName, key: l.eventKey, conversationId: l.conversationId, ok: l.ok, test: l.test, response: l.response })),
      standardEvents: META_STANDARD_EVENTS,
    };
  });

  app.put('/admin/tenants/:id/capi-wa', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { crmType: true, amoAccessTokenEnc: true, bitrixWebhookUrlEnc: true, capiWa: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    if (!hasNoCrm(t) && !(req.body as { withCrm?: boolean } | null)?.withCrm && !parseCapiWa(t.capiWa).withCrm) return reply.code(400).send({ error: 'У проекта подключена CRM: включите «Слать и при подключённой CRM», чтобы события переписок шли дополнительно к событиям CRM' });
    const Body = z.object({ pixelId: z.string().regex(/^\d*$/).optional() }).passthrough();
    const b = Body.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: 'bad request', message: 'ID пикселя — только цифры' });
    const prev = parseCapiWa(t.capiWa);
    const { pixelId, ...rest } = b.data as { pixelId?: string } & Record<string, unknown>;
    const merged = CapiWaConfig.safeParse({ ...prev, ...rest, events: { ...prev.events, ...((rest.events as object) ?? {}) }, since: prev.since });
    if (!merged.success) return reply.code(400).send({ error: 'bad request', message: merged.error.issues.map((i) => i.message).join('; ') });
    const cfg = merged.data;
    if (cfg.enabled && !prev.enabled) cfg.since = new Date().toISOString();   // только новые переписки с момента включения
    await prisma.tenant.update({ where: { id }, data: { capiWa: cfg as object, ...(pixelId !== undefined ? { capiPixelId: pixelId || null } : {}) } });
    invalidateTenantCache();
    log.info({ tenantId: id, enabled: cfg.enabled, events: cfg.events, engagedMin: cfg.engagedMin, adsOnly: cfg.adsOnly }, 'capi-wa config saved');
    return { ok: true, config: cfg };
  });

  app.post('/admin/tenants/:id/capi-wa/test', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const b = z.object({ testEventCode: z.string().trim().regex(/^[A-Za-z0-9_-]{3,40}$/, 'код из Events Manager → «Тест событий» (например TEST12345)'), event: z.enum(['start', 'engaged']).optional() }).safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: 'bad request', message: b.error.issues.map((i) => i.message).join('; ') });
    const r = await sendCapiWaTest(id, b.data.testEventCode, b.data.event ?? 'start');
    log.info({ tenantId: id, ok: r.ok, event: r.eventName, matchedBy: r.matchedBy }, 'capi-wa test event');
    return r.ok ? r : reply.code(502).send(r);
  });

  app.post('/admin/tenants/:id/capi-wa/backfill', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const t = await prisma.tenant.findUnique({ where: { id }, select: { crmType: true, amoAccessTokenEnc: true, bitrixWebhookUrlEnc: true, capiPixelId: true, capiWa: true } });
    if (!t || !waAllowed(t)) return reply.code(400).send({ error: 'Режим только для проектов без CRM (или с включённым «и при CRM»)' });
    if (!t.capiPixelId) return reply.code(400).send({ error: 'Пиксель не задан' });
    const r = await runCapiWa({ tenantId: id, ignoreEnabled: true, since: new Date(Date.now() - 7 * 86_400_000) });
    log.info({ tenantId: id, ...r }, 'capi-wa backfill 7d');
    return { ok: true, ...r };
  });

  // ============ WhatsApp Cloud API (WABA): номер параллельно с провайдером (handlers/wa-cloud.ts, services/waba.ts) ============
  //   GET  /admin/tenants/:id/waba                      — номера проекта на Cloud API: Callback URL, verify token, последний вебхук
  //   PUT  /admin/tenants/:id/waba                      — {wabaId, phoneNumberId, displayPhone?, appSecret?, providerName?}
  //   POST /admin/tenants/:id/waba/:instanceId/subscribe — подписать приложение токена проекта на WABA (POST /{waba}/subscribed_apps)
  app.get('/admin/tenants/:id/waba', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const rows = await prisma.instance.findMany({ where: { tenantId: id, kind: 'waba', deletedAt: null }, orderBy: { createdAt: 'asc' } });
    return { numbers: rows.map(wabaView) };
  });

  app.put('/admin/tenants/:id/waba', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const b = z.object({
      wabaId: z.string().trim().regex(/^\d{5,25}$/, 'WABA ID — только цифры'),
      phoneNumberId: z.string().trim().regex(/^\d{5,25}$/, 'phone_number_id — только цифры'),
      displayPhone: z.string().trim().max(30).nullish(),
      appSecret: z.string().trim().regex(/^[a-f0-9]{0,64}$/i, 'App secret — 32 hex-символа из настроек приложения Meta').nullish(),
      providerName: z.string().trim().max(60).nullish(),
    }).safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: 'bad request', message: b.error.issues.map((i) => i.message).join('; ') });
    const t = await prisma.tenant.findUnique({ where: { id }, select: { id: true } });
    if (!t) return reply.code(404).send({ error: 'not found' });
    const r = await upsertWaba(id, { ...b.data, appSecret: b.data.appSecret === undefined ? undefined : b.data.appSecret ?? null });
    if (!r.ok) return reply.code(409).send({ error: r.error });
    return { ok: true, number: r.view };
  });

  app.post('/admin/tenants/:id/waba/:instanceId/subscribe', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, instanceId } = req.params as { id: string; instanceId: string };
    const inst = await prisma.instance.findFirst({ where: { id: instanceId, tenantId: id, kind: 'waba', deletedAt: null }, select: { wabaId: true } });
    if (!inst?.wabaId) return reply.code(404).send({ error: 'Номер Cloud API не найден' });
    const r = await subscribeApp(id, inst.wabaId);
    return r.ok ? r : reply.code(502).send(r);
  });

  // ============ CRM-агностичные воронки/этапы (Amo + Bitrix) ============

  // GET /admin/tenants/:id/crm/pipelines — воронки+стадии текущей CRM + авто-подсказка маппинга + сохранённое.
  app.get('/admin/tenants/:id/crm/pipelines', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    try {
      const adapter = await getCrmAdapter(id);
      const pipelines = await adapter.fetchPipelines();
      const saved = await prisma.amoPipelineConfig.findMany({ where: { tenantId: id } });
      const savedMap: Record<string, any> = {};
      for (const s of saved) savedMap[String(s.pipelineId)] = {
        qualifiedStatusIds: ((s.qualifiedStatusIds as any[]) || []).map(String),
        wonStatusId: s.wonStatusId != null ? String(s.wonStatusId) : null,
        lossStatusId: s.lossStatusId != null ? String(s.lossStatusId) : null,
        saleStatusId: s.saleStatusId ?? null, // выбранный этап-порог продажи — UI показывает его в дропдауне
        trackedStageIds: ((s.trackedStageIds as any[]) || []).map(String), // этапы-колонки дашборда
      };
      return {
        crmType: adapter.type,
        pipelines: pipelines.map((p) => ({ ...p, suggestion: suggestMapping(p), saved: savedMap[p.id] || null })),
      };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  // PUT /admin/tenants/:id/crm/pipelines-config — сохранить маппинг (строковые stage-id; для Bitrix
  // won/loss = по семантике, поэтому не числовые id не пишем в won/loss, только в qualified).
  app.put('/admin/tenants/:id/crm/pipelines-config', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      pipelines: z.array(z.object({
        pipelineId: z.string(),
        pipelineName: z.string().default(''),
        qualifiedStatusIds: z.array(z.string()).default([]),
        wonStatusId: z.string().nullable().optional(),
        lossStatusId: z.string().nullable().optional(),
        // Этап-порог продажи, выбранный владельцем: этот этап и все следующие по sort = продажа.
        // Строка ('C3:UC_H3LQUN') — пишем в свою колонку sale_status_id как есть, без regex-фильтра,
        // который обнулял бы её (won/loss остаются числовыми для amo, их фильтр не трогаем).
        saleStatusId: z.string().nullable().optional(),
        // Этапы, выводимые отдельными колонками на дашборде («сколько сделок дошло до этапа»).
        trackedStageIds: z.array(z.string()).default([]),
      })).min(1),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    // Amo-читатели квалов ждут ЧИСЛОВЫЕ status-id — строковый эндпоинт только для не-Amo CRM.
    const tnt = await prisma.tenant.findUnique({ where: { id }, select: { crmType: true } });
    if (tnt?.crmType === 'amocrm') return reply.code(400).send({ error: 'для AmoCRM используйте /amo/pipelines-config (числовые id)' });
    // Нечисловой pipelineId раньше молча пропускался (continue) при ответе {ok:true} — воронка не
    // сохранена, а UI рапортует успех. Тот же класс бага, что «код сохранён, но его нет».
    const badPipe = r.data.pipelines.find((p) => !Number.isFinite(Number(p.pipelineId)));
    if (badPipe) {
      return reply.code(400).send({ error: `воронка "${badPipe.pipelineId}" — нечисловой id, сохранить нельзя (ключ таблицы числовой)` });
    }
    for (const p of r.data.pipelines) {
      const pid = Number(p.pipelineId);
      const wonNum = p.wonStatusId && /^\d+$/.test(p.wonStatusId) ? Number(p.wonStatusId) : null;
      const lossNum = p.lossStatusId && /^\d+$/.test(p.lossStatusId) ? Number(p.lossStatusId) : null;
      const data = {
        pipelineName: p.pipelineName,
        qualifiedStatusIds: p.qualifiedStatusIds as unknown as object,
        wonStatusId: wonNum,
        lossStatusId: lossNum,
        saleStatusId: p.saleStatusId ?? null,
        trackedStageIds: p.trackedStageIds as unknown as object,
      };
      await prisma.amoPipelineConfig.upsert({
        where: { tenantId_pipelineId: { tenantId: id, pipelineId: pid } },
        create: { tenantId: id, pipelineId: pid, ...data },
        update: data,
      });
    }
    invalidateTenantCache();
    log.info({ tenantId: id, count: r.data.pipelines.length }, 'crm pipeline config saved');
    return { ok: true };
  });

  // ============ Generic вебхуки (in/out) ============

  app.get('/admin/tenants/:id/webhooks', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const rows = await prisma.webhookConfig.findMany({ where: { tenantId: id }, orderBy: { createdAt: 'desc' } });
    const base = publicBase();
    return {
      webhooks: rows.map((w) => ({
        id: w.id, direction: w.direction, kind: w.kind, active: w.active,
        inUrl: w.direction === 'in' && w.token ? `${base}/api/hooks/in/${w.token}` : null,
        url: w.url, events: w.events, createdAt: w.createdAt,
      })),
    };
  });

  app.post('/admin/tenants/:id/webhooks', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      direction: z.enum(['in', 'out']),
      kind: z.enum(['crm_event', 'custom']).default('custom'),
      url: z.string().url().optional(),
      events: z.array(z.string()).default([]),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    const base = publicBase();
    if (r.data.direction === 'in') {
      const token = randomBytes(24).toString('base64url');
      const w = await prisma.webhookConfig.create({ data: { tenantId: id, direction: 'in', kind: r.data.kind, token, active: true } });
      return { ok: true, id: w.id, inUrl: `${base}/api/hooks/in/${token}` };
    }
    if (!r.data.url) return reply.code(400).send({ error: 'url обязателен для исходящего вебхука' });
    try { await assertPublicUrl(r.data.url); }
    catch (e) { return reply.code(400).send({ error: `небезопасный URL: ${(e as Error).message}` }); }
    const secret = randomBytes(24).toString('base64url');
    const w = await prisma.webhookConfig.create({
      data: { tenantId: id, direction: 'out', kind: 'custom', url: r.data.url, secretEnc: encrypt(secret), events: r.data.events as unknown as object, active: true },
    });
    return { ok: true, id: w.id, secret }; // secret показываем ОДИН раз — для проверки HMAC-подписи на их стороне
  });

  app.delete('/admin/tenants/:id/webhooks/:whId', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, whId } = req.params as { id: string; whId: string };
    await prisma.webhookConfig.deleteMany({ where: { id: whId, tenantId: id } });
    return { ok: true };
  });

  // ============ Google Ads (paste креды: developer token + OAuth client + refresh token) ============

  app.put('/admin/tenants/:id/secrets/google-ads', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const Body = z.object({
      customerId: z.string().min(5),
      loginCustomerId: z.string().optional(),
      developerToken: z.string().min(10),
      clientId: z.string().min(10),
      clientSecret: z.string().min(10),
      refreshToken: z.string().min(10),
    });
    const r = Body.safeParse(req.body);
    if (!r.success) return reply.code(400).send({ error: 'bad request', issues: r.error.issues });
    await prisma.tenant.update({
      where: { id },
      data: {
        googleAdsCustomerId: r.data.customerId.replace(/-/g, ''),
        googleAdsLoginCustomerId: r.data.loginCustomerId?.replace(/-/g, '') || null,
        googleAdsDeveloperTokenEnc: encrypt(r.data.developerToken),
        googleAdsClientId: r.data.clientId,
        googleAdsClientSecretEnc: encrypt(r.data.clientSecret),
        googleAdsRefreshTokenEnc: encrypt(r.data.refreshToken),
      },
    });
    invalidateTenantCache();
    log.info({ tenantId: id }, 'google ads secrets set');
    return { ok: true };
  });

  app.post('/admin/tenants/:id/test/google-ads', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const { testGoogleAds } = await import('../services/tenant-google-ads.ts');
    return await testGoogleAds(id);
  });

  app.delete('/admin/tenants/:id/secrets/google-ads', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    await prisma.tenant.update({ where: { id }, data: { googleAdsCustomerId: null, googleAdsLoginCustomerId: null, googleAdsDeveloperTokenEnc: null, googleAdsClientId: null, googleAdsClientSecretEnc: null, googleAdsRefreshTokenEnc: null } });
    invalidateTenantCache();
    return { ok: true };
  });

  // ---- Аватар компании (ТЗ §8): та же валидация PNG, что у клиента ----
  const avatarAdminOpts = { config: { bodyLimit: 3 * 1024 * 1024 } };
  app.post('/admin/tenants/:id/avatar', avatarAdminOpts, async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const exists = await prisma.tenant.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
    if (!exists) return reply.code(404).send({ error: 'no such tenant' });
    const p = decodeAvatarPair(req.body);
    if ('error' in p) return reply.code(400).send({ error: p.error, reason: p.reason });
    await saveAvatar(id, p.png512, p.png256);
    return { ok: true };
  });

  app.delete('/admin/tenants/:id/avatar', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const exists = await prisma.tenant.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
    if (!exists) return reply.code(404).send({ error: 'no such tenant' });
    await deleteAvatar(id);
    return { ok: true };
  });

  // ── Переписки проекта (вкладка «Переписки» в карточке) ──────────────────────
  // Читаем уже накопленные таблицы (conversations/messages, квал/продажа, altegio_records),
  // живых запросов к CRM и WhatsApp нет — работает и после отключения WhatsApp у проекта.
  // Каждый запрос к БД — с tenantId: чужой convId неотличим от несуществующего (404).

  const ConvListQuery = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    source: z.enum(['ad', 'site', 'organic', 'other']).optional(),
    campaignId: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
    q: z.string().min(1).max(100).optional(),
    cursor: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  });

  // GET /admin/tenants/:id/conversations — список + сводка-сравнение источников.
  app.get('/admin/tenants/:id/conversations', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const id = (req.params as { id: string }).id;
    const tenant = await prisma.tenant.findUnique({ where: { id }, select: { id: true, crmType: true, amoSubdomain: true, bitrixDomain: true } });
    if (!tenant) return reply.code(404).send({ error: 'no such tenant' });
    const isAltegio = tenant.crmType === 'altegio';

    const parsed = ConvListQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'bad request', issues: parsed.error.issues.slice(0, 5) });
    const { from, to, source, campaignId, status, q, cursor } = parsed.data;
    const limit = parsed.data.limit ?? 50;

    if (status) {
      const dict = isAltegio ? ALTEGIO_CONV_STATUS : CRM_CONV_STATUS;
      if (!(Object.keys(dict) as string[]).includes(status)) {
        return reply.code(400).send({ error: `статус не из словаря проекта (${Object.keys(dict).join(', ')})` });
      }
    }

    if ((from && !validDay(from)) || (to && !validDay(to))) return reply.code(400).send({ error: 'дата в формате ГГГГ-ММ-ДД' });

    // Условия — массивом AND: у фильтров свои OR/AND, одним объектом они бы затирали друг друга.
    // Фильтр источника в сводку не входит: сводка и есть сравнение источников.
    const conds: any[] = [{ tenantId: id }];
    if (from) conds.push({ firstMessageAt: { gte: almatyDayStart(from) } });
    if (to) conds.push({ firstMessageAt: { lt: new Date(almatyDayStart(to).getTime() + 24 * 3600_000) } });
    if (campaignId) conds.push({ sourceCampaignId: campaignId });
    if (status) conds.push(isAltegio ? altegioStatusWhere(status) : crmStatusWhere(status));
    // q — последние цифры телефона ИЛИ текст любого сообщения переписки.
    if (q) conds.push({ OR: [
      { contactPhone: { contains: q } },
      { messages: { some: { text: { contains: q, mode: 'insensitive' } } } },
    ] });
    const base: any = { AND: conds };
    const where: any = source ? { AND: [...conds, CONV_SOURCE_WHERE[source]] } : base;

    const listSelect: any = {
      id: true, contactName: true, contactPhone: true,
      sourceAdId: true, sourceAdName: true, sourceCampaignId: true, sourceCampaignName: true,
      attributionType: true, siteSource: true, siteCampaign: true, qualifiedAt: true, saleCompleted: true,
      lastMessageAt: true, firstMessageAt: true, messagesCount: true,
      amoLeadId: true, bitrixContactId: true,
    };
    if (isAltegio) listSelect.altegioRecords = { select: { won: true, deleted: true, attendance: true } };

    const rows = await prisma.conversation.findMany({
      where,
      select: listSelect,
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    const items = page.map((c: any) => {
      const src = convSourceOf(c);
      const stKey = isAltegio ? altegioConvStatusOf(c.altegioRecords ?? []) : crmConvStatusOf(c);
      return {
        id: c.id,
        phone: c.contactPhone, // номер виден полностью (решение владельца 23.10)
        contactName: c.contactName,
        links: isAltegio ? [] : crmLinks(tenant, c), // «Открыть в amoCRM / Bitrix24»: нет данных, нет ссылки
        source: src,
        // У сайтовой переписки кампании из рекламы нет — подпись из UTM кампании заявки с сайта.
        campaign: src.group === 'site'
          ? (c.siteCampaign ? { id: null, name: c.siteCampaign, adName: null } : null)
          : c.sourceCampaignId ? { id: c.sourceCampaignId, name: c.sourceCampaignName, adName: c.sourceAdName } : null,
        status: { key: stKey, label: convStatusLabel(isAltegio, stKey) },
        lastMessageAt: c.lastMessageAt,
        messagesCount: c.messagesCount,
      };
    });

    // Сводка по тем же фильтрам (кроме источника: сводка и есть его сравнение), разбивка по источникам.
    const summary = await buildSourceSummary(isAltegio, base);

    const campaigns = await prisma.conversation.findMany({
      where: { tenantId: id, sourceCampaignId: { not: null } },
      distinct: ['sourceCampaignId'],
      select: { sourceCampaignId: true, sourceCampaignName: true },
      take: 200,
    });

    return {
      kind: isAltegio ? 'altegio' : 'crm',
      items,
      nextCursor: hasMore ? page[page.length - 1].id : null,
      campaigns: campaigns
        .map((c: any) => ({ id: c.sourceCampaignId, name: c.sourceCampaignName || c.sourceCampaignId }))
        .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name), 'ru')),
      summary,
    };
  });

  // GET /admin/tenants/:id/conversations/:convId — история сообщений, по 200 на страницу
  // (?after=<messageId> — следующая, более старая страница).
  app.get('/admin/tenants/:id/conversations/:convId', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id, convId } = req.params as { id: string; convId: string };
    const tenant = await prisma.tenant.findUnique({ where: { id }, select: { id: true, crmType: true, amoSubdomain: true, bitrixDomain: true } });
    if (!tenant) return reply.code(404).send({ error: 'no such tenant' });
    const isAltegio = tenant.crmType === 'altegio';

    const parsed = z.object({ after: z.string().min(1).optional() }).safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'bad request' });

    const conv = await prisma.conversation.findFirst({
      where: { id: convId, tenantId: id },
      select: {
        id: true, contactName: true, contactPhone: true,
        sourceAdId: true, sourceAdName: true, sourceCampaignId: true, sourceCampaignName: true,
        attributionType: true, siteSource: true, siteCampaign: true,
        qualifiedAt: true, saleCompleted: true, saleAmount: true,
        amoLeadId: true, bitrixContactId: true, messagesCount: true,
        ...(isAltegio ? { altegioRecords: { select: { recordId: true, attendance: true, deleted: true, won: true, price: true, visitAt: true } } } : {}),
      },
    });
    // Чужой convId (другой tenant) и несуществующий — один ответ: 404.
    if (!conv) return reply.code(404).send({ error: 'conversation not found' });

    const PAGE = 200;
    const found = await prisma.message.findMany({
      where: { conversationId: convId, tenantId: id },
      select: { id: true, fromMe: true, type: true, text: true, timestamp: true },
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: PAGE + 1,
      ...(parsed.data.after ? { cursor: { id: parsed.data.after }, skip: 1 } : {}),
    });
    const hasMore = found.length > PAGE;
    const msgs = (hasMore ? found.slice(0, PAGE) : found).reverse(); // отдаём по возрастанию времени

    const src = convSourceOf(conv);
    const stKey = isAltegio ? altegioConvStatusOf((conv as any).altegioRecords ?? []) : crmConvStatusOf(conv);
    return {
      kind: isAltegio ? 'altegio' : 'crm',
      conversation: {
        id: conv.id,
        phone: conv.contactPhone, // номер виден полностью (решение владельца 23.10)
        contactName: conv.contactName,
        links: isAltegio ? [] : crmLinks(tenant, conv),
        source: src,
        campaign: src.group === 'site'
          ? (conv.siteCampaign ? { id: null, name: conv.siteCampaign, adName: null } : null)
          : conv.sourceCampaignId ? { id: conv.sourceCampaignId, name: conv.sourceCampaignName, adName: conv.sourceAdName } : null,
        status: { key: stKey, label: convStatusLabel(isAltegio, stKey) },
        saleAmount: conv.saleAmount != null ? Number(conv.saleAmount) : null,
        deal: isAltegio ? null : { amoLeadId: conv.amoLeadId, bitrixContactId: conv.bitrixContactId },
        records: isAltegio
          ? ((conv as any).altegioRecords ?? []).map((r: any) => ({
              recordId: r.recordId, won: r.won, deleted: r.deleted, attendance: r.attendance,
              price: r.price != null ? Number(r.price) : null, visitAt: r.visitAt,
            }))
          : undefined,
        messagesCount: conv.messagesCount,
      },
      messages: msgs.map((m: any) => ({
        id: m.id, fromMe: m.fromMe, ts: m.timestamp, text: m.text,
        media: messageMediaLabel(m.type),
      })),
      hasMore,
      nextAfter: hasMore ? msgs[0]?.id ?? null : null,
    };
  });
}

// decodeAvatarPair — из services/tenant-avatar.ts (общая валидация с клиентским роутом)

function callbackHtml(ok: boolean, error?: string): string {
  if (ok) {
    return `<!doctype html><html><head><meta charset="utf-8"><title>Amo подключён</title></head>
<body style="font-family:system-ui,sans-serif;padding:40px;text-align:center">
  <h2 style="color:#22c55e">✅ Amo подключён</h2>
  <p>Можно закрыть это окно и вернуться в админку — там обновится статус.</p>
  <script>
    try { if (window.opener) window.opener.postMessage({type:'amo-connected'}, '*'); } catch(_) {}
    setTimeout(() => window.close(), 1500);
  </script>
</body></html>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>Ошибка Amo</title></head>
<body style="font-family:system-ui,sans-serif;padding:40px;max-width:600px;margin:auto">
  <h2 style="color:#ef4444">❌ Не удалось подключить Amo</h2>
  <pre style="background:#fee;padding:12px;border-radius:6px;white-space:pre-wrap">${(error ?? '')
    .replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string))
    .slice(0, 1000)}</pre>
  <p>Закройте окно и попробуйте снова. Проверьте integration_id и client_secret в админке.</p>
</body></html>`;
}

// ──── Переписки: словари и хелперы (вкладка «Переписки») ────────────────────
//
// Разбивка по источникам — непересекающимися SQL-условиями, зеркалящими
// convSourceOf(): иначе сводка не сойдётся с total. Ручное назначение хранит
// sourceAdId, но attributionType='manual' — поэтому проверяем его ПЕРВЫМ.

/** 'YYYY-MM-DD' → начало суток по Алматы (UTC+5, перехода на летнее время нет). */
function almatyDayStart(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00+05:00`);
}

/** Дата ГГГГ-ММ-ДД существует в календаре (2026-13-45 → Invalid Date → без этой проверки 500 из Prisma). */
function validDay(dateStr: string): boolean {
  return !Number.isNaN(almatyDayStart(dateStr).getTime());
}

type ConvSourceGroup = 'ad' | 'site' | 'organic' | 'other';

// «Другое» — не прямой клик по рекламе и не сам написал: ручное назначение, добор по истории
// номера (source-id-backfill, attributionType='ad_phone'), источник не определён. Подпись у каждого своя.
const SRC_OTHER_TYPES = ['manual', 'ad_phone', 'unknown'];
const SRC_OTHER_LABEL: Record<string, string> = {
  manual: 'Назначено вручную',
  ad_phone: 'По истории номера',
  unknown: 'Источник неизвестен',
};

function convSourceOf(c: { sourceAdId: string | null; attributionType: string | null; siteSource?: string | null }): { group: ConvSourceGroup; label: string } {
  if (c.attributionType && SRC_OTHER_LABEL[c.attributionType]) return { group: 'other', label: SRC_OTHER_LABEL[c.attributionType] };
  if (c.sourceAdId) return { group: 'ad', label: 'Реклама' };
  if (c.siteSource) return { group: 'site', label: 'Сайт' };
  return { group: 'organic', label: 'Органика' };
}

// SQL-зеркало convSourceOf() для фильтра и сводки: непересекающиеся условия, вместе
// покрывающие все строки (в том числе attributionType=NULL — notIn в SQL их не пропускает,
// поэтому NULL проверяем отдельно). Иначе сумма по источникам не сошлась бы с «Итого».
// «Сайт» (siteSource ставит фоновый резолвер, services/site-attribution.ts) — не реклама и не
// органика: у номера была заявка с сайта в окне переписки. Органика — и не сайт тоже.
const SRC_NOT_OTHER = { OR: [{ attributionType: null }, { attributionType: { notIn: SRC_OTHER_TYPES } }] };
const CONV_SOURCE_WHERE: Record<ConvSourceGroup, any> = {
  ad: { AND: [{ sourceAdId: { not: null } }, SRC_NOT_OTHER] },
  site: { AND: [{ siteSource: { not: null } }, { sourceAdId: null }, SRC_NOT_OTHER] },
  organic: { AND: [{ sourceAdId: null }, { siteSource: null }, SRC_NOT_OTHER] },
  other: { attributionType: { in: SRC_OTHER_TYPES } },
};

// Словари статусов — как на дашборде клиента: у CRM квал/продажа, у салона записи.
const CRM_CONV_STATUS = { qualified: 'Квал', sale: 'Продажа', none: 'Нет' } as const;
const ALTEGIO_CONV_STATUS = { booked: 'Записался', attended: 'Пришёл', no_show: 'Не пришёл', none: 'Нет' } as const;

type ConvStatusKey = 'qualified' | 'sale' | 'none' | 'booked' | 'attended' | 'no_show';

function crmConvStatusOf(c: { qualifiedAt: Date | null; saleCompleted: boolean }): ConvStatusKey {
  if (c.saleCompleted) return 'sale';
  return c.qualifiedAt ? 'qualified' : 'none';
}

// Приоритет как в altegio-funnel: пришёл > ждёт визита (записался) > не пришёл > нет.
function altegioConvStatusOf(records: Array<{ won: boolean; deleted: boolean; attendance: number }>): ConvStatusKey {
  const live = records.filter((r) => !r.deleted);
  if (live.some((r) => r.won)) return 'attended';
  if (live.some((r) => r.attendance === -1)) return 'no_show';
  if (live.length) return 'booked';
  return 'none';
}

function convStatusLabel(isAltegio: boolean, key: ConvStatusKey): string {
  return isAltegio ? ALTEGIO_CONV_STATUS[key as keyof typeof ALTEGIO_CONV_STATUS] : CRM_CONV_STATUS[key as keyof typeof CRM_CONV_STATUS];
}

// SQL-зеркала статусов для фильтра.
function crmStatusWhere(key: string): any {
  switch (key) {
    case 'sale': return { saleCompleted: true };
    case 'qualified': return { qualifiedAt: { not: null }, saleCompleted: { not: true } };
    case 'none': return { AND: [{ qualifiedAt: null }, { saleCompleted: { not: true } }] };
  }
}

function altegioStatusWhere(key: string): any {
  switch (key) {
    case 'attended': return { altegioRecords: { some: { won: true } } };
    case 'no_show': return { AND: [{ altegioRecords: { none: { won: true } } }, { altegioRecords: { some: { deleted: false, attendance: -1 } } }] };
    case 'booked': return { AND: [{ altegioRecords: { none: { won: true } } }, { altegioRecords: { none: { deleted: false, attendance: -1 } } }, { altegioRecords: { some: { deleted: false } } }] };
    case 'none': return { altegioRecords: { none: { deleted: false } } };
  }
}

// Медиа в истории — подписью, без загрузки файла. Текстовые типы подписи не имеют;
// любое другое вложение, которого нет в словаре, — «вложение».
const MESSAGE_MEDIA_LABELS: Record<string, string> = {
  imageMessage: 'фото',
  audioMessage: 'голосовое',
  videoMessage: 'видео',
  documentMessage: 'документ',
  stickerMessage: 'стикер',
  locationMessage: 'геопозиция',
  contactMessage: 'контакт',
};
function messageMediaLabel(type: string | null | undefined): string | null {
  if (!type || type === 'conversation' || type === 'extendedText') return null;
  return MESSAGE_MEDIA_LABELS[type] ?? 'вложение';
}

/**
 * Сводка-сравнение источников по тем же фильтрам (base уже содержит период, кампанию,
 * статус, поиск — без разбивки по источнику). CRM: квал = qualifiedAt, продажа =
 * saleCompleted, выручка = saleAmount. Altegio: записались = живая запись, пришли =
 * won, выручка = цена won-записей. Всё из локальных таблиц, без запросов к CRM.
 */
async function buildSourceSummary(isAltegio: boolean, base: any) {
  const rowFor = async (group: ConvSourceGroup | null, label: string) => {
    const where: any = group ? { AND: [base, CONV_SOURCE_WHERE[group]] } : base;
    const leads = await prisma.conversation.count({ where });
    let qualified = 0;
    let sales = 0;
    let revenue = 0;
    if (isAltegio) {
      [qualified, sales] = await Promise.all([
        prisma.conversation.count({ where: { AND: [where, { altegioRecords: { some: { deleted: false } } }] } }),
        prisma.conversation.count({ where: { AND: [where, { altegioRecords: { some: { won: true } } }] } }),
      ]);
      const sum = await prisma.altegioRecord.aggregate({ where: { conversation: where, won: true }, _sum: { price: true } });
      revenue = Number(sum._sum.price ?? 0);
    } else {
      [qualified, sales] = await Promise.all([
        prisma.conversation.count({ where: { AND: [where, { qualifiedAt: { not: null } }] } }),
        prisma.conversation.count({ where: { AND: [where, { saleCompleted: true }] } }),
      ]);
      const sum = await prisma.conversation.aggregate({ where: { AND: [where, { saleCompleted: true }] }, _sum: { saleAmount: true } });
      revenue = Number(sum._sum.saleAmount ?? 0);
    }
    return { group, label, leads, qualified, sales, revenue };
  };

  const rows = await Promise.all([
    rowFor('ad', 'Реклама'),
    rowFor('site', 'Сайт'),
    rowFor('organic', 'Органика'),
    rowFor('other', 'Другое'),
  ]);
  const total = await rowFor(null, 'Итого');
  const share = (n: number) => (total.leads ? Math.round((n / total.leads) * 100) : 0);
  return {
    kind: isAltegio ? 'altegio' : 'crm',
    labels: isAltegio ? { qualified: 'Записались', sales: 'Пришли' } : { qualified: 'Квалы', sales: 'Продажи' },
    rows: rows.map((r) => ({ ...r, share: share(r.leads) })),
    total: { ...total, share: 100 },
  };
}
