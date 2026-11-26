// Stateless токен для публичной ссылки подключения WhatsApp: HMAC(instanceId + exp).
// Срок жизни зашит в токен и покрыт подписью — утёкшая ссылка гаснет сама через TTL.
// БД-поле не нужно: проверка = пересчёт подписи. Досрочная ревокация — удаление инстанса;
// свежая ссылка — просто перезапросить список инстансов в админке (токен генерится на чтении).

import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 часа — хватает «скинул клиенту, откроет вечером»

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}
function sign(instanceId: string, exp: number): string {
  return b64url(createHmac('sha256', config.SESSION_SECRET).update(`wa-connect:${instanceId}:${exp}`).digest());
}

/** token = base64url(instanceId).exp36.base64url(hmac(instanceId+exp)) */
export function makeConnectToken(instanceId: string, ttlMs: number = DEFAULT_TTL_MS): string {
  const exp = Date.now() + ttlMs;
  return `${b64url(Buffer.from(instanceId, 'utf8'))}.${exp.toString(36)}.${sign(instanceId, exp)}`;
}

/**
 * Проверить токен (константное сравнение подписи).
 * null — битый/подделанный; { expired: true } — подпись валидна, но срок вышел.
 */
export function verifyConnectToken(token: string): { instanceId: string; expired: boolean } | null {
  const [idPart, expPart, sigPart] = token.split('.');
  if (!idPart || !expPart || !sigPart) return null;
  let instanceId: string;
  try { instanceId = unb64url(idPart).toString('utf8'); } catch { return null; }
  const exp = parseInt(expPart, 36);
  if (!instanceId || !Number.isFinite(exp)) return null;
  const sig = Buffer.from(sigPart);
  const expected = Buffer.from(sign(instanceId, exp));
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  return { instanceId, expired: Date.now() > exp };
}
