// Per-tenant TikTok Ads helper (Marketing API v1.3). Тянет ad-level insights
// (campaign→adgroup→ad + spend/impressions/clicks) и нормализует к тому же виду,
// что tenant-fb.ts — чтобы дашборд мерджил TikTok как ещё один источник.

import { prisma } from '../lib/prisma.ts';
import { decrypt } from '../lib/crypto.ts';
import { logger } from '../lib/logger.ts';
import { fetchWithBackoff } from '../lib/http-retry.ts';

const log = logger.child({ component: 'tenant-tiktok' });

/** «Источник НЕ ПОДКЛЮЧЁН» — это не сбой. Отличать обязательно: при обычной ошибке дашборд пишет
 *  «⚠ Часть источников недоступна — метрики могут быть неполными», и клиент видит ложную тревогу
 *  там, где всё в порядке: канала у него просто нет, а метрики полные. */
export class NotConfiguredError extends Error {
  readonly notConfigured = true;
  constructor(message: string) { super(message); this.name = 'NotConfiguredError'; }
}
const TT_API = 'https://business-api.tiktok.com/open_api/v1.3';

export async function getTiktokToken(tenantId: string): Promise<{ token: string; advertiserId: string }> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!t?.tiktokAccessTokenEnc || !t.tiktokAdvertiserId) throw new NotConfiguredError('TikTok не подключён');
  return { token: decrypt(t.tiktokAccessTokenEnc), advertiserId: t.tiktokAdvertiserId };
}

/** Все TikTok-кабинеты тенанта: из tiktokAdvertiserIds (мульти-каб), фолбэк — single tiktokAdvertiserId. */
export async function getTiktokAdvertisers(tenantId: string): Promise<{ token: string; advertisers: string[] }> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!t?.tiktokAccessTokenEnc) throw new NotConfiguredError('TikTok не подключён');
  const arr = Array.isArray(t.tiktokAdvertiserIds)
    ? (t.tiktokAdvertiserIds as unknown[]).filter((x): x is string => typeof x === 'string' && /^\d+$/.test(x)) : [];
  const advertisers = arr.length ? arr : (t.tiktokAdvertiserId ? [t.tiktokAdvertiserId] : []);
  if (!advertisers.length) throw new Error('TikTok advertiser не задан');
  return { token: decrypt(t.tiktokAccessTokenEnc), advertisers };
}

/** Мета TikTok-кабинетов: names {id→"Название"} (fallback=id) + currencies {id→ISO} (F5, для конверсии
 *  spend по валюте кабинета). Одна ленивая /advertiser/info-выборка (fields включают currency). */
export async function getTiktokAdvertiserMeta(token: string, advertisers: string[]): Promise<{ names: Record<string, string>; currencies: Record<string, string> }> {
  const names: Record<string, string> = {};
  const currencies: Record<string, string> = {};
  try {
    const params = new URLSearchParams({ advertiser_ids: JSON.stringify(advertisers), fields: JSON.stringify(['advertiser_id', 'name', 'currency']) });
    const r: any = await (await fetchWithBackoff(`${TT_API}/advertiser/info/?${params}`, { headers: { 'Access-Token': token } }, { label: 'tiktok-meta' })).json().catch(() => ({ code: -1 }));
    if (r.code === 0) for (const a of (r?.data?.list ?? [])) {
      const id = String(a.advertiser_id ?? '');
      if (!id) continue;
      names[id] = a.name || id;
      if (a.currency) currencies[id] = String(a.currency).toUpperCase();
    }
  } catch { /* fallback ниже */ }
  for (const id of advertisers) if (!names[id]) names[id] = id;
  return { names, currencies };
}

// Состояние/биллинг рекламного кабинета TikTok. advertiser.status: STATUS_ENABLE=активен,
// STATUS_DISABLE=отключён, STATUS_PENDING_*=на проверке, STATUS_LIMIT=ограничен, STATUS_PUNISH=бан.
// Отдаём сырой status — локализация на фронте. null = TikTok не подключён у тенанта.
export interface TiktokAccountHealth { status: string; ok: boolean }
const ttAcctCache = new Map<string, { data: TiktokAccountHealth | null; expiresAt: number }>();
const TT_ACCT_TTL_MS = 5 * 60 * 1000;

