// Резолвер атрибуции FB Ad → AdSet → Campaign → Creative.
// Слим-порт из AI-targetolog (attribution-resolver.ts), без зависимости от их Prisma-моделей.
// Источники в порядке приоритета:
//   1) in-memory cache (TTL 5 мин)
//   2) AdMapping таблица (наш кеш в БД)
//   3) Facebook Graph API
//   4) partial (только adId)

import { prisma } from '../lib/prisma.ts';
import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { getFbAccessToken } from './tenant-fb.ts';

const log = logger.child({ component: 'attribution' });

export interface AttributionData {
  adId: string;
  adSetId: string | null;
  campaignId: string | null;
  creativeId: string | null;
  adName: string | null;
  adSetName: string | null;
  campaignName: string | null;
  creativeName: string | null;
  source: 'cache' | 'db' | 'fb_api' | 'partial';
}

// Cache key — `${tenantId}:${adId}` чтобы один FB ad_id, шаренный между разными
// tenant'ами (BM-share), не пересекался метаданными.
const cache = new Map<string, { data: AttributionData; expiresAt: number }>();
const TTL_FULL = 5 * 60 * 1000;
const TTL_PARTIAL = 60 * 1000;
// AdMapping в БД считается свежим 6 часов. Старше — refetch FB Graph чтобы поймать переименования
// объявления (иначе старое и новое имя дают разные buckets в funnel-агрегации).
// Раньше было 24h — слишком долго: переименовали утром, дашборд показывал старое имя до ночи.
const DB_TTL_MS = 6 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const cacheKey = (tenantId: string, adId: string) => `${tenantId}:${adId}`;

function setCache(tenantId: string, adId: string, data: AttributionData, ttl = TTL_FULL) {
  cache.set(cacheKey(tenantId, adId), { data, expiresAt: Date.now() + ttl });
}

/**
 * FB Graph fetch с retry на 5xx/network. На 4xx (404 deleted ad, 401 invalid token) —
 * не ретраим, возвращаем null сразу. Backoff: 1с, 4с, 16с (≤21с total в худшем случае).
 */
async function resolveFromFb(adId: string, tenantId: string): Promise<AttributionData | null> {
  // Per-tenant токен приоритетнее. Глобальный legacy-токен — фолбэк ТОЛЬКО для default
  // (Orbita) тенанта: чужой ad_id, резолвнутый Orbita-токеном, вернул бы мусор/ошибку.
  let token = await getFbAccessToken(tenantId).catch(() => null);
  if (!token && tenantId === config.DEFAULT_TENANT_ID) token = config.FACEBOOK_ACCESS_TOKEN || null;
  if (!token) return null;
  const url = `https://graph.facebook.com/${config.FACEBOOK_API_VERSION}/${adId}`
    + `?fields=id,name,adset_id,campaign_id,adset{id,name},campaign{id,name},creative{id,name,title}`
    + `&access_token=${encodeURIComponent(token)}`;

  const MAX_RETRIES = 3;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      // 4xx (кроме 429) — фатальные, не ретраим
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        log.warn({ adId, status: res.status }, 'fb graph 4xx (no retry)');
        return null;
      }
      // 5xx или 429 — ретраим
      if (!res.ok) {
        if (attempt < MAX_RETRIES) {
          const wait = Math.pow(4, attempt - 1) * 1000; // 1с → 4с → 16с
          log.warn({ adId, status: res.status, attempt, wait }, 'fb graph retry-able error, backing off');
          await sleep(wait);
          continue;
        }
        log.warn({ adId, status: res.status }, 'fb graph retries exhausted');
        return null;
      }
      const r: any = await res.json();
      if (!r?.id) return null;
      return {
        adId: r.id,
        adSetId: r.adset_id ?? r.adset?.id ?? null,
        campaignId: r.campaign_id ?? r.campaign?.id ?? null,
        creativeId: r.creative?.id ?? null,
        adName: r.name ?? null,
        adSetName: r.adset?.name ?? null,
        campaignName: r.campaign?.name ?? null,
        creativeName: r.creative?.name ?? r.creative?.title ?? null,
        source: 'fb_api',
      };
    } catch (e) {
      // Network error — ретраим
      if (attempt < MAX_RETRIES) {
        const wait = Math.pow(4, attempt - 1) * 1000;
        log.warn({ adId, err: (e as Error).message, attempt, wait }, 'fb graph network error, backing off');
        await sleep(wait);
        continue;
      }
      log.warn({ adId, err: (e as Error).message }, 'fb graph network error retries exhausted');
      return null;
    }
  }
  return null;
}

