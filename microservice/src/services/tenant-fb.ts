// Per-tenant Facebook Graph helper. Используется в новом proxy-эндпоинте
// /api/tenant/fb/insights (Apps Script template) и в test-кнопке /admin/tenants/:id/test/fb.
//
// Чтение токена идёт из Tenant.fbAccessTokenEnc (encrypted). Существующий
// services/attribution.ts продолжает использовать config.FACEBOOK_ACCESS_TOKEN
// (legacy Orbita-путь) — этот файл его не заменяет.

import { prisma } from '../lib/prisma.ts';
import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { decrypt } from '../lib/crypto.ts';
import { normName } from '../lib/utm.ts';
import { extractAdPreviewSrc, resolveFbAdsImage } from '../lib/fb-creative-media.ts';

const log = logger.child({ component: 'tenant-fb' });

const FB_API = `https://graph.facebook.com/${config.FACEBOOK_API_VERSION}`;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * fetch с retry на 5xx и 429. Backoff 1с → 4с → 16с (≤21с total).
 * 4xx-кроме-429 — фатальные, не ретраим.
 */
async function fbFetch(url: string, timeoutMs = 30_000): Promise<Response> {
  const MAX_RETRIES = 3;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      // 429 / 5xx → retry
      if (res.status === 429 || res.status >= 500) {
        if (attempt < MAX_RETRIES) {
          const wait = Math.pow(4, attempt - 1) * 1000;
          log.warn({ status: res.status, attempt, wait }, 'fb graph retry-able, backing off');
          await sleep(wait);
          continue;
        }
      }
      return res;
    } catch (e) {
      lastErr = e;
      if (attempt < MAX_RETRIES) {
        await sleep(Math.pow(4, attempt - 1) * 1000);
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('fb fetch failed');
}

/** FB-токен тенанта: СВОЙ токен (override для клиента со своим BM) → иначе ОБЩИЙ System-User токен
 *  платформы (штатный путь: все клиенты шарят ad-кабинеты в наш BM, SU один на всех). Изоляцию
 *  держит НЕ токен, а список кабинетов тенанта (Tenant.fbAdAccounts) — запросы идут только по ним. */
export async function getFbAccessToken(tenantId: string): Promise<string> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!t) throw new Error(`tenant ${tenantId} не найден`);
  if (t.fbAccessTokenEnc) return decrypt(t.fbAccessTokenEnc);
  const shared = await getPlatformFbToken();
  if (shared) return shared;
  throw new Error(`tenant ${tenantId}: FB token не задан (ни свой, ни общий токен платформы)`);
}

/** Общий System-User токен платформы (platform_settings, одна строка). null — если не настроен. */
export async function getPlatformFbToken(): Promise<string | null> {
  const p = await prisma.platformSettings.findUnique({ where: { id: 'singleton' } }).catch(() => null);
  return p?.fbSystemUserTokenEnc ? decrypt(p.fbSystemUserTokenEnc) : null;
}

/** Ad-кабинеты, видимые ДАННЫМ токеном (GET /me/adaccounts). Для админки: показать оператору,
 *  что видит System User, чтобы он раздал нужные act_… по тенантам. Бросает при ошибке FB. */