export async function fetchTiktokAccountHealth(tenantId: string): Promise<TiktokAccountHealth | null> {
  const hit = ttAcctCache.get(tenantId);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  let result: TiktokAccountHealth | null = null;
  try {
    const { token, advertiserId } = await getTiktokToken(tenantId);
    const params = new URLSearchParams({ advertiser_ids: JSON.stringify([advertiserId]), fields: JSON.stringify(['name', 'status']) });
    const r: any = await (await fetchWithBackoff(`${TT_API}/advertiser/info/?${params}`, { headers: { 'Access-Token': token } }, { label: 'tiktok-acct' })).json().catch(() => ({ code: -1 }));
    if (r.code === 0) {
      const status = String(r?.data?.list?.[0]?.status ?? '');
      if (status) result = { status, ok: status === 'STATUS_ENABLE' };
    } else {
      log.warn({ tenantId, code: r.code, msg: r.message }, 'tiktok account health error');
    }
  } catch (e) {
    log.debug({ tenantId, err: (e as Error).message }, 'tiktok not connected / health skip');
  }
  ttAcctCache.set(tenantId, { data: result, expiresAt: Date.now() + TT_ACCT_TTL_MS });
  return result;
}

/** Ad-level отчёт TikTok за период → плоский массив строк (ad_id, имена, spend, показы, клики). */
export async function fetchTiktokInsights(tenantId: string, from: string, to: string): Promise<any[]> {
  const { token, advertisers } = await getTiktokAdvertisers(tenantId);
  const { names, currencies } = await getTiktokAdvertiserMeta(token, advertisers).catch(() => ({ names: {} as Record<string, string>, currencies: {} as Record<string, string> }));
  const metrics = ['spend', 'impressions', 'clicks', 'ctr', 'cpc', 'campaign_id', 'campaign_name', 'adgroup_id', 'adgroup_name', 'ad_name'];
  const out: any[] = [];
  for (const advertiserId of advertisers) {
    for (let page = 1; page <= 20; page++) {
      const params = new URLSearchParams({
        advertiser_id: advertiserId, report_type: 'BASIC', data_level: 'AUCTION_AD',
        dimensions: JSON.stringify(['ad_id']), metrics: JSON.stringify(metrics),
        start_date: from, end_date: to, page: String(page), page_size: '200',
      });
      const r: any = await (await fetchWithBackoff(`${TT_API}/report/integrated/get/?${params}`, { headers: { 'Access-Token': token } }, { label: 'tiktok' })).json().catch(() => ({ code: -1 }));
      // throw, НЕ break (как FB fetchInsights и page-cap ниже): при ошибке ОДНОГО кабинета из
      // нескольких не возвращаем частичный набор — иначе суммарный TikTok-расход/заявки занижаются
      // на целый кабинет (а в кеш-пути replaceMany сотрёт его прошлые данные). Лучше stale-но-полный.
      if (r.code !== 0) throw new Error(`tiktok report error (advertiser ${advertiserId}): code=${r.code} ${r.message ?? ''}`);
      for (const row of (r?.data?.list ?? [])) {
        const m = row.metrics ?? {};
        out.push({
          ad_id: String(row.dimensions?.ad_id ?? ''),
          ad_name: m.ad_name ?? '',
          campaign_id: String(m.campaign_id ?? ''),
          campaign_name: m.campaign_name ?? '',
          adset_id: String(m.adgroup_id ?? ''),
          adset_name: m.adgroup_name ?? '',
          spend: Number(m.spend) || 0,
          impressions: Number(m.impressions) || 0,
          clicks: Number(m.clicks) || 0,
          account_id: advertiserId,                               // мульти-каб TikTok: кабинет строки
          account_name: names[advertiserId] || advertiserId,
          currency: currencies[advertiserId] || 'USD',            // F5: валюта кабинета для конверсии spend
        });
      }
      const pi = r?.data?.page_info;
      if (!pi || page >= (pi.total_page ?? 1)) break;
    }
  }
  return out;
}

