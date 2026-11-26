// Троттл вызовов Bitrix24 REST. Аналог amo-throttle.ts, но по ДОКУМЕНТИРОВАННОЙ модели Bitrix.
//
// Bitrix считает интенсивность «дырявым ведром» (https://apidocs.bitrix24.com/limits.html):
// каждый запрос +1 к счётчику, счётчик уменьшается на Y в секунду, при достижении X — блокировка
// с ошибкой QUERY_LIMIT_EXCEEDED (HTTP 503). Не-Enterprise: Y=2/сек, X=50. Дословно из доки:
// «If your application makes no more than Y requests per second, it will never encounter the
// QUERY_LIMIT_EXCEEDED error». Отдельного лимита для входящих вебхуков в доке нет — счётчик общий
// на портал, то есть его делят и наши запросы, и любые другие интеграции клиента.
//
// Зачем: у Bitrix-адаптера не было ни троттла, ни ретраев (у amo — есть, написаны после реального
// бана с 856 отказами/час). Один рендер дашборда бил ~30 запросов в портал.
//
// Модель зеркалим у себя, чтобы притормозить ДО того, как портал ответит 503: всплеск рендера
// проходит мгновенно (на то и ведро), а устойчивая долбёжка упирается в наш лимит, а не в их бан.
// Ведро на тенанта: счётчик у Bitrix — на портал, а портал у каждого тенанта свой.

import { logger } from './logger.ts';

const log = logger.child({ component: 'bitrix-throttle' });

// Ёмкость берём ВДВОЕ ниже документированных 50: счётчик общий на портал, и мы там не одни —
// у клиента могут крутиться свои интеграции. Скорость слива — документированные 2/сек.
const BURST = 25;
const REFILL_PER_SEC = 2;

const buckets = new Map<string, { tokens: number; at: number }>();

/** Ждёт, пока в ведре появится место под запрос. Ключ — тенант (у каждого свой портал). */
export async function bitrixGate(key: string): Promise<void> {
  for (;;) {
    const now = Date.now();
    const b = buckets.get(key) ?? { tokens: BURST, at: now };
    // Пополняем на прошедшее время (у Bitrix счётчик убывает — у нас растут токены, это то же самое).
    b.tokens = Math.min(BURST, b.tokens + ((now - b.at) / 1000) * REFILL_PER_SEC);
    b.at = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      buckets.set(key, b);
      return;
    }
    buckets.set(key, b);
    const waitMs = Math.ceil(((1 - b.tokens) / REFILL_PER_SEC) * 1000);
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

/** Ошибка Bitrix про превышение лимита → сколько ждать перед повтором (мс), либо null — не ретраить.
 *  Коды подтверждены докой (apidocs.bitrix24.com/settings/performance/limits.html):
 *    QUERY_LIMIT_EXCEEDED — HTTP 503, превышена интенсивность (ведро);
 *    OPERATION_TIME_LIMIT — HTTP 429, выбрано время выполнения метода (480с за 10 мин).
 *  Явных интервалов backoff дока НЕ даёт, поэтому не выдумываем «правильные» числа: для ведра ждём
 *  ровно столько, сколько нужно ему на слив, а для operating-лимита слушаем operating_reset_at
 *  самого портала, если он его прислал. */
export function retryDelayMs(status: number, code: string, body: any, attempt: number): number | null {
  if (attempt >= 3) return null;
  const c = String(code || '').toUpperCase();
  if (status === 503 || c === 'QUERY_LIMIT_EXCEEDED') {
    return Math.min(8000, 1000 * 2 ** attempt); // ведро сливается 2/сек — секунды хватает, дальше ×2
  }
  if (status === 429 || c === 'OPERATION_TIME_LIMIT') {
    // Портал сам говорит, когда освободится часть лимита. Нет — не ждём 10 минут в запросе.
    const resetAt = Number(body?.operating_reset_at ?? body?.time?.operating_reset_at ?? 0);
    if (resetAt > 0) {
      const ms = resetAt * 1000 - Date.now();
      if (ms > 0 && ms <= 30_000) return ms;
    }
    return null;
  }
  return null;
}

/** Диагностика: сколько запросов ещё пройдёт без ожидания. */
export function bitrixBudget(key: string): number {
  const b = buckets.get(key);
  if (!b) return BURST;
  return Math.min(BURST, b.tokens + ((Date.now() - b.at) / 1000) * REFILL_PER_SEC);
}

export function _resetBitrixThrottle(): void {
  buckets.clear();
  log.debug('throttle state reset');
}