export async function listFbAdAccounts(token: string): Promise<{ id: string; name: string }[]> {
  const url = `${FB_API}/me/adaccounts?fields=id,name&limit=200&access_token=${encodeURIComponent(token)}`;
  const res = await fbFetch(url, 10_000);
  if (!res.ok) throw new Error(`FB HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  const j: any = await res.json();
  return (j.data ?? []).map((a: any) => ({ id: a.id, name: a.name }));
}

export async function getFbAdAccounts(tenantId: string): Promise<string[]> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!t) throw new Error(`tenant ${tenantId} не найден`);
  const accounts = (t.fbAdAccounts ?? []) as unknown as string[];
  return Array.isArray(accounts) ? accounts.filter(a => typeof a === 'string') : [];
}

/**
 * Человекочитаемые имена рекламных кабинетов: { act_xxx → "Название кабинета" }.
 * Нужны для мульти-каб дашборда (кабинет как кластер) — вместо act_123 показываем имя.
 * Имя кабинета почти не меняется; ошибка на одном кабе не валит остальные (fallback = act_id).
 */
export async function getFbAccountNames(tenantId: string): Promise<Record<string, string>> {
  const token = await getFbAccessToken(tenantId);
  const accounts = await getFbAdAccounts(tenantId);
  const out: Record<string, string> = {};
  for (const acct of accounts) {
    try {
      const res = await fbFetch(`${FB_API}/${acct}/?fields=name&access_token=${encodeURIComponent(token)}`);
      const j: any = res.ok ? await res.json() : null;
      out[acct] = (j && typeof j.name === 'string' && j.name) ? j.name : acct;
    } catch {
      out[acct] = acct;
    }
  }
  return out;
}

/** Кастомная конверсия кабинета: category — custom_event_type Meta (LEAD / SCHEDULE / PURCHASE / OTHER…). */
export interface FbCustomConversion { id: string; name: string; category: string }

const customConvCache = new Map<string, { at: number; data: FbCustomConversion[] }>();
const CUSTOM_CONV_TTL_MS = 60 * 60 * 1000;

/**
 * Кастомные конверсии кабинетов тенанта — для колонок «Лиды / Записи / Продажи (Meta)» дашборда.
 * Insights отдаёт приписанные конверсии в actions как offsite_conversion.custom.<id>, БЕЗ категории:
 * категорию (что это — лид, запись, покупка) берём отсюда. Архивные пропускаем. Кеш на час: список
 * меняется редко, а дашборд спрашивает его при каждом открытии. Ошибка одного кабинета не роняет
 * остальные (колонка просто будет пустой).
 */
export async function fetchCustomConversions(tenantId: string): Promise<FbCustomConversion[]> {
  const hit = customConvCache.get(tenantId);
  if (hit && Date.now() - hit.at < CUSTOM_CONV_TTL_MS) return hit.data;
  const token = await getFbAccessToken(tenantId);
  const accounts = await getFbAdAccounts(tenantId);
  const out: FbCustomConversion[] = [];
  for (const acct of accounts) {
    const res = await fbFetch(`${FB_API}/${acct}/customconversions?fields=id,name,custom_event_type,is_archived&limit=200&access_token=${encodeURIComponent(token)}`, 15_000);
    if (!res.ok) { log.warn({ tenantId, acct, status: res.status }, 'custom conversions: кабинет не ответил'); continue; }
    const j: any = await res.json().catch(() => ({}));
    for (const c of j.data ?? []) {
      if (c.is_archived) continue;
      out.push({ id: String(c.id), name: String(c.name ?? ''), category: String(c.custom_event_type ?? 'OTHER') });
    }
  }
  customConvCache.set(tenantId, { at: Date.now(), data: out });
  return out;
}

export interface FbInsightsParams {
  level: 'ad' | 'adset' | 'campaign';
  dateFrom: string; // YYYY-MM-DD
  dateTo: string;
  fields?: string[];
}

/**
 * Необязательные поля insights: если Meta отклонит запрос с ними (HTTP 400 — поле не поддержано
 * версией API или кабинетом), повторяем запрос БЕЗ них. Новая метрика не имеет права уронить всю
 * FB-статистику клиента: без этого гарда одно непринятое поле = пустой дашборд у всех тенантов.
 *   instagram_profile_follow — подписки в Instagram, атрибутированные объявлению (кампании «Трафик
 *   на профиль»). Не органика: Ads Manager показывает это же число в «Конверсиях» объявления.
 */
const FB_OPTIONAL_INSIGHT_FIELDS = new Set(['instagram_profile_follow']);

/**
 * Прокси к Graph /insights: возвращает плоский массив insight-row'ов по всем
 * подключённым ad-аккаунтам tenant'а (мерджит).
 */
export async function fetchInsights(
  tenantId: string,
  p: FbInsightsParams,
): Promise<any[]> {
  const token = await getFbAccessToken(tenantId);
  const accounts = await getFbAdAccounts(tenantId);
  if (accounts.length === 0) return [];

  const requested = p.fields ?? [
    'ad_id', 'ad_name', 'adset_id', 'adset_name',
    'campaign_id', 'campaign_name',
    'spend', 'impressions', 'clicks', 'reach', 'cpm', 'ctr',
  ];
  const required = requested.filter(f => !FB_OPTIONAL_INSIGHT_FIELDS.has(f));

  // Имена кабинетов — для мульти-каб дашборда (кабинет как кластер). Один запрос на каб, кэшируется
  // вместе с insights в metric-cache. Ошибка имени не критична (fallback = act_id).
  const names = await getFbAccountNames(tenantId).catch(() => ({} as Record<string, string>));

  try {
    return await fetchInsightsRows(tenantId, token, accounts, names, p, requested.join(','));
  } catch (e) {
    const msg = (e as Error).message;
    if (required.length === requested.length || !msg.includes('HTTP 400')) throw e;
    log.warn({ tenantId, dropped: requested.filter(f => FB_OPTIONAL_INSIGHT_FIELDS.has(f)), err: msg.slice(0, 200) },
      'fb insights: optional fields rejected, retrying without them');
    return fetchInsightsRows(tenantId, token, accounts, names, p, required.join(','));
  }
}

async function fetchInsightsRows(
  tenantId: string, token: string, accounts: string[], names: Record<string, string>,
  p: FbInsightsParams, fields: string,
): Promise<any[]> {
  const all: any[] = [];
  for (const acct of accounts) {
    const params = new URLSearchParams({
      level: p.level,
      time_range: JSON.stringify({ since: p.dateFrom, until: p.dateTo }),
      fields,
      time_increment: '1',
      limit: '500',
      access_token: token,
    });
    let url = `${FB_API}/${acct}/insights?${params.toString()}`;

    while (url) {
      const res = await fbFetch(url);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        log.warn({ tenantId, acct, status: res.status, body: body.slice(0, 200) }, 'fb insights error');
        throw new Error(`FB Graph HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      const j: any = await res.json();
      // Тегируем КАЖДУЮ строку кабинетом (acct известен в цикле, раньше терялся) — основа мульти-каб
      // атрибуции/агрегации: по account_id группируем в кластеры, account_name показываем клиенту.
      if (Array.isArray(j.data)) {
        for (const row of j.data) {
          row.account_id = acct;
          row.account_name = names[acct] || acct;
          all.push(row);
        }
      }
      url = j.paging?.next ?? '';
    }
  }
  return all;
}

