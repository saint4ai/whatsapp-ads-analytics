// Daily check: жив ли FB access_token, не истекает ли в ближайшие 14 дней.
// Шлёт Telegram-алерт каждые 24h если remaining < 14d. Без этого FB token молча
// истечёт через ~60 дней (long-lived user token), и дашборд тихо перестанет видеть
// FB Insights — менеджер заметит только когда увидит spend=$0 везде.

import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { prisma } from '../lib/prisma.ts';
import { beat } from '../lib/heartbeat.ts';
import { notifyAllSubscribers, isTelegramConfigured } from '../services/telegram.ts';
import { alertTenantOrOps } from '../services/tenant-telegram.ts';
import { getFbAccessToken, getPlatformFbToken } from '../services/tenant-fb.ts';
import { getTiktokToken } from '../services/tenant-tiktok.ts';
import { reportIntegration } from '../integrations/status.ts';

const log = logger.child({ component: 'token-expiry-monitor' });
const TT_API = 'https://business-api.tiktok.com/open_api/v1.3';

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;   // раз в сутки
const ALERT_THRESHOLD_DAYS = 14;                  // алертим за 14 дней
const FIRST_CHECK_DELAY_MS = 60 * 1000;           // первый чек через минуту после старта

let timer: NodeJS.Timeout | null = null;

interface FbDebugTokenResponse {
  data?: {
    is_valid?: boolean;
    expires_at?: number;       // unix seconds, 0 = never
    type?: string;
    app_id?: string;
    error?: { message?: string };
  };
}

/** Проверка одного FB-токена через debug_token + алёрт с ярлыком (глобальный / имя тенанта).
 *  tenantId задан → алёрт уходит в чат ЭТОГО тенанта (фолбэк на ops); не задан (глобальный
 *  legacy-токен) → только ops-подписчикам. */
async function debugFbToken(token: string, label: string, tenantId?: string): Promise<void> {
  const alert = (text: string) => tenantId
    ? alertTenantOrOps(tenantId, text, { parse_mode: 'HTML' })
    : notifyAllSubscribers(text, { parse_mode: 'HTML' });
  try {
    const url = `https://graph.facebook.com/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) { log.warn({ label, status: res.status }, 'fb debug_token non-200'); return; }
    const json = await res.json() as FbDebugTokenResponse;
    const d = json.data || {};
    if (!d.is_valid) {
      log.warn({ label, data: d }, 'fb token invalid');
      if (isTelegramConfigured()) await alert(
        `🚨 <b>FB token невалиден</b> (${label})\nДашборд не видит FB — нужно перевыпустить.\n${d.error?.message ? `Reason: ${d.error.message}` : ''}`);
      return;
    }
    const exp = d.expires_at ?? 0;
    if (exp === 0) { log.info({ label, app_id: d.app_id }, 'fb token never expires'); return; }
    const remainingDays = Math.floor((exp - Math.floor(Date.now() / 1000)) / 86400);
    log.info({ label, remainingDays }, 'fb token check');
    if (remainingDays < ALERT_THRESHOLD_DAYS && isTelegramConfigured()) {
      const expireDate = new Date(exp * 1000).toISOString().slice(0, 10);
      await alert(
        `⚠ <b>FB access_token истекает ${expireDate}</b> (через ${remainingDays} дн., ${label})\n\nПродлить: System User токен в Business Settings или Graph API Explorer → заменить в админке (таб FB) / .env. После ${expireDate} FB-данные замрут.`);
    }
  } catch (e: any) {
    log.warn({ label, err: e.message }, 'fb token check failed');
  }
}

/** TikTok не отдаёт срок токена — пингуем /advertiser/info; code!==0 = токен/скоуп протух. */
async function checkTiktokToken(tenantId: string, label: string): Promise<void> {
  try {
    const { token, advertiserId } = await getTiktokToken(tenantId);
    const p = new URLSearchParams({ advertiser_ids: JSON.stringify([advertiserId]), fields: JSON.stringify(['name', 'status']) });
    const r: any = await (await fetch(`${TT_API}/advertiser/info/?${p}`, { headers: { 'Access-Token': token }, signal: AbortSignal.timeout(15000) })).json();
    if (r.code !== 0) {
      log.warn({ label, code: r.code, msg: r.message }, 'tiktok token unhealthy');
      if (isTelegramConfigured()) await alertTenantOrOps(tenantId,
        `🚨 <b>TikTok токен не работает</b> (${label})\ncode=${r.code}: ${r.message || ''}\nПереавторизуй кабинет → новый access_token в админку (таб TikTok).`,
        { parse_mode: 'HTML' });
    } else {
      log.info({ label }, 'tiktok token ok');
    }
  } catch (e: any) {
    log.warn({ label, err: e.message }, 'tiktok token check failed');
  }
}

/** Глобальный legacy FB-токен (Orbita). */
async function checkFbToken(): Promise<void> {
  if (!config.FACEBOOK_ACCESS_TOKEN) { log.warn('FACEBOOK_ACCESS_TOKEN не задан — пропускаем'); return; }
  await debugFbToken(config.FACEBOOK_ACCESS_TOKEN, 'глобальный');
}

/**
 * Общий платформенный токен Meta (System User) — D3 (ТЗ этап 3 §1): его раньше не проверял
 * никто, а на нём сидит реклама всех клиентов без личного токена. Тот же способ, порог (14 дн.)
 * и алерт, что у токенов проектов; итог — в integration_status ('_platform', 'meta_platform_token'),
 * значение токена никуда не пишется. Бессрочный (expires_at = 0) — норма, не алерт.
 */
export async function checkPlatformFbToken(): Promise<void> {
  const token = await getPlatformFbToken().catch(() => null);
  if (!token) { log.info('платформенный System User не задан — пропускаем'); return; }
  try {
    const url = `https://graph.facebook.com/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) { log.warn({ status: res.status }, 'platform fb debug_token non-200'); return; }
    const json = await res.json() as FbDebugTokenResponse;
    const d = json.data || {};
    if (!d.is_valid) {
      const reason = `FB token платформы (System User) невалиден${d.error?.message ? `: ${d.error.message}` : ''}`;
      await reportIntegration('_platform', 'meta_platform_token', { ok: false, error: reason }, { alert: false }); // алерт шлём ниже свой
      log.warn({ reason }, 'platform fb token invalid');
      if (isTelegramConfigured()) {
        await notifyAllSubscribers(`🚨 <b>FB token платформы невалиден</b> (System User)\nДашборды без личного токена не видят FB — перевыпустите в Business Settings и замените в админке → Платформа.${d.error?.message ? `\nReason: ${d.error.message}` : ''}`, { parse_mode: 'HTML' });
      }
      return;
    }
    const exp = d.expires_at ?? 0;
    if (exp === 0) {
      // Бессрочный System User token — норма (D3), не алерт.
      await reportIntegration('_platform', 'meta_platform_token', { ok: true });
      log.info({ app_id: d.app_id }, 'platform fb token never expires');
      return;
    }
    const remainingDays = Math.floor((exp - Math.floor(Date.now() / 1000)) / 86400);
    if (remainingDays < ALERT_THRESHOLD_DAYS) {
      const expireDate = new Date(exp * 1000).toISOString().slice(0, 10);
      const reason = `FB token платформы (System User) истекает ${expireDate} (через ${remainingDays} дн.)`;
      await reportIntegration('_platform', 'meta_platform_token', { ok: false, error: reason }, { alert: false }); // алерт шлём ниже свой
      log.info({ remainingDays }, 'platform fb token check');
      if (isTelegramConfigured()) {
        await notifyAllSubscribers(`⚠ <b>FB token платформы истекает ${expireDate}</b> (через ${remainingDays} дн., System User)\n\nПродлить: Business Settings → System Users → Generate token, заменить в админке → Платформа. После ${expireDate} FB-данные замрут у всех клиентов на платформенном токене.`, { parse_mode: 'HTML' });
      }
    } else {
      await reportIntegration('_platform', 'meta_platform_token', { ok: true });
      log.info({ remainingDays }, 'platform fb token check');
    }
  } catch (e: any) {
    log.warn({ err: e.message }, 'platform fb token check failed');
  }
}

