// Номер на официальном WhatsApp Cloud API (WABA) в проекте: создание/правка подключения (instance.kind='waba'),
// Callback URL и verify token для настроек приложения Meta, подписка приложения на WABA. Мы только ЧИТАЕМ копии
// вебхуков: провайдер номера (у Radar — Corta) остаётся подписанным и отвечает клиентам сам.

import { randomBytes } from 'node:crypto';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { config, publicBase } from '../lib/config.ts';
import { encryptNullable } from '../lib/crypto.ts';
import { normalizePhone } from '../lib/phone.ts';
import { getFbAccessToken } from './tenant-fb.ts';

const log = logger.child({ component: 'waba' });
const FB_API = `https://graph.facebook.com/${config.FACEBOOK_API_VERSION}`;

export const newToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const callbackUrl = (webhookToken: string) => `${publicBase()}/wa/cloud/${webhookToken}`;

export interface WabaInput { wabaId: string; phoneNumberId: string; displayPhone?: string | null; appSecret?: string | null; providerName?: string | null }

export interface WabaView {
  id: string; wabaId: string | null; phoneNumberId: string | null; displayPhone: string | null; providerName: string | null;
  callbackUrl: string | null; verifyToken: string | null; hasAppSecret: boolean; lastWebhookAt: Date | null; status: string;
}
export function wabaView(i: { id: string; wabaId: string | null; phoneNumberId: string | null; phoneNumber: string | null; providerName: string | null; webhookToken: string | null; verifyToken: string | null; appSecretEnc: string | null; lastWebhookAt: Date | null; status: string }): WabaView {
  return {
    id: i.id, wabaId: i.wabaId, phoneNumberId: i.phoneNumberId, displayPhone: i.phoneNumber, providerName: i.providerName,
    callbackUrl: i.webhookToken ? callbackUrl(i.webhookToken) : null, verifyToken: i.verifyToken, hasAppSecret: !!i.appSecretEnc,
    lastWebhookAt: i.lastWebhookAt, status: i.status,
  };
}

/** Подключить номер (или обновить существующее подключение того же phone_number_id в этом проекте). */
export async function upsertWaba(tenantId: string, input: WabaInput): Promise<{ ok: true; view: WabaView } | { ok: false; error: string }> {
  const other = await prisma.instance.findFirst({ where: { phoneNumberId: input.phoneNumberId, deletedAt: null }, select: { id: true, tenantId: true } });
  if (other && other.tenantId !== tenantId) return { ok: false, error: 'Этот phone_number_id уже подключён к другому проекту' };
  const phone = input.displayPhone ? normalizePhone(input.displayPhone) : null;
  const data = {
    wabaId: input.wabaId, phoneNumberId: input.phoneNumberId,
    ...(phone ? { phoneNumber: phone } : {}),
    ...(input.providerName !== undefined ? { providerName: input.providerName?.trim() || null } : {}),
    // Пустая строка — снять секрет; undefined — не трогать
    ...(input.appSecret !== undefined ? { appSecretEnc: encryptNullable(input.appSecret?.trim() || null) } : {}),
  };
  const inst = other
    ? await prisma.instance.update({ where: { id: other.id }, data })
    : await prisma.instance.create({ data: {
        tenantId, kind: 'waba', instanceName: `waba_${input.phoneNumberId}`, status: 'connected',
        webhookToken: newToken(), verifyToken: newToken(18), ...data,
      } });
  log.info({ tenantId, wabaId: input.wabaId, phoneNumberId: input.phoneNumberId, created: !other }, 'waba number saved');
  return { ok: true, view: wabaView(inst) };
}

/** Понятная ошибка подписки по коду Graph API. */
export function subscribeError(err: { code?: number; error_subcode?: number; message?: string } | undefined, status: number): string {
  const code = err?.code;
  const raw = err?.message ? ` (Meta: ${err.message})` : '';
  if (code === 190) return `Токен проекта недействителен или истёк — переподключите Facebook проекта${raw}`;
  if (code === 200 || code === 10 || code === 3) return `У токена нет прав на этот WABA: нужен токен приложения, которое подписываем, со scope whatsapp_business_management и доступом к WABA (системный пользователь бизнеса-владельца или партнёрский доступ)${raw}`;
  if (code === 100) return `WABA не найден или недоступен этому токену — проверьте WABA ID и что бизнес дал доступ приложению${raw}`;
  return `Подписка не удалась: HTTP ${status}${raw}`;
}

/** POST /{waba_id}/subscribed_apps токеном проекта — подписывает на WABA ПРИЛОЖЕНИЕ ТОКЕНА (других не трогает). */
export async function subscribeApp(tenantId: string, wabaId: string): Promise<{ ok: boolean; error?: string; apps?: unknown }> {
  let token: string;
  try { token = await getFbAccessToken(tenantId); } catch (e) { return { ok: false, error: `Нет токена Facebook у проекта: ${(e as Error).message}` }; }
  try {
    const body = new URLSearchParams({ access_token: token });
    const res = await fetch(`${FB_API}/${encodeURIComponent(wabaId)}/subscribed_apps`, { method: 'POST', body, signal: AbortSignal.timeout(15_000) });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || j.success !== true) {
      const error = subscribeError(j.error, res.status);
      log.warn({ tenantId, wabaId, status: res.status, code: j.error?.code }, 'waba subscribe failed');
      return { ok: false, error };
    }
    // Список подписанных приложений — чтобы в админке было видно, что провайдер номера остался подписан.
    const list = await fetch(`${FB_API}/${encodeURIComponent(wabaId)}/subscribed_apps?access_token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(15_000) })
      .then((r) => r.json()).catch(() => null) as any;
    log.info({ tenantId, wabaId }, 'waba app subscribed');
    return { ok: true, apps: Array.isArray(list?.data) ? list.data.map((a: any) => a.whatsapp_business_api_data?.name ?? a.name ?? a.id) : undefined };
  } catch (e) {
    return { ok: false, error: `Meta недоступна: ${(e as Error).message}` };
  }
}