/**
 * Авто-классификация кампаний по типу назначения объявлений:
 *   whatsapp — CTWA (adset.destination_type содержит WHATSAPP)
 *   site     — трафик/конверсии на сайт/квиз (optimization_goal=OFFSITE_CONVERSIONS или destination WEBSITE)
 *   other    — прочее (охват/вовлечённость)
 * Возвращает map campaignId → cluster. Дашборд использует для разнесения кампаний по разделам.
 */
export async function classifyCampaigns(tenantId: string): Promise<Record<string, 'whatsapp' | 'site' | 'other'>> {
  const token = await getFbAccessToken(tenantId);
  const accounts = await getFbAdAccounts(tenantId);
  const rank: Record<string, number> = { whatsapp: 3, site: 2, other: 1 };
  const out: Record<string, 'whatsapp' | 'site' | 'other'> = {};
  for (const acct of accounts) {
    let url = `${FB_API}/${acct}/adsets?fields=campaign{id},destination_type,optimization_goal&limit=200&access_token=${encodeURIComponent(token)}`;
    while (url) {
      const res = await fbFetch(url);
      if (!res.ok) { log.warn({ tenantId, acct, status: res.status }, 'classify adsets error'); break; }
      const j: any = await res.json();
      for (const a of (j.data ?? [])) {
        const cid = String(a.campaign?.id ?? '');
        if (!cid) continue;
        const dest = String(a.destination_type ?? '');
        const goal = String(a.optimization_goal ?? '');
        const cluster: 'whatsapp' | 'site' | 'other' =
          /WHATSAPP/.test(dest) ? 'whatsapp'
          : (goal === 'OFFSITE_CONVERSIONS' || /WEBSITE/.test(dest)) ? 'site'
          : 'other';
        if (!out[cid] || rank[cluster] > rank[out[cid]]) out[cid] = cluster;
      }
      url = j.paging?.next ?? '';
    }
  }
  return out;
}

