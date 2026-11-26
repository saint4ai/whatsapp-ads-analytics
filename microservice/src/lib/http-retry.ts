// Универсальный fetch с экспоненциальным backoff для внешних API, у которых нет своего ретрая
// (Google Ads и т.п.). Повторяем на 429 (Too Many Requests) и 5xx; 4xx кроме 429 — фатальные,
// не ретраим. Возвращаем последний Response — вызывающий сам разбирает тело/ошибку.
// (FB-клиент имеет собственный fbFetch с такой же логикой; amoCRM — глобальный throttle в amo-throttle.ts.)

import { logger } from './logger.ts';

const log = logger.child({ component: 'http-retry' });

export async function fetchWithBackoff(
  url: string,
  init?: RequestInit,
  opts?: { retries?: number; label?: string; timeoutMs?: number },
): Promise<Response> {
  const retries = opts?.retries ?? 3;
  const label = opts?.label ?? 'http';
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(opts?.timeoutMs ?? 30_000) });
    const retryable = !res.ok && (res.status === 429 || res.status >= 500);
    if (!retryable || attempt >= retries) return res;
    const wait = Math.pow(4, attempt - 1) * 1000; // 1с → 4с → 16с
    log.warn({ label, status: res.status, attempt, wait }, 'внешний API отдал retry-able — backoff');
    await new Promise((r) => setTimeout(r, wait));
  }
}