/**
 * Нарезка окна на куски по ≤30 дней включительно.
 *
 * TikTok при dimension `stat_time_day` отдаёт code=40002 «max time span is 30 days», а прогрев
 * просит 90 (FULL_DAYS в jobs/cache-refresh.ts) → запрос падал ЦЕЛИКОМ, и tiktok-траты не попадали
 * в кеш вообще. Раньше это не проявлялось только потому, что история кабинета была короче 30 дней.
 */
export function tiktokDateChunks(from: string, to: string, maxDays = 30): Array<{ from: string; to: string }> {
  const chunks: Array<{ from: string; to: string }> = [];
  const end = new Date(`${to}T00:00:00Z`);
  let cur = new Date(`${from}T00:00:00Z`);
  while (cur <= end) {
    const chunkEnd = new Date(cur);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + maxDays - 1); // границы включительные
    if (chunkEnd > end) chunkEnd.setTime(end.getTime());
    chunks.push({ from: cur.toISOString().slice(0, 10), to: chunkEnd.toISOString().slice(0, 10) });
    cur = new Date(chunkEnd);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return chunks;
}

/**
 * То же, что fetchTiktokInsights, но с ДНЕВНОЙ разбивкой (dimension stat_time_day) —
 * для day-granular кеша (jobs/cache-refresh.ts). Каждая строка получает поле `date` (YYYY-MM-DD).
 */
export async function fetchTiktokInsightsDaily(tenantId: string, from: string, to: string): Promise<any[]> {
  const { token, advertisers } = await getTiktokAdvertisers(tenantId);
  const { names, currencies } = await getTiktokAdvertiserMeta(token, advertisers).catch(() => ({ names: {} as Record<string, string>, currencies: {} as Record<string, string> }));
  const metrics = ['spend', 'impressions', 'clicks', 'ctr', 'cpc', 'campaign_id', 'campaign_name', 'adgroup_id', 'adgroup_name', 'ad_name'];
  const out: any[] = [];
  for (const advertiserId of advertisers) {
    for (const chunk of tiktokDateChunks(from, to)) {
      for (let page = 1; page <= 40; page++) {
        const params = new URLSearchParams({
          advertiser_id: advertiserId, report_type: 'BASIC', data_level: 'AUCTION_AD',
          dimensions: JSON.stringify(['ad_id', 'stat_time_day']), metrics: JSON.stringify(metrics),
          start_date: chunk.from, end_date: chunk.to, page: String(page), page_size: '200',
        });
        const r: any = await (await fetchWithBackoff(`${TT_API}/report/integrated/get/?${params}`, { headers: { 'Access-Token': token } }, { label: 'tiktok' })).json().catch(() => ({ code: -1 }));
        // throw, НЕ break: ошибка одного кабинета не должна дать частичный набор, который warmTenant
        // (replaceRange delete+insert всего диапазона tiktok) запишет, стерев данные других кабинетов.
        if (r.code !== 0) throw new Error(`tiktok daily report error (advertiser ${advertiserId}): code=${r.code} ${r.message ?? ''}`);
        for (const row of (r?.data?.list ?? [])) {
          const m = row.metrics ?? {};
          const d = String(row.dimensions?.stat_time_day ?? '').slice(0, 10);
          if (!d) continue;
          out.push({
            date: d,
            ad_id: String(row.dimensions?.ad_id ?? ''),
            ad_name: m.ad_name ?? '',
            campaign_id: String(m.campaign_id ?? ''),
            campaign_name: m.campaign_name ?? '',
            adset_id: String(m.adgroup_id ?? ''),
            adset_name: m.adgroup_name ?? '',
            spend: Number(m.spend) || 0,
            impressions: Number(m.impressions) || 0,
            clicks: Number(m.clicks) || 0,
            account_id: advertiserId,                               // мульти-каб TikTok: кабинет строки
            account_name: names[advertiserId] || advertiserId,
            currency: currencies[advertiserId] || 'USD',            // F5: валюта кабинета для конверсии spend
          });
        }
        const pi = r?.data?.page_info;
        if (!pi || page >= (pi.total_page ?? 1)) break;
        // >40 стр (>8000 строк ad×день): НЕ обрезаем молча — иначе warmTenant сделает deleteMany+insert
        // усечённого набора и сотрёт пропавшие дни/объявления из кеша (молчаливый недосчёт расхода).
        // Бросаем — warmTenant поймает и оставит прошлый кеш (лучше stale, чем неполный).
        if (page >= 40) throw new Error(`tiktok daily: пагинация >40 стр (total_page=${pi.total_page}) — прерываю, чтобы не сохранить усечённые данные`);
      }
    }
  }
  return out;
}