// Live delivery-статус FB-сущностей на 3 уровнях. effective_status учитывает паузу родителя
// (adset у active-кампании покажет ADSET_PAUSED и т.п.) — именно он отвечает «реально крутится».
// Кеш in-memory TTL 5 мин на тенант: статус — «текущее состояние», дёшево перечитать, схему/крон
// не трогаем. 3 вызова на ad-аккаунт (campaigns/adsets/ads), пагинация как в classifyCampaigns.
export interface FbStatuses {
  campaigns: Record<string, string>;
  adsets: Record<string, string>;
  ads: Record<string, string>;
}
const statusCache = new Map<string, { data: FbStatuses; expiresAt: number }>();
const STATUS_TTL_MS = 5 * 60 * 1000;

export async function fetchFbStatuses(tenantId: string): Promise<FbStatuses> {
  const hit = statusCache.get(tenantId);
  if (hit && hit.expiresAt > Date.now()) return hit.data;

  const token = await getFbAccessToken(tenantId);
  const accounts = await getFbAdAccounts(tenantId);
  const out: FbStatuses = { campaigns: {}, adsets: {}, ads: {} };
  const levels: Array<[keyof FbStatuses, string]> = [['campaigns', 'campaigns'], ['adsets', 'adsets'], ['ads', 'ads']];

  for (const acct of accounts) {
    for (const [key, edge] of levels) {
      let url = `${FB_API}/${acct}/${edge}?fields=id,effective_status&limit=500&access_token=${encodeURIComponent(token)}`;
      let guard = 0;
      while (url && guard++ < 50) {
        const res = await fbFetch(url);
        if (!res.ok) { log.warn({ tenantId, acct, edge, status: res.status }, 'fb statuses error'); break; }
        const j: any = await res.json();
        for (const e of (j.data ?? [])) {
          if (e.id && e.effective_status) out[key][String(e.id)] = String(e.effective_status);
        }
        url = j.paging?.next ?? '';
      }
    }
  }
  statusCache.set(tenantId, { data: out, expiresAt: Date.now() + STATUS_TTL_MS });
  return out;
}

// Биллинг/состояние рекламного аккаунта FB. account_status: 1=активен, 2=отключён, 3=есть
// задолженность (unsettled), 7=проверка рисков, 8=ожидает оплаты, 9=льготный период,
// 100=закрывается, 101=закрыт. Отдаём сырой код — локализация ярлыка на фронте.
export interface FbAccountHealth { account: string; name: string | null; status: number; ok: boolean; disableReason: number | null }
const acctCache = new Map<string, { data: FbAccountHealth[]; expiresAt: number }>();

export async function fetchFbAccountHealth(tenantId: string): Promise<FbAccountHealth[]> {
  const hit = acctCache.get(tenantId);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  const token = await getFbAccessToken(tenantId);
  const accounts = await getFbAdAccounts(tenantId);
  const out: FbAccountHealth[] = [];
  for (const acct of accounts) {
    const url = `${FB_API}/${acct}?fields=name,account_status,disable_reason&access_token=${encodeURIComponent(token)}`;
    const res = await fbFetch(url).catch(() => null);
    if (!res || !res.ok) { log.warn({ tenantId, acct, status: res?.status }, 'fb account health error'); continue; }
    const j: any = await res.json();
    const status = Number(j.account_status);
    out.push({ account: acct, name: j.name ?? null, status, ok: status === 1, disableReason: j.disable_reason != null ? Number(j.disable_reason) : null });
  }
  acctCache.set(tenantId, { data: out, expiresAt: Date.now() + STATUS_TTL_MS });
  return out;
}

// Снимки имя→ad_id: копим текущие имена (троттл 6ч на тенант) и подмешиваем исторические,
// чтобы переименование объявления в FB не рушило матчинг лидов, кликнувших под старым именем.
const snapshotThrottle = new Map<string, number>();
const SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000;

