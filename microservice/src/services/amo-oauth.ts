// AmoCRM OAuth-flow (per-tenant) с auto-refresh.
//
// Модель: каждый клиент создаёт собственную интеграцию в своём Amo
// (Настройки → Интеграции → Создать интеграцию → внешняя). От нас в форму
// клиента вписываем redirect_uri (одну для всей платформы), Amo выдаёт
// integration_id (client_id) и secret_key (client_secret).
//
// Flow:
//   1. Админ в нашей UI вводит subdomain, integration_id, client_secret →
//      сохраняем в Tenant (client_secret шифруется).
//   2. Клиент жмёт "Подключить Amo" → /admin/tenants/:id/amo/connect
//      редиректит на amocrm.ru/oauth?client_id=...&state=<tenantId>&mode=post_message
//   3. Клиент авторизуется в Amo, Amo редиректит на наш /amo/oauth/callback?
//      code=...&state=<tenantId>&referer=<subdomain>
//   4. Бэкенд читает state → tenantId, обменивает code на access+refresh
//      токены, сохраняет (encrypted), запоминает expires_at.
//   5. Cron (jobs/amo-token-refresh.ts) каждые 30 мин проверяет токены,
//      рефрешит за 2ч до истечения.
//
// Альтернатива (проще для клиента) — platform integration через marketplace.
// Сейчас не делаем: требует регистрации vendor-аккаунта Amo.

import type { Tenant } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { prisma } from '../lib/prisma.ts';
import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { encrypt, decrypt } from '../lib/crypto.ts';
import { invalidateTenantCache } from '../lib/tenant-context.ts';

const log = logger.child({ component: 'amo-oauth' });

// За сколько до истечения refresh'им токен (буфер на проксы/задержки)
const REFRESH_BUFFER_MS = 60 * 60 * 1000; // 1 час
// Срок жизни OAuth-state. Клиент должен пройти авторизацию за это время.
const STATE_TTL_MS = 30 * 60 * 1000; // 30 минут

// Amo-subdomain, к которому мы шлём client_secret/refresh_token и Bearer-токен. Query-параметр
// `referer` из OAuth-редиректа приходит от клиента и НЕ доверяется: без этого allowlist атакующий
// с валидным state подставит referer=<свой-хост> и уведёт секреты тенанта (H-1). Пускаем только *.amocrm.ru|com.
const AMO_SUBDOMAIN_RE = /^[a-z0-9-]+\.amocrm\.(ru|com)$/i;

/** true только для настоящего Amo-хоста (foo.amocrm.ru|com). Отсекает amocrm.ru.evil.com, evil.com и т.п. */
export function isValidAmoSubdomain(s: string | null | undefined): boolean {
  return typeof s === 'string' && AMO_SUBDOMAIN_RE.test(s);
}

// ─── Signed state (CSRF protection) ──────────────────────────────────
// state = base64url(tenantId.timestamp).base64url(hmac)
// HMAC-SHA256 на SESSION_SECRET. Если злоумышленник подделает state — HMAC не сойдётся;
// если перехватит старый state — TTL отбросит.
function signState(tenantId: string): string {
  const ts = Date.now().toString(36);
  const payload = `${tenantId}.${ts}`;
  const sig = createHmac('sha256', config.SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyState(state: string): { tenantId: string } | null {
  const parts = state.split('.');
  if (parts.length !== 3) return null;
  const [tenantId, ts, sig] = parts;
  const expected = createHmac('sha256', config.SESSION_SECRET)
    .update(`${tenantId}.${ts}`)
    .digest('base64url');
  // timingSafeEqual требует одинаковую длину
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const tsNum = parseInt(ts, 36);
  if (!Number.isFinite(tsNum) || Date.now() - tsNum > STATE_TTL_MS) return null;
  return { tenantId };
}

// ─── Concurrent-refresh dedup ────────────────────────────────────────
// Если на один tenantId одновременно вызвали refreshTokens несколько раз
// (cron + manual test, например) — второй+третий вызов получают тот же
// Promise. После завершения — slot очищается.
const refreshInflight = new Map<string, Promise<void>>();

/**
 * URL для редиректа клиента в Amo для авторизации.
 * state = signed(tenantId) — на callback verifyState восстанавливает tenant.
 */
export function buildAuthorizeUrl(tenant: Tenant): string {
  if (!tenant.amoIntegrationId) {
    throw new Error('tenant.amoIntegrationId не задан — заполните integration_id в админке');
  }
  const params = new URLSearchParams({
    client_id: tenant.amoIntegrationId,
    state: signState(tenant.id),
    mode: 'post_message',
  });
  return `https://www.amocrm.ru/oauth?${params.toString()}`;
}

/**
 * Обменять authorization code на access+refresh токены.
 * Вызывается в /amo/oauth/callback после редиректа от Amo.
 *
 * Amo возвращает: { access_token, refresh_token, token_type, expires_in }
 */
export async function exchangeCodeForTokens(
  tenantId: string,
  code: string,
  referer?: string,
): Promise<void> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`tenant ${tenantId} не найден`);
  if (!tenant.amoIntegrationId || !tenant.amoClientSecretEnc) {
    throw new Error('integration_id или client_secret не заполнены для этого tenant');
  }
  if (!config.AMOCRM_OAUTH_REDIRECT_URI) {
    throw new Error('AMOCRM_OAUTH_REDIRECT_URI не задан в .env');
  }

  // Если пришёл referer (subdomain) — обновим Tenant.amoSubdomain. referer НЕ доверяем: только *.amocrm.ru|com,
  // иначе client_secret/code уйдут на хост атакующего, а он ещё и запишется в amoSubdomain (H-1).
  const subdomain = referer ?? tenant.amoSubdomain;
  if (!subdomain) throw new Error('amo subdomain неизвестен (нет referer и не задан в Tenant)');
  if (!isValidAmoSubdomain(subdomain)) {
    log.warn({ tenantId, subdomain }, 'amo subdomain отвергнут (не *.amocrm.ru|com)');
    throw new Error('invalid amo subdomain');
  }

  const clientSecret = decrypt(tenant.amoClientSecretEnc);
  const url = `https://${subdomain}/oauth2/access_token`;
  const body = {
    client_id: tenant.amoIntegrationId,
    client_secret: clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.AMOCRM_OAUTH_REDIRECT_URI,
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    log.warn({ tenantId, status: res.status, body: t.slice(0, 300) }, 'amo token exchange failed');
    throw new Error(`Amo OAuth HTTP ${res.status}: ${t.slice(0, 300)}`);
  }
  const data = await res.json() as { access_token: string; refresh_token: string; expires_in: number };

  await prisma.tenant.update({
    where: { id: tenantId },
    data: {
      amoSubdomain: subdomain,
      amoAccessTokenEnc: encrypt(data.access_token),
      amoRefreshTokenEnc: encrypt(data.refresh_token),
      amoTokenExpiresAt: new Date(Date.now() + data.expires_in * 1000),
    },
  });
  invalidateTenantCache(k => k.includes(tenantId) || k.startsWith('id:'));
  log.info({ tenantId, subdomain, expiresIn: data.expires_in }, 'amo tokens exchanged + saved');
}