/** Per-tenant токены: FB (debug_token) + TikTok (health-ping). Amo покрыт amo-token-refresh. */
async function checkTenantTokens(): Promise<void> {
  const tenants = await prisma.tenant.findMany({
    // active/deletedAt — иначе дёргаем внешние API (FB debug_token, TikTok ping) токенами
    // отключённых клиентов и алёртим об их протухании. Токен удалённого тенанта чинить некому.
    where: {
      active: true, deletedAt: null,
      OR: [{ fbAccessTokenEnc: { not: null } }, { tiktokAccessTokenEnc: { not: null } }],
    },
    select: { id: true, name: true, fbAccessTokenEnc: true, tiktokAccessTokenEnc: true, tiktokAdvertiserId: true },
  }).catch(() => []);
  for (const t of tenants) {
    const label = t.name || t.id;
    if (t.fbAccessTokenEnc) {
      const tok = await getFbAccessToken(t.id).catch(() => null);
      if (tok) await debugFbToken(tok, `тенант ${label} · FB`, t.id);
    }
    if (t.tiktokAccessTokenEnc && t.tiktokAdvertiserId) {
      await checkTiktokToken(t.id, `тенант ${label} · TikTok`);
    }
  }
}

async function runCheck(): Promise<void> {
  await checkFbToken();
  await checkPlatformFbToken(); // D3: общий System User — все клиенты без личного токена
  await checkTenantTokens();
  beat('token-expiry-monitor'); // пульс: токен-монитор не должен тихо умереть
}

export function startTokenExpiryMonitor(): void {
  if (timer) return;
  log.info({ intervalH: CHECK_INTERVAL_MS / 3600000, alertDays: ALERT_THRESHOLD_DAYS }, 'token expiry monitor started');
  setTimeout(() => { runCheck().catch(() => {}); }, FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => { runCheck().catch(() => {}); }, CHECK_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopTokenExpiryMonitor(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('token expiry monitor stopped');
}