async function syncAndMergeSnapshots(tenantId: string, single: Record<string, string>): Promise<void> {
  // 1) писать текущие имена в снимок (throttled) — накапливаем историю имён объявления
  const last = snapshotThrottle.get(tenantId) ?? 0;
  if (Date.now() - last > SNAPSHOT_TTL_MS && Object.keys(single).length) {
    snapshotThrottle.set(tenantId, Date.now());
    for (const [name, adId] of Object.entries(single)) {
      await prisma.utmAdSnapshot.upsert({
        where: { tenantId_name: { tenantId, name } },
        create: { tenantId, name, adId },
        update: { adId },
      }).catch(() => {});
    }
  }
  // 2) подмешать исторические имена, которых НЕТ в живой карте (переименованные → пережили)
  const snaps = await prisma.utmAdSnapshot.findMany({ where: { tenantId }, select: { name: true, adId: true } }).catch(() => []);
  for (const s of snaps) if (!single[s.name]) single[s.name] = s.adId;
}

/**
 * Карта имён креативов → ad_id для UTM-матчинга квиз-лидов.
 * UTM из QuizGo: utm_campaign={{campaign.name}}, utm_term={{adset.name}}, utm_content={{ad.name}}.
 * Возвращает 3 уровня ключей: triple (campaign||adset||ad), pair (campaign||ad), single (ad).
 * single дополняется историческими снимками имён (переживает переименование объявлений).
 */
// ids — реальные ad_id кабинетов тенанта. Нужны, когда клиент кладёт в UTM сам ad_id, а не имя
// (у Радара шаблон метки — utm_term={{ad.id}}). Матч по id надёжнее имени: id не меняется при
// переименовании объявления и не зависит от того, совпал ли текст метки с названием в кабинете.
type AdNameMap = {
  triple: Record<string, string>; pair: Record<string, string>; single: Record<string, string>;
  ids: Set<string>;
  // Обратный резолв ad_id → ИСХОДНЫЕ (не нормализованные) имена. Нужен для записи UTM обратно в
  // Bitrix (jobs/bitrix-utm-writeback): в CRM кладём читаемые названия, как в кабинете FB.
  byId: Record<string, { campaign: string; adset: string; ad: string }>;
};
// Per-tenant TTL-кеш (5 мин, как statusCache выше). Имена/id объявлений меняются медленно, а
// fetchAdNameMap постранично тянет ВЕСЬ список объявлений из FB Graph. Без кеша upsertCrmLead звал
// его на КАЖДУЮ сделку (hooks.ts крутит до 50 сделок за один amo-вебхук → до 50× полной пагинации
// FB + рост латентности вебхука и расхода FB rate-limit). Кешируем результат целиком.
const adNameMapCache = new Map<string, { data: AdNameMap; expiresAt: number }>();

export async function fetchAdNameMap(tenantId: string): Promise<AdNameMap> {
  const hit = adNameMapCache.get(tenantId);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  const token = await getFbAccessToken(tenantId);
  const accounts = await getFbAdAccounts(tenantId);
  const norm = normName;
  const triple: Record<string, string> = {};
  const pair: Record<string, string> = {};
  const single: Record<string, string> = {};
  const ids = new Set<string>();
  const byId: Record<string, { campaign: string; adset: string; ad: string }> = {};
  for (const acct of accounts) {
    let url = `${FB_API}/${acct}/ads?fields=id,name,campaign{name},adset{name}&limit=200&access_token=${encodeURIComponent(token)}`;
    while (url) {
      const res = await fbFetch(url);
      // БРОСАЕМ, а не break: пустая/частичная карта из-за протухшего токена/rate-limit не должна
      // молча дойти до warmTenant amo-ветки и занулить уже посчитанный кластер «Сайт» (delete→insert).
      // Ошибка ловится в try/catch вызывающего (warm — сохраняет старый кеш; live — 502).
      if (!res.ok) { throw new Error(`adNameMap FB HTTP ${res.status} (acct ${acct})`); }
      const j: any = await res.json();
      for (const a of (j.data ?? [])) {
        const c = norm(a.campaign?.name), s = norm(a.adset?.name), n = norm(a.name), id = String(a.id);
        ids.add(id);
        if (n) { triple[`${c}||${s}||${n}`] = id; pair[`${c}||${n}`] = id; single[n] = id; }
        // Сырые имена (для записи UTM в CRM). Кладём всегда, даже если имя объявления пустое.
        byId[id] = { campaign: a.campaign?.name ?? '', adset: a.adset?.name ?? '', ad: a.name ?? '' };
      }
      url = j.paging?.next ?? '';
    }
  }
  await syncAndMergeSnapshots(tenantId, single); // копим/подмешиваем исторические имена
  const data: AdNameMap = { triple, pair, single, ids, byId };
  adNameMapCache.set(tenantId, { data, expiresAt: Date.now() + STATUS_TTL_MS });
  return data;
}