/**
 * Видеокреативы по ad_id: /ad/get → video_id, затем /file/video/ad/info → poster (постер)
 * + preview_url (играбельное видео). poster_url/preview_url — временные CDN-URL TikTok
 * (без нашего токена), отдаём в браузер. Форма как у fetchAdCreatives (fb): {thumb,video,title}.
 */
export async function fetchTiktokCreatives(tenantId: string, adIds: string[]): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  if (!adIds.length) return out;
  const { token, advertiserId } = await getTiktokToken(tenantId);
  const hdr = { headers: { 'Access-Token': token } };

  // 1) ad/get → ad_id → { video_id, name }
  const adMap: Record<string, { videoId: string; name: string }> = {};
  const videoIds = new Set<string>();
  for (let i = 0; i < adIds.length; i += 100) {
    const batch = adIds.slice(i, i + 100);
    const params = new URLSearchParams({
      advertiser_id: advertiserId,
      fields: JSON.stringify(['ad_id', 'video_id', 'ad_name']),
      filtering: JSON.stringify({ ad_ids: batch }),
      page_size: '100',
    });
    const r: any = await (await fetchWithBackoff(`${TT_API}/ad/get/?${params}`, hdr, { label: 'tiktok' })).json().catch(() => ({ code: -1 }));
    if (r.code !== 0) { log.warn({ tenantId, code: r.code, msg: r.message }, 'tiktok ad/get error'); continue; }
    for (const ad of (r?.data?.list ?? [])) {
      const aid = String(ad.ad_id ?? '');
      const vid = ad.video_id ? String(ad.video_id) : '';
      if (aid) { adMap[aid] = { videoId: vid, name: ad.ad_name || aid }; if (vid) videoIds.add(vid); }
    }
  }

  // 2) file/video/ad/info → video_id → { poster_url, preview_url }
  const vinfo: Record<string, { thumb: string; video: string }> = {};
  let permDenied = false; // 40001/40130 — у токена нет права Creative Management на видео-инфо
  const vids = [...videoIds];
  for (let i = 0; i < vids.length; i += 60) {
    const batch = vids.slice(i, i + 60);
    const params = new URLSearchParams({ advertiser_id: advertiserId, video_ids: JSON.stringify(batch) });
    const r: any = await (await fetchWithBackoff(`${TT_API}/file/video/ad/info/?${params}`, hdr, { label: 'tiktok' })).json().catch(() => ({ code: -1 }));
    if (r.code !== 0) { if (r.code === 40001 || r.code === 40130) permDenied = true; log.warn({ tenantId, code: r.code }, 'tiktok video info error'); continue; }
    for (const v of (r?.data?.list ?? [])) {
      vinfo[String(v.video_id)] = { thumb: v.poster_url || v.video_cover_url || '', video: v.preview_url || '' };
    }
  }

  // 3) merge per ad_id
  for (const aid of adIds) {
    const m = adMap[aid];
    if (!m) continue;
    const vi = m.videoId ? vinfo[m.videoId] : null;
    out[aid] = {
      title: m.name, body: '', thumb: vi?.thumb || '', image: '', video: vi?.video || '', videoPermalink: '',
      // временный фолбэк пока нет Creative Management: ссылка в кабинет TikTok Ads Manager
      // (превью самого креатива без права недоступно; ведёт в кабинет рекламодателя).
      adsUrl: `https://ads.tiktok.com/i18n/perf/creative?aadvid=${encodeURIComponent(advertiserId)}`,
      // если видео есть у объявления, но право не выдано — подсказка для UI
      note: (!vi && m.videoId && permDenied) ? 'no_video_permission' : '',
    };
  }
  return out;
}
