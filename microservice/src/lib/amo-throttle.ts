// Глобальный троттл + circuit-breaker для ВСЕХ вызовов amoCRM (единая точка — tenant-amo).
// amo лимитирует запросы НА АККАУНТ/IP и при превышении банит IP (403 nginx). Наши краны
// (reconcile по телефонам всех переписок, cache-warm, sync) в сумме легко вылетают за лимит.
// Хуже того: получив 403, краны продолжают ретраить и ПРОДЛЕВАЮТ бан (наблюдали 856 отказов/час).
//
// Этот модуль решает обе беды:
//   1) rate-limit — минимальный интервал между запросами (держим ~4.5 req/s, ниже лимита amo);
//   2) circuit-breaker — при 403/429 «размыкаем цепь»: все amo-вызовы мгновенно падают на кулдаун,
//      мы перестаём долбить забаненный endpoint и даём бану истечь. Кулдаун эскалирует при повторах.
// Состояние глобальное (модульное), потому что бан — на уровне нашего IP (общий для всех тенантов).

import { logger } from './logger.ts';

const log = logger.child({ component: 'amo-throttle' });

// Лимит amoCRM — 7 запросов/сек НА IP (подтверждено поддержкой amoCRM 09.07.2026 после инцидента
// с 403-баном; офиц. доки: https://www.amocrm.ru/developers/content/crm_platform/rate-limits).
// При превышении → 429, при повторных нарушениях аккаунт блокируется и любой запрос отдаёт 403
// (снимается только поддержкой). Поэтому держим БЕЗОПАСНЫЙ темп ~3 req/s (333мс) — меньше половины
// лимита, с запасом на всплески и другие интеграции на аккаунте. Плюс глобальная сериализация
// (одна очередь) исключает конкурентные всплески, а circuit-breaker на 429/403 гасит долбёжку.
const MIN_INTERVAL_MS = 333; // ~3 req/s — <50% лимита amo (7/s per IP), безопасный запас
const COOLDOWN_BASE_MS = 15 * 60_000; // первый кулдаун после 429/403 — 15 мин
const COOLDOWN_MAX_MS = 60 * 60_000; // потолок кулдауна — 1 час

let lastCallAt = 0;
let queue: Promise<void> = Promise.resolve(); // хвост сериализованной очереди (для min-интервала)
let bannedUntil = 0; // до какого времени цепь разомкнута (кулдаун после 403)
let cooldownMs = COOLDOWN_BASE_MS;

/** Признак, что amo сейчас на кулдауне после бана (для health/диагностики). */
export function amoBanned(): { banned: boolean; msLeft: number } {
  const msLeft = Math.max(0, bannedUntil - Date.now());
  return { banned: msLeft > 0, msLeft };
}

/** Ждёт своей очереди (min-интервал между запросами). Если amo на кулдауне — сразу отклоняет,
 *  чтобы не делать сетевой вызов в забаненный endpoint. Вызывать ПЕРЕД каждым amo-запросом. */
export function amoGate(): Promise<void> {
  const now = Date.now();
  if (now < bannedUntil) {
    return Promise.reject(new Error(`amo на кулдауне ещё ${Math.ceil((bannedUntil - now) / 1000)}с (circuit open) — вызов пропущен`));
  }
  const run = queue.then(async () => {
    const wait = lastCallAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
    if (Date.now() < bannedUntil) throw new Error('amo на кулдауне — вызов пропущен');
  });
  queue = run.then(() => {}, () => {}); // цепь не рвётся при ошибке отдельного вызова
  return run;
}

/** Зафиксировать результат amo-запроса. 403/429 → разомкнуть цепь на кулдаун (с эскалацией).
 *  Успех → замкнуть цепь и сбросить кулдаун к базовому. */
export function amoRecord(status: number | 'ok'): void {
  if (status === 403 || status === 429) {
    bannedUntil = Date.now() + cooldownMs;
    log.warn({ status, cooldownMin: Math.round(cooldownMs / 60000) }, 'amo забанил (403/429) — размыкаю цепь на кулдаун');
    cooldownMs = Math.min(cooldownMs * 2, COOLDOWN_MAX_MS); // повторный бан → длиннее кулдаун
  } else if (status === 'ok') {
    if (bannedUntil) log.info('amo снова отвечает — цепь замкнута');
    bannedUntil = 0;
    cooldownMs = COOLDOWN_BASE_MS;
  }
}
