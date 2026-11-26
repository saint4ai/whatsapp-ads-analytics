// Исходящие вебхуки: при внутреннем событии (lead.qualified/lead.sale/...) шлём POST
// на настроенные тенантом out-эндпоинты с HMAC-подписью. Fire-and-forget (не блокирует вызов),
// ретрай с бэкоффом, лог доставок в WebhookDelivery.

import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.ts';
import { decrypt } from '../lib/crypto.ts';
import { logger } from '../lib/logger.ts';
import { assertPublicUrl } from '../lib/net-guard.ts';

const log = logger.child({ component: 'webhook-dispatcher' });
const MAX_RETRIES = 3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function deliver(hook: { id: string; url: string | null; secretEnc: string | null }, event: string, body: string): Promise<void> {
  if (!hook.url) return;
  // SSRF-guard на delivery-time: ловит URL, сохранённые до появления проверки. НЕ защищает от
  // DNS-rebinding (fetch резолвит хост заново — см. net-guard.ts); low severity, нужен доверенный админ.
  try { await assertPublicUrl(hook.url); }
  catch (e) {
    await prisma.webhookDelivery.create({ data: { webhookId: hook.id, event, status: 'error', httpCode: null, error: `blocked: ${(e as Error).message}` } }).catch(() => {});
    return;
  }
  const sig = hook.secretEnc
    ? crypto.createHmac('sha256', decrypt(hook.secretEnc)).update(body).digest('hex')
    : '';
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(hook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Event': event, ...(sig ? { 'X-Signature': `sha256=${sig}` } : {}) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      await prisma.webhookDelivery.create({
        data: { webhookId: hook.id, event, status: res.ok ? 'ok' : 'error', httpCode: res.status, error: res.ok ? null : `HTTP ${res.status}` },
      }).catch(() => {});
      if (res.ok) return;
      if (res.status < 500 && res.status !== 429) return; // 4xx (кроме 429) — не ретраим
    } catch (e) {
      if (attempt === MAX_RETRIES) {
        await prisma.webhookDelivery.create({
          data: { webhookId: hook.id, event, status: 'error', httpCode: null, error: (e as Error).message.slice(0, 300) },
        }).catch(() => {});
      }
    }
    if (attempt < MAX_RETRIES) await sleep(Math.pow(3, attempt) * 500); // 1.5s, 4.5s
  }
}

/**
 * Разослать событие всем активным out-вебхукам тенанта, подписанным на него (или на '*').
 * Не await'им в горячем пути вызова — вызывать как `dispatchWebhook(...).catch(()=>{})`.
 */
export async function dispatchWebhook(tenantId: string, event: string, data: Record<string, any>): Promise<void> {
  const hooks = await prisma.webhookConfig.findMany({
    where: { tenantId, direction: 'out', active: true },
  }).catch(() => []);
  const matching = hooks.filter((h) => {
    const evs = Array.isArray(h.events) ? (h.events as string[]) : [];
    return evs.includes('*') || evs.includes(event);
  });
  if (!matching.length) return;
  const body = JSON.stringify({ event, tenantId, at: new Date().toISOString(), data });
  for (const h of matching) {
    deliver({ id: h.id, url: h.url, secretEnc: h.secretEnc }, event, body).catch((e) =>
      log.warn({ tenantId, hookId: h.id, err: (e as Error).message }, 'webhook deliver failed'));
  }
}