/** Test-кнопка в админке: /me/adaccounts должно отдать адаккаунты под FB-токеном. */
export async function testFbToken(tenantId: string): Promise<{ ok: true; accounts: { id: string; name: string }[] } | { ok: false; error: string }> {
  try {
    const token = await getFbAccessToken(tenantId);
    const url = `${FB_API}/me/adaccounts?fields=id,name&access_token=${encodeURIComponent(token)}`;
    const res = await fbFetch(url, 10_000);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${body.slice(0, 200)}` };
    }
    const j: any = await res.json();
    const accounts = (j.data ?? []).map((a: any) => ({ id: a.id, name: a.name }));
    return { ok: true, accounts };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// Кэш креативов по (tenantId, adId): без него каждый рендер строк с миниатюрами ходил в Meta
// (батч creative + /me/accounts + видео по одному) — владелец: «креативы не прогружаются,
// слишком долго». Превью стабильны, подписанные CDN-URL живут дольше 6 ч. Ключ ОБЯЗАТЕЛЬНО
// с tenantId: кэш одного тенанта не должен отдаваться другому.
const CREATIVE_TTL_MS = 6 * 60 * 60 * 1000;
const CREATIVE_CACHE_MAX = 2000;
const creativeCache = new Map<string, { data: any; exp: number }>();
function creativeCacheKey(tenantId: string, adId: string): string {
  return tenantId + '|' + adId;
}
function cacheCreative(tenantId: string, adId: string, data: any): void {
  if (creativeCache.size >= CREATIVE_CACHE_MAX) {
    const first = creativeCache.keys().next();
    if (!first.done) creativeCache.delete(first.value);
  }
  creativeCache.set(creativeCacheKey(tenantId, adId), { data, exp: Date.now() + CREATIVE_TTL_MS });
}

/**
 * Креативы (превью) для набора ad_id: картинка/видео/тексты для показа на дашборде.
 * thumbnail_url/image_url и video source — подписанные CDN-URL (без нашего токена),
 * поэтому их можно отдавать в браузер. Результат кэшируется по (tenantId, adId) на 6 ч:
 * в Meta идут только ad_id, которых в свежем кэше нет.
 */
export async function fetchAdCreatives(tenantId: string, adIds: string[]): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  if (!adIds.length) return out;
  // Свежий кэш → сразу в ответ; упавшие в кэше записи перезапрашиваются как отсутствующие.
  const miss: string[] = [];
  const now = Date.now();
  for (const id of adIds) {
    const hit = creativeCache.get(creativeCacheKey(tenantId, id));
    if (hit && hit.exp > now) out[id] = hit.data;
    else miss.push(id);
  }
  if (!miss.length) return out;
  const token = await getFbAccessToken(tenantId);

  // Первый непустой .text из массива вариантов (asset_feed_spec — динамические креативы).
  const firstText = (arr: any): string => (Array.isArray(arr) && arr[0]?.text) ? arr[0].text : '';

  // Батч по ids (до 50) — creative подполями. Текст/картинка/CTA у разных форматов
  // лежат в разных местах: верхний уровень creative (single-image), object_story_spec
  // (обычные посты) или asset_feed_spec (динамика Advantage+). Тянем всё и коалесим.
  for (let i = 0; i < miss.length; i += 50) {
    const batch = miss.slice(i, i + 50);
    const fields = 'id,creative{id,thumbnail_url,image_url,image_hash,video_id,object_type,title,body,call_to_action_type,object_story_id,effective_object_story_id,object_story_spec{link_data{message,name,description,caption,picture,image_hash,call_to_action{type}},video_data{message,title,video_id,image_url,image_hash,call_to_action{type}}},asset_feed_spec{bodies{text},titles{text},descriptions{text},images{url,hash},videos{video_id,thumbnail_url},call_to_action_types}}';
    const url = `${FB_API}/?ids=${batch.map(encodeURIComponent).join(',')}&fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(token)}`;
    const res = await fbFetch(url).catch(() => null);
    if (!res || !res.ok) { log.warn({ tenantId, status: res?.status }, 'fb creatives batch failed'); continue; }
    const j: any = await res.json();
    for (const adId of batch) {
      const cr = j?.[adId]?.creative;
      if (!cr) continue;
      const ld = cr.object_story_spec?.link_data || {};
      const vd = cr.object_story_spec?.video_data || {};
      const afs = cr.asset_feed_spec || {};
      out[adId] = {
        // Primary text / Headline / Description — coalesce creative → story_spec → asset_feed_spec.
        body: cr.body || ld.message || vd.message || firstText(afs.bodies) || '',
        title: cr.title || ld.name || vd.title || firstText(afs.titles) || '',
        description: ld.description || ld.caption || firstText(afs.descriptions) || '',
        cta: cr.call_to_action_type || ld.call_to_action?.type || vd.call_to_action?.type
          || (Array.isArray(afs.call_to_action_types) ? afs.call_to_action_types[0] : '') || '',
        // Полноразмер (CDN): image_url → picture поста → asset_feed url. Если пусто, но есть
        // image_hash — дорезолвим ниже через /adimages (частый кейс динамики: только hash).
        image: cr.image_url || ld.picture || vd.image_url || (Array.isArray(afs.images) ? afs.images[0]?.url : '') || '',
        imageHash: cr.image_hash || ld.image_hash || vd.image_hash || (Array.isArray(afs.images) ? afs.images[0]?.hash : '') || '',
        thumb: cr.thumbnail_url || (Array.isArray(afs.videos) ? afs.videos[0]?.thumbnail_url : '') || '',
        videoId: cr.video_id || vd.video_id || (Array.isArray(afs.videos) ? afs.videos[0]?.video_id : '') || '',
        storyId: cr.object_story_id || cr.effective_object_story_id || '',
        video: '', videoPermalink: '', note: '',
      };
    }
  }

  // Видео: video_id → source (mp4 CDN) + full-res постер + permalink.
  // ВАЖНО: source видео из поста Страницы отдаётся только по PAGE-токену (SU-токен
  // напрямую даёт лишь постер). Тянем токены назначенных Страниц ОДИН РАЗ на вызов и матчим
  // по page_id (первая часть object_story_id/effective_object_story_id = PAGEID_POSTID).
  // Только СВЕЖИЕ записи (из miss): у кэш-хитов видео уже дорастано — повтор не гоняем.
  const videoCreatives = miss.map((id) => out[id]).filter((c: any) => c && c.videoId);
  if (videoCreatives.length) {
    const pageTokens: Record<string, string> = {};
    const acc = await fbFetch(`${FB_API}/me/accounts?fields=id,access_token&limit=100&access_token=${encodeURIComponent(token)}`).catch(() => null);
    if (acc && acc.ok) {
      const aj: any = await acc.json();
      for (const p of (aj?.data ?? [])) if (p.id && p.access_token) pageTokens[p.id] = p.access_token;
    }
    // Параллельно, но не больше 5 одновременно — раньше по одному, на десятке видео это минуты.
    const queue = (videoCreatives as any[]).slice();
    const worker = async () => {
      let c: any;
      while ((c = queue.shift())) {
        const pageId = String(c.storyId || '').split('_')[0];
        const vtok = pageTokens[pageId] || token; // page-токен если Страница привязана, иначе SU (даст постер)
        const vurl = `${FB_API}/${c.videoId}?fields=source,picture,permalink_url&access_token=${encodeURIComponent(vtok)}`;
        const vr = await fbFetch(vurl, 8_000).catch(() => null);
        if (vr && vr.ok) {
          const vj: any = await vr.json();
          c.video = vj.source || '';
          if (vj.picture) c.image = c.image || vj.picture; // full-res постер вместо 64px thumb
          c.videoPermalink = vj.permalink_url || '';
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker));
  }

  // Full-res картинка по image_hash: динамические креативы отдают в asset_feed только hash
  // (без url). Резолвим одним батчем на рекламный аккаунт → полноразмерный CDN-url.
  const needHash = miss.map((id) => out[id]).filter((c: any) => c && !c.image && c.imageHash);
  if (needHash.length) {
    const accounts = await getFbAdAccounts(tenantId);
    const hashes = [...new Set(needHash.map((c: any) => c.imageHash))];
    const byHash: Record<string, string> = {};
    for (const acct of accounts) {
      for (let i = 0; i < hashes.length; i += 50) {
        const hb = hashes.slice(i, i + 50);
        const au = `${FB_API}/${acct}/adimages?hashes=${encodeURIComponent(JSON.stringify(hb))}&fields=hash,url,permalink_url&access_token=${encodeURIComponent(token)}`;
        const ar = await fbFetch(au).catch(() => null);
        if (!ar || !ar.ok) continue;
        const aj: any = await ar.json();
        for (const im of (aj?.data || [])) byHash[im.hash] = im.url || im.permalink_url || '';
      }
    }
    for (const c of needHash as any[]) if (byHash[c.imageHash]) c.image = byHash[c.imageHash];
  }

  // Видеокреатив из органического поста страницы: FB не отдаёт source/постер без page-прав
  // (#10/#100). Ни видео, ни full-res картинки — помечаем, чтобы UI показал ссылку «на Facebook»,
  // а не растянутый 64px thumbnail.
  for (const c of Object.values(out) as any[]) {
    if (c.videoId && !c.video && !c.image) c.note = 'fb_video_locked';
  }

  // `www.facebook.com/ads/image/?d=…` режут блокировщики рекламы (EasyList /ads/image/) — окно креатива
  // оставалось пустым. Отдаём в браузер уже адрес fbcdn, на который эта ссылка редиректит.
  await Promise.all((Object.values(out) as any[]).map(async (c) => { if (c.image) c.image = await resolveFbAdsImage(c.image); }));
  // В кэш — уже обогащённые записи (видео/полноразмерная картинка/адрес fbcdn). Батч, упавший
  // целиком, в out ничего не кладёт → такие ad_id в кэш не попадут и повторятся при следующем вызове.
  for (const id of miss) if (out[id]) cacheCreative(tenantId, id, out[id]);
  return out;
}

const PREVIEW_TTL_MS = 30 * 60_000;
const PREVIEW_CACHE_MAX = 500;
const previewCache = new Map<string, { src: string | null; exp: number }>();

/**
 * Превью объявления для окна креатива: src iframe (MOBILE_FEED_STANDARD) или null, если превью нет
 * либо объявление не из кабинетов тенанта. Нужно видеокреативам: файл видео без прав на Страницу
 * не достать (#10), а превью объявления Graph отдаёт тем же токеном. Ссылка подписана и протухает,
 * поэтому кеш короткий. Ошибка FB → throw (хендлер ответит 502).
 *
 * Токен общий на всех клиентов, так что принадлежность объявления кабинету тенанта проверяем сами,
 * иначе по чужому ad_id можно было бы смотреть чужие креативы.
 */
export async function fetchAdPreviewSrc(tenantId: string, adId: string): Promise<string | null> {
  const key = `${tenantId}:${adId}`;
  const hit = previewCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.src;

  const token = await getFbAccessToken(tenantId);
  const t = encodeURIComponent(token);
  const ar = await fbFetch(`${FB_API}/${adId}?fields=account_id&access_token=${t}`, 15_000);
  if (!ar.ok) throw new Error(`FB HTTP ${ar.status} (ad account)`);
  const accountId = String(((await ar.json()) as any)?.account_id ?? '').replace(/^act_/, '');
  const own = (await getFbAdAccounts(tenantId)).map(a => a.replace(/^act_/, ''));

  let src: string | null = null;
  if (accountId && own.includes(accountId)) {
    const pr = await fbFetch(`${FB_API}/${adId}/previews?ad_format=MOBILE_FEED_STANDARD&access_token=${t}`, 20_000);
    if (!pr.ok) throw new Error(`FB HTTP ${pr.status} (previews)`);
    src = extractAdPreviewSrc(((await pr.json()) as any)?.data?.[0]?.body);
  }
  if (previewCache.size >= PREVIEW_CACHE_MAX) previewCache.clear();
  previewCache.set(key, { src, exp: Date.now() + PREVIEW_TTL_MS });
  return src;
}