/**
 * Рефреш access-токена через refresh_token.
 *
 * AmoCRM выдаёт rotating refresh_token: каждый успешный refresh инвалидирует старый.
 * Без in-flight dedup два параллельных вызова → второй получает invalid_grant и
 * tenant выпадает из Amo. Поэтому конкурентные refreshTokens(t) шарят один Promise.
 */
export async function refreshTokens(tenantId: string): Promise<void> {
  const inflight = refreshInflight.get(tenantId);
  if (inflight) return inflight;
  const promise = doRefreshTokens(tenantId).finally(() => {
    refreshInflight.delete(tenantId);
  });
  refreshInflight.set(tenantId, promise);
  return promise;
}

async function doRefreshTokens(tenantId: string): Promise<void> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`tenant ${tenantId} не найден`);
  if (!tenant.amoIntegrationId || !tenant.amoClientSecretEnc || !tenant.amoRefreshTokenEnc || !tenant.amoSubdomain) {
    throw new Error(`tenant ${tenantId} не имеет полного OAuth-состояния (нужен refresh_token + integration_id)`);
  }
  if (!config.AMOCRM_OAUTH_REDIRECT_URI) {
    throw new Error('AMOCRM_OAUTH_REDIRECT_URI не задан в .env');
  }
  // defense-in-depth: не шлём refresh_token/secret на не-amo хост, даже если amoSubdomain как-то испорчен
  if (!isValidAmoSubdomain(tenant.amoSubdomain)) {
    log.warn({ tenantId, subdomain: tenant.amoSubdomain }, 'amo refresh: subdomain не *.amocrm.ru|com — отказ');
    throw new Error('invalid amo subdomain');
  }

  const clientSecret = decrypt(tenant.amoClientSecretEnc);
  const refreshToken = decrypt(tenant.amoRefreshTokenEnc);
  const url = `https://${tenant.amoSubdomain}/oauth2/access_token`;
  const body = {
    client_id: tenant.amoIntegrationId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    redirect_uri: config.AMOCRM_OAUTH_REDIRECT_URI,
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    log.warn({ tenantId, status: res.status, body: t.slice(0, 300) }, 'amo token refresh failed');
    throw new Error(`Amo OAuth refresh HTTP ${res.status}: ${t.slice(0, 300)}`);
  }
  const data = await res.json() as { access_token: string; refresh_token: string; expires_in: number };

  await prisma.tenant.update({
    where: { id: tenantId },
    data: {
      amoAccessTokenEnc: encrypt(data.access_token),
      amoRefreshTokenEnc: encrypt(data.refresh_token),
      amoTokenExpiresAt: new Date(Date.now() + data.expires_in * 1000),
    },
  });
  invalidateTenantCache(k => k.includes(tenantId) || k.startsWith('id:'));
  log.info({ tenantId, expiresIn: data.expires_in }, 'amo tokens refreshed');
}

/**
 * Получить актуальный access_token для tenant'а. Если истёк или истечёт скоро —
 * автоматически рефрешит. Используется per-tenant Amo-клиентом (tenant-amo.ts).
 */
export async function getAccessToken(tenantId: string): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`tenant ${tenantId} не найден`);
  if (!tenant.amoAccessTokenEnc) {
    throw new Error(`tenant ${tenantId} ещё не авторизован в Amo (нет access_token)`);
  }

  const expiresAt = tenant.amoTokenExpiresAt?.getTime() ?? 0;
  if (expiresAt - Date.now() < REFRESH_BUFFER_MS) {
    log.debug({ tenantId, expiresAt: tenant.amoTokenExpiresAt }, 'amo token expiring soon, refreshing');
    await refreshTokens(tenantId);
    const refreshed = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!refreshed?.amoAccessTokenEnc) throw new Error('refresh не дал access_token');
    return decrypt(refreshed.amoAccessTokenEnc);
  }

  return decrypt(tenant.amoAccessTokenEnc);
}

export function isTokenExpiringSoon(tenant: Tenant): boolean {
  if (!tenant.amoTokenExpiresAt) return false;
  return tenant.amoTokenExpiresAt.getTime() - Date.now() < REFRESH_BUFFER_MS;
}
