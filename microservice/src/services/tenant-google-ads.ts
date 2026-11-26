// Per-tenant Google Ads (API v17). Креды (developer token, OAuth client + refresh token,
// customer id) вводит оператор в админке (paste-паттерн, как FB/TikTok). Access-token
// получаем обменом refresh-token. Insights нормализуем к общему виду (ad_id/campaign/spend/…).

import { prisma } from '../lib/prisma.ts';
import { decrypt } from '../lib/crypto.ts';
import { logger } from '../lib/logger.ts';
import { fetchWithBackoff } from '../lib/http-retry.ts';

const log = logger.child({ component: 'tenant-google-ads' });
const API = 'https://googleads.googleapis.com/v17';

async function creds(tenantId: string) {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!t?.googleAdsRefreshTokenEnc || !t.googleAdsDeveloperTokenEnc || !t.googleAdsClientId || !t.googleAdsClientSecretEnc || !t.googleAdsCustomerId) {
    throw new Error('Google Ads не подключён (нужны customer_id, developer_token, client_id/secret, refresh_token)');
  }
  return {
    customerId: t.googleAdsCustomerId.replace(/-/g, ''),
    loginCustomerId: (t.googleAdsLoginCustomerId || '').replace(/-/g, ''),
    developerToken: decrypt(t.googleAdsDeveloperTokenEnc),
    clientId: t.googleAdsClientId,
    clientSecret: decrypt(t.googleAdsClientSecretEnc),
    refreshToken: decrypt(t.googleAdsRefreshTokenEnc),
  };
}

async function getAccessToken(c: { clientId: string; clientSecret: string; refreshToken: string }): Promise<string> {
  const body = new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken, grant_type: 'refresh_token' });
  const r: any = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body })).json();
  if (!r.access_token) throw new Error(`Google OAuth: ${r.error_description || r.error || 'нет access_token'}`);
  return r.access_token;
}

function headers(c: { developerToken: string; loginCustomerId: string }, token: string): Record<string, string> {
  const h: Record<string, string> = { Authorization: `Bearer ${token}`, 'developer-token': c.developerToken, 'Content-Type': 'application/json' };
  if (c.loginCustomerId) h['login-customer-id'] = c.loginCustomerId;
  return h;
}

/** Проверка подключения: тянем имя аккаунта. */
export async function testGoogleAds(tenantId: string): Promise<{ ok: boolean; info?: string; error?: string }> {
  try {
    const c = await creds(tenantId);
    const token = await getAccessToken(c);
    const query = 'SELECT customer.descriptive_name, customer.currency_code FROM customer LIMIT 1';
    const res = await fetchWithBackoff(`${API}/customers/${c.customerId}/googleAds:searchStream`, { method: 'POST', headers: headers(c, token), body: JSON.stringify({ query }) }, { label: 'google-ads' });
    const j: any = await res.json();
    if (!res.ok) return { ok: false, error: JSON.stringify(j).slice(0, 200) };
    const cust = (Array.isArray(j) ? j : [j]).flatMap((b: any) => b.results ?? [])[0]?.customer;
    return { ok: true, info: `${cust?.descriptiveName || c.customerId} (${cust?.currencyCode || '—'})` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Ad-level insights за период → плоский массив (нормализован как tenant-tiktok). Агрегат по ad_id. */
export async function fetchGoogleAdsInsights(tenantId: string, from: string, to: string): Promise<any[]> {
  const c = await creds(tenantId);
  const token = await getAccessToken(c);
  const query = `
    SELECT campaign.id, campaign.name, ad_group.id, ad_group.name,
           ad_group_ad.ad.id, ad_group_ad.ad.name,
           metrics.cost_micros, metrics.impressions, metrics.clicks
    FROM ad_group_ad
    WHERE segments.date BETWEEN '${from}' AND '${to}'`;
  const res = await fetchWithBackoff(`${API}/customers/${c.customerId}/googleAds:searchStream`, { method: 'POST', headers: headers(c, token), body: JSON.stringify({ query }) }, { label: 'google-ads' });
  const j: any = await res.json();
  if (!res.ok) { log.warn({ tenantId, err: JSON.stringify(j).slice(0, 300) }, 'google ads error'); throw new Error(`Google Ads: ${JSON.stringify(j).slice(0, 200)}`); }

  const rows = (Array.isArray(j) ? j : [j]).flatMap((b: any) => b.results ?? []);
  const byAd: Record<string, any> = {};
  for (const r of rows) {
    const adId = String(r.adGroupAd?.ad?.id ?? '');
    if (!adId) continue;
    const a = (byAd[adId] ||= {
      ad_id: adId, ad_name: r.adGroupAd?.ad?.name || adId,
      campaign_id: String(r.campaign?.id ?? ''), campaign_name: r.campaign?.name || '',
      adset_id: String(r.adGroup?.id ?? ''), adset_name: r.adGroup?.name || '',
      spend: 0, impressions: 0, clicks: 0,
    });
    a.spend += (Number(r.metrics?.costMicros) || 0) / 1e6;
    a.impressions += Number(r.metrics?.impressions) || 0;
    a.clicks += Number(r.metrics?.clicks) || 0;
  }
  return Object.values(byAd);
}