// tenantId по умолчанию — config.DEFAULT_TENANT_ID, чтобы существующие callers
// (Orbita-путь) работали без изменений. Новый код передаёт tenantId явно
// (из Instance.tenantId или TenantContext).
export async function resolveAttribution(
  adId: string,
  tenantId: string = config.DEFAULT_TENANT_ID,
): Promise<AttributionData> {
  if (!adId) {
    return { adId: '', adSetId: null, campaignId: null, creativeId: null, adName: null, adSetName: null, campaignName: null, creativeName: null, source: 'partial' };
  }

  // 1. cache (per-tenant)
  const cached = cache.get(cacheKey(tenantId, adId));
  if (cached && cached.expiresAt > Date.now()) return { ...cached.data, source: 'cache' };

  // 2. db AdMapping — но только если запись свежая (DB_TTL_MS = 6ч).
  // Устаревшие имена в FB могут дать расщеплённые buckets per-creative — refetch ловит переименования.
  const m = await prisma.adMapping.findUnique({
    where: { tenantId_adId: { tenantId, adId } },
  });
  const dbFresh = m?.resolvedAt && (Date.now() - m.resolvedAt.getTime()) < DB_TTL_MS;
  if (m && m.campaignId && dbFresh) {
    const data: AttributionData = {
      adId,
      adSetId: m.adSetId,
      campaignId: m.campaignId,
      creativeId: m.creativeId,
      adName: m.adName,
      adSetName: m.adSetName,
      campaignName: m.campaignName,
      creativeName: m.creativeName,
      source: 'db',
    };
    setCache(tenantId, adId, data);
    return data;
  }

  // 3. fb api (если db есть, но stale — всё равно сюда)
  const fb = await resolveFromFb(adId, tenantId);
  if (fb) {
    setCache(tenantId, adId, fb);
    // персистим в db для будущих запросов
    await prisma.adMapping.upsert({
      where: { tenantId_adId: { tenantId, adId } },
      create: {
        tenantId,
        adId,
        adSetId: fb.adSetId,
        campaignId: fb.campaignId,
        creativeId: fb.creativeId,
        adName: fb.adName,
        adSetName: fb.adSetName,
        campaignName: fb.campaignName,
        creativeName: fb.creativeName,
        source: 'fb_api',
      },
      update: {
        adSetId: fb.adSetId,
        campaignId: fb.campaignId,
        creativeId: fb.creativeId,
        adName: fb.adName,
        adSetName: fb.adSetName,
        campaignName: fb.campaignName,
        creativeName: fb.creativeName,
        source: 'fb_api',
        resolvedAt: new Date(),
      },
    }).catch(e => log.warn({ err: e.message, adId, tenantId }, 'AdMapping upsert failed'));
    return fb;
  }

  // 3a. Если FB не ответил, но stale-запись в БД есть — лучше отдать stale чем ничего.
  // Юзер видит хоть какое-то имя, retry-job (или batch-rerolve) добьёт позже.
  if (m && m.campaignId) {
    const stale: AttributionData = {
      adId,
      adSetId: m.adSetId,
      campaignId: m.campaignId,
      creativeId: m.creativeId,
      adName: m.adName,
      adSetName: m.adSetName,
      campaignName: m.campaignName,
      creativeName: m.creativeName,
      source: 'db',
    };
    setCache(tenantId, adId, stale, TTL_PARTIAL); // короткий TTL чтобы скоро снова попробовать FB
    return stale;
  }

  // 4. partial
  const partial: AttributionData = {
    adId,
    adSetId: null, campaignId: null, creativeId: null,
    adName: null, adSetName: null, campaignName: null, creativeName: null,
    source: 'partial',
  };
  setCache(tenantId, adId, partial, TTL_PARTIAL);
  return partial;
}
